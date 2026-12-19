# Spin architecture

Spin is an npm-workspaces monorepo with three packages:

- `packages/shared` — domain types, the pure status resolver, seed schema, and
  API DTOs. Built with `tsc`; imported by both server and web as `@spin/shared`.
- `apps/server` — Fastify 5 API, SQLite via `better-sqlite3`, plain SQL
  migrations, the poller, status sources, reports, watches, and Web Push.
- `apps/web` — Vite + React + TypeScript PWA (hash routing, custom service
  worker, 20 s polling, localStorage-only client state).

Status always flows through the same pipeline. Devices never call external
services; only the server-side poller does.

## Data flow

```
                       ┌─────────────────────────────────────────────┐
                       │  apps/server  (single Node process)         │
                       │                                             │
  external APIs        │   ┌──────────────┐                          │
  (not yet wired) ─────┼──▶│ HerculesSource│──┐                       │
                       │   └──────────────┘  │                       │
                       │   ┌──────────────┐  │  fetchObservations()  │
  real time/random ────┼──▶│ SimulatedSource│─┤  every POLL_INTERVAL │
                       │   └──────────────┘  │  with per-source      │
                       │   ┌──────────────┐  │  exponential backoff  │
  reports table ───────┼──▶│ ReportSource │──┘  (cap 15 min)        │
                       │   └──────────────┘                          │
                       │            │                                │
                       │            ▼                                │
                       │   ┌──────────────────┐   ┌───────────────┐  │
                       │   │      Poller      │──▶│  observations │  │
                       │   │ (poller.ts)      │   │  (SQLite,     │  │
                       │   └────────┬─────────┘   │  7-day prune) │  │
                       │            │ after poll  └───────┬───────┘  │
                       │            ▼                     │          │
                       │   ┌──────────────┐               │          │
                       │   │ WatchService │               │          │
                       │   │ + PushService│               │          │
                       │   └──────┬───────┘               │          │
                       │          │ Web Push              │          │
                       │          ▼                       ▼          │
                       │   ┌──────────────────────────────────┐      │
                       │   │ statusService: load machines +   │      │
                       │   │ latest obs from ENABLED sources  │      │
                       │   │ → shared resolveAll() (pure)     │      │
                       │   └───────────────┬──────────────────┘      │
                       │                   ▼                         │
                       │   ┌──────────────────────────────────┐      │
                       │   │ Fastify API + static PWA hosting │      │
                       │   └───────────────┬──────────────────┘      │
                       └───────────────────┼─────────────────────────┘
                                           │ HTTP JSON (20 s poll while visible)
                                           ▼
                       ┌─────────────────────────────────────────────┐
                       │  apps/web PWA                               │
                       │  Home → Room → Machine sheet → About        │
                       │  localStorage: device UUID, last room,      │
                       │  personal cycle starts, watch mirrors       │
                       │  service worker: precache + push handler    │
                       └─────────────────────────────────────────────┘
```

## Status sources

`packages/shared/src/types.ts` defines the contract:

```ts
type MachineState = 'free' | 'in_use' | 'finishing' | 'broken' | 'unknown';

interface MachineObservation {
  machineId: string;       // our internal id
  state: MachineState;
  estimatedEndAt?: string; // ISO-8601 UTC, optional
  observedAt: string;      // ISO-8601 UTC — when the source observed it
  source: string;          // 'simulated' | 'hercules' | 'report' | future...
  confidence: number;      // 0..1
}

interface StatusSource {
  readonly name: string;
  fetchObservations(): Promise<MachineObservation[]>;
}
```

Enabled sources come from `STATUS_SOURCES` (default `simulated,report`;
unknown names are rejected at startup). Only listed sources are constructed and
polled, and `statusService` filters stored observations to enabled source names,
so disabling a source immediately hides its history. `STATUS_SOURCES=report` is
the hard kill switch for all automated sources.

`apps/server/src/sources/`:

- **`simulated.ts`** — keeps an in-memory per-machine session with cycle
  lengths derived from the machine config (washers clamped to 30–40 min, dryers
  45–60 min), time-of-day/week busy probabilities, and occasional broken spells.
  It emits one observation per machine per fetch and is the default demo source.
- **`report.ts`** — reads reports from the last 24 h and maps kinds to states:
  `started` → `in_use` with `estimatedEndAt = createdAt + cycle_minutes` (0.9
  confidence), `wrong` → `unknown`, `broken` → `broken`, `fixed` → `free`
  (1.0 confidence). The resolver decides how long reports stay active.
- **`hercules.ts`** — stub for the vendor API. `parseHerculesConfig` reads
  `HERCULES_BASE_URL`, `HERCULES_AUTH_TOKEN`, `HERCULES_LOCATION_IDS`. Missing
  config logs once and returns `[]`. Configured-but-undiscovered logs once and
  returns `[]` (no network call yet). Pure pieces are already implemented and
  tested: `inferFromLastVend(lastVendAt, cycleMinutes, now)` and
  `mapHerculesResponse(raw, machinesByExternalId, now)` (placeholder schema and
  status vocabulary; all `TODO(discovery)` markers live in this file). Errors
  are caught and never escape into the poller.

## Poller

`apps/server/src/poller.ts`:

- Each enabled source has its own schedule. On start (and on demand) it polls
  immediately; afterwards it runs on `POLL_INTERVAL_SEC` (default 90 s).
- On failure, a source is retried with exponential backoff starting at 5 s,
  doubling each consecutive failure, capped at 15 minutes. Per-source health
  (`lastPollAt`, `lastResult`, `lastError`, `consecutiveFailures`, `nextPollAt`)
  is exposed at `GET /api/health`.
- A throwing source (sync or async) never crashes the loop.
- Observations are inserted into `observations` and old rows (> 7 days) are
  pruned after every stored poll.
- After a successful poll cycle, `WatchService.evaluateDue()` runs.
- `POST /api/machines/:id/reports` persists the report and calls
  `poller.refreshSource('report')` so the override is visible immediately.

## Resolver (pure)

`packages/shared/src/resolver.ts` has no I/O and takes `now` plus thresholds as
options. Rules, in order:

1. **Active student report wins** over automated sources. Only the newest report
   counts. A `started` report (`state === 'in_use'` with `estimatedEndAt`) stays
   active until its estimated end; every other report stays active for
   `reportOverrideSec` (default 600 s).
2. Otherwise the **freshest automated observation** (largest `observedAt`) wins.
   Ties break on higher `confidence`, then lexicographically smaller source
   name for determinism.
3. A non-report observation older than `staleAfterSec` (default 600 s) resolves
   to `unknown` (source/lastUpdated preserved from the stale observation).
4. An `in_use` observation with `estimatedEndAt` less than
   `finishingThresholdSec` (default 300 s) away — including overdue — resolves
   as `finishing`. The source is responsible for eventually publishing `free`.

Defaults are configurable via env (`STALE_AFTER_SEC`, `REPORT_OVERRIDE_SEC`,
`FINISHING_THRESHOLD_SEC`).

## Database

SQLite file default: `apps/server/data/spin.sqlite` (override with
`DATABASE_PATH`). Schema migrations are plain SQL files in
`apps/server/migrations/` applied in filename order and tracked in a
`schema_migrations` table. `001_init.sql` creates:

| Table | Notes |
| --- | --- |
| `buildings` | id, name |
| `rooms` | id, building_id, name, floor |
| `machines` | id, room_id, type (washer/dryer), label, cycle_minutes, external_id (nullable, unique when set), position_x, position_y |
| `observations` | machine_id, state, estimated_end_at, observed_at (ISO UTC), source, confidence; 7-day retention |
| `reports` | id, machine_id, device_id, kind (`started`/`wrong`/`broken`/`fixed`), created_at |
| `push_subscriptions` | id, device_id, endpoint (unique), keys JSON, created_at |
| `watches` | id, device_id, room_id, machine_type, machine_id, kind (`next_free`/`cycle_done`), created_at, fired_at |

Timestamps are stored as ISO-8601 UTC strings so text ordering matches time
order. The seed file is loaded into an empty database on first start; use
`npm run seed:reset` to reload.

## API and serving

`apps/server/src/app.ts` builds the Fastify app. Routes:

- `GET /api/buildings`
- `GET /api/rooms/:id/status` — header `Cache-Control: no-store`
- `POST /api/machines/:id/reports`
- `POST /api/watches`, `DELETE /api/watches/:id`
- `POST /api/push/subscribe`
- `GET /api/config`
- `GET /api/health`

Writes that act for a device require an `X-Device-Id` UUID header (anonymous,
generated client-side). Report posts are rate-limited per device and per IP with
an in-memory sliding window (`REPORT_RATE_LIMIT_PER_DEVICE` default 10,
`REPORT_RATE_LIMIT_PER_IP` default 30, window 600 s) and return `429` with
`Retry-After`. Because the limiter is in-memory, limits reset on restart and are
per-process.

In production (`npm start`), `@fastify/static` serves `apps/web/dist` at `/`,
with `index.html`, `sw.js`, and `manifest.webmanifest` marked `no-cache`; unknown
non-`/api` GET/HEAD routes fall back to `index.html` (hash routing). In dev,
Vite serves the web app on `:5173` and proxies `/api` to `:3000`.

## Watches and Web Push

- `POST /api/watches` stores either `next_free` (room + machine type) or
  `cycle_done` (machine + personal cycle) watches.
- After each poll, `WatchService.evaluateDue()` checks unfired watches. A
  `next_free` watch fires when the room's resolved free count for that type is
  > 0; a `cycle_done` watch fires when the watched machine resolves to `free`.
  The watch is claimed atomically (`fired_at NULL → now`) before sending, so it
  cannot double-fire.
- `PushService` wraps `web-push` with VAPID keys. It is enabled only when both
  `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are set; otherwise the UI hides
  notify affordances and so does push. Payloads are
  `{ title, body, url, tag }`; expired subscriptions (404/410) are pruned.
- The web app registers subscriptions with `POST /api/push/subscribe` and its
  service worker (`apps/web/src/sw.ts`) handles `push` and `notificationclick`
  events. On iOS, web push only works after "Add to Home Screen"; the UI shows
  that hint.
- The web app keeps a local mirror of watches in `localStorage` for display and
  cancellation, and personal "I just started this" countdowns in `localStorage`;
  the server is the source of truth for fired watches and reports.

## Web app

- `apps/web/src/App.tsx` is a tiny hash router: `#/` (Home), `#/room/:id`
  (Room), `#/about` (About/privacy). Hash routing lets one static `index.html`
  serve every route and makes push notification links work from any launch
  state.
- `useRoomStatus` polls `GET /api/rooms/:id/status` every 20 s
  (`clientPollIntervalSec` from `/api/config`) while the document is visible,
  and refreshes on visibility change.
- `useNow` drives live countdowns and "updated Xs ago" labels locally.
- State is shown as text + symbol + color (never color alone): free green,
  finishing amber, in use red, broken grey/strikethrough, unknown dashed.
- The machine sheet offers "I just started this" (personal countdown + offer to
  notify when done), "Status looks wrong", "Report broken"/"it's fixed", and
  "Pay in vendor app" (`PAY_DEEPLINK_URL` or app-store fallback).
- Privacy: no accounts, no analytics, no cookies; the anonymous device UUID and
  UI preferences live in `localStorage`.

## Adding a StatusSource

1. Add a module under `apps/server/src/sources/` implementing `StatusSource`
   from `@spin/shared` with a unique `name` and `fetchObservations()`.
2. If it needs configuration, add env vars to `apps/server/src/env.ts`
   (zod schema + typed `Env`) and document them in `.env.example`; update
   `SOURCE_NAMES` if it should be selectable via `STATUS_SOURCES`.
3. Keep mapping logic in pure, exported functions (like
   `mapHerculesResponse` / `inferFromLastVend`) so they can be unit-tested
   without network access. Make `fetchObservations` catch its own errors (or
   rely on the poller's backoff) and return `[]` rather than throwing on
   transient issues; never let an error crash the process.
4. Wire construction in `apps/server/src/context.ts` (only when enabled in
   `env.statusSources`), passing `machinesByExternalId`/DB access as needed.
5. Add tests under `apps/server/src/sources/*.test.ts` (success mapping, malformed
   payloads, failure path), and exercise it with
   `STATUS_SOURCES=<name>` (or `STATUS_SOURCES=<name>,report`).
6. Update `ARCHITECTURE.md` and `HANDOFF.md`.
