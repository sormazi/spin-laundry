# Spin

Real-time laundry machine availability for dorms — a mobile-first PWA that
shows which washers and dryers are free, in use, finishing, or broken in each
laundry room, with live countdowns, student reports, "notify me" watches, and
Web Push notifications.

Spin's live data comes from **student self-reports** (`STATUS_SOURCES=report`
by default), with deterministic timers doing most of the work: one tap starts a
room-wide countdown, the resolver moves it through `finishing` to
`done_awaiting_pickup`, and it frees itself after a grace period. A realistic
**simulated** source remains for local demos (`STATUS_SOURCES=simulated,report`).
The vendor integration point (`HerculesSource`) is kept as a disabled stub (not
viable via the resident app; requires a vendor/NYU partnership); discovery notes
live in [`tools/discovery/`](tools/discovery/README.md).

> The included buildings, rooms, and machines are **fictional**. Replace
> `apps/server/seed/locations.json` now contains the real 400 Broome Street room.

## Quick start

Requirements: Node.js 20+ (developed on Node 26) and npm 10+. Python 3.9+ is
only needed for the optional discovery toolkit.

```bash
npm install        # install all workspaces (shared, server, web)
npm run dev        # one command: Fastify on :3000 + Vite PWA on :5173
```

Open <http://localhost:5173>. You should see the seeded 400 Broome Street
building and its Laundry Room grid. With the default `report` source machines
start as `unknown` until someone reports; for a lively local demo run
`STATUS_SOURCES=simulated,report npm run dev`. Vite proxies `/api` to the server
on port 3000.

Production-style single-port run:

```bash
npm run build      # builds shared types, the web PWA, and the server
npm start          # serves API + built PWA on http://localhost:3000
```

Copy `.env.example` to `.env` if you want to change ports, polling, push keys,
or source selection. Every variable is documented in `.env.example`, and empty
values are treated as unset.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Builds `@spin/shared`, then runs the API server (watch mode) and the Vite dev server together. |
| `npm run build` | Builds shared → web (Vite + PWA service worker) → server (tsc). |
| `npm run typecheck` | Strict TypeScript check for shared, server, and web. |
| `npm test` | Vitest suites for `@spin/shared` (resolver, seed schema) and `@spin/server` (sources, poller, rate limit, watches, API). |
| `npm start` | Runs the compiled server, which also serves `apps/web/dist` on one port. Run `npm run build` first. |
| `npm run seed:validate` | Validates `apps/server/seed/locations.json` against the zod schema. |
| `npm run seed:reset` | Wipes buildings/rooms/machines (and machine-scoped data) and reseeds from `locations.json`. |
| `npm run test:discovery` | Runs the Python discovery-toolkit tests (uses `tools/discovery/.venv` if present, else `python3 -m pytest`). |
| `npm run discover` | Guided, resumable discovery on an Android emulator (`tools/discovery/discover.sh`). See its README; safe to re-run with `--resume` / `--from <stage>`. |
| `npm run e2e` | Builds everything, starts the production server with a temp DB and simulated + report data, and runs the Playwright phone-sized UI tests (start/correction flow, deep links, posters, all-state screenshots). |

## How status works (short version)

1. Every status comes from a pluggable `StatusSource` that emits
   `MachineObservation { machineId, state, estimatedEndAt?, observedAt, source, confidence }`.
2. Enabled sources (`STATUS_SOURCES`, default `report`; `simulated,report` for
   local demo) are polled by a background poller (`POLL_INTERVAL_SEC`, default
   90 s) with exponential backoff on failure (capped at 15 minutes). Devices
   only ever talk to Spin.
3. The **report source** turns `reports` rows into observations:
   `started` (with optional `cycleMinutes`), `wrong`, `broken`, `fixed`
   ("It's free"), and `collected`. In the pure resolver, an active student
   report beats automated sources (10 minutes by default for corrections).
4. A timed `started` report drives a deterministic lifecycle: `in_use` until
   under 5 minutes remain → `finishing` → `done_awaiting_pickup` at the
   estimated end → `free` after `COLLECT_GRACE_SEC` (default 10 min). Tapping
   "Collected" or "It's free" frees it immediately.
5. Otherwise the freshest observation wins (ties break on confidence, then
   source name). Automated observations older than `STALE_AFTER_SEC` (600 s)
   become `unknown`.
6. `GET /api/rooms/:id/status` runs the resolver; the PWA polls it every 20 s
   while the tab is visible. Every machine view carries a `basis` (`timer`,
   `report`, `none`) that the UI shows as a text + icon trust badge.

There are three sources:

- **`report`** (default): student reports stored in `reports` — "Start this
  machine", "In use (~Nm)", "It's free", "Broken", "Collected", and "status
  looks wrong".
- **`simulated`** (local demo only): offline demo with realistic 30–40 min
  washers, 45–60 min dryers, busier evenings/weekends, and occasional broken
  machines. Enable with `STATUS_SOURCES=simulated,report`.
- **`hercules`**: disabled **stub** for the CP Hercules vendor API (not viable
  via the resident app; requires a vendor/NYU partnership). It logs once and
  returns `[]` unless `HERCULES_BASE_URL`, `HERCULES_AUTH_TOKEN`, and
  `HERCULES_LOCATION_IDS` are set, and even when configured it makes no network
  call until the `TODO(discovery)` placeholders are filled in. With
  `STATUS_SOURCES=hercules`, the server still runs and machines show `unknown`.

`STATUS_SOURCES=report` (the default) disables automated sources entirely: none
are constructed or polled. Disabling a source also immediately hides its historical observations
from the API.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the data flow and how to add a new
source, and [`HANDOFF.md`](HANDOFF.md) for current status, decisions, and the
vendor-integration takeover checklist.

## API

All JSON. Status reads are unauthenticated; writes identify the device with an
anonymous UUID header `X-Device-Id` generated and stored by the browser.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/buildings` | Buildings with their rooms and washer/dryer counts. |
| `GET` | `/api/rooms/:id/status` | Resolved status for every machine in a room, counts, and "next free in ~N min" estimates. `404` for unknown rooms. |
| `GET` | `/api/machines/:id` | Machine lookup (`id`, `roomId`, `type`, `label`, `cycleMinutes`) for `/m/:machineId` deep links. |
| `POST` | `/api/machines/:id/reports` | Body `{ "kind": "started" \| "wrong" \| "broken" \| "fixed" \| "collected", "cycleMinutes"?: number }`. Requires `X-Device-Id`. Rate-limited per device and per IP (defaults 10 / 30 per 10 min), returns `201` and refreshes the report source immediately. |
| `POST` | `/api/watches` | Create a watch: `{ "kind": "next_free", "roomId", "machineType" }` or `{ "kind": "cycle_done", "machineId" }`. Requires `X-Device-Id`. |
| `DELETE` | `/api/watches/:id` | Cancel a watch owned by this device. |
| `POST` | `/api/push/subscribe` | Store a browser PushSubscription (`{ endpoint, keys: { p256dh, auth } }`). Requires `X-Device-Id`. |
| `GET` | `/api/config` | Public client config: payment deep link, whether push is enabled, VAPID public key, client poll interval. |
| `GET` | `/api/health` | DB status, enabled sources, and per-source last poll time/result, error, failure count, and next poll time. |

## PWA, push, and payments

- The web app is a PWA (manifest + service worker via `vite-plugin-pwa`,
  installable, standalone display, icons in `apps/web/public/icons/`).
  `npm run build && npm start` serves everything from one port.
- **Deep links** work in the PWA with client-side routing: `/r/:roomId` opens a
  room, `/m/:machineId` opens that machine's sheet, and
  `/m/:machineId?action=start` focuses "Start this machine" (QR stickers).
  First visit shows a one-time room picker; the chosen building + room is
  remembered and launching `/` lands on that room's grid.
- **Adoption kit** (in-app): "Invite your floor" shares `/r/:roomId`, and
  `/admin/posters` renders a print-friendly room poster plus per-machine QR
  sheet (QR → `/m/:machineId?action=start`), labelled "Only post with building
  permission." About shows a per-device "You've helped N loads." count.
- **Web Push** is enabled only when both `VAPID_PUBLIC_KEY` and
  `VAPID_PRIVATE_KEY` are set (generate with `npx web-push generate-vapid-keys`).
  Without them, push controls are hidden and the iOS "install to home screen"
  hint is shown. Watches are single-fire (`fired_at`): a room+type free-up
  watch, "Your cycle is done" at timer end (with a remembered default-on toggle
  on one-tap starts), and a "Collect your laundry" nudge `COLLECT_NUDGE_MIN`
  (default 10) after done unless marked collected. On iOS, web push requires
  the app to be added to the Home Screen; the UI shows a hint.
- **Payments** are never processed in Spin. The machine sheet's "Pay in vendor
  app" link uses `PAY_DEEPLINK_URL` if set, otherwise falls back to the App
  Store / Google Play. The vendor's name, logo, and brand colors are not used.
- The UI is mobile-first, follows the system light/dark theme, shows machine
  state as text + symbol + color (never color alone), and includes an
  About/privacy page.

## Seed data

`apps/server/seed/locations.json` defines buildings, rooms, and machines
(400 Broome Street: 1 building, 1 room, 12 machines) and is validated by
`packages/shared/src/seed.ts`. See [`apps/server/seed/README.md`](apps/server/seed/README.md)
for the schema, an example, and how `external_id` maps machines to the vendor.

## Discovery toolkit

`tools/discovery/` is a self-contained macOS + Android-emulator workflow for
learning the real vendor API shape (redacted capture → `SUMMARY.md`, plus a
jadx static-analysis fallback) so `mapHerculesResponse` can be completed. It is
never run by Spin and captures are gitignored. Run the guided flow with:

```bash
npm run discover
```

Everything is automated except two human moments: signing in to the vendor app
in the emulator window, and reviewing `SUMMARY.md` before typing `share`.
Read-only research on your own account; never pays, adds funds, starts machines,
changes account settings, or logs out; **no certificate-pinning bypass of any
kind** (no Frida, no objection, no APK patching/repackaging) — if pinning blocks
capture it falls back to static analysis and says so in `SUMMARY.md`. See
[`tools/discovery/README.md`](tools/discovery/README.md) for safety rules,
stages, flags, and troubleshooting.

## Project layout

```
apps/
  server/          Fastify API, SQLite + migrations, poller, sources, push, watches
    migrations/    plain SQL schema migrations (001_init.sql)
    seed/          real 400 Broome Street locations.json + schema docs
    src/           TypeScript source (sources/ holds simulated, hercules, report)
  web/             Vite + React + TypeScript PWA (pages, components, hooks, sw.ts)
packages/
  shared/          domain types, pure resolver, seed schema, API DTOs
tools/
  discovery/       emulator capture + summarize + jadx toolkit (Python/bash)
```

## Testing

```bash
npm test               # shared + server Vitest suites
npm run typecheck      # strict TS, all workspaces
npm run test:discovery # Python pytest for tools/discovery (see its README for venv setup)
```

## Out of scope

Payments, accounts/login, reservations/queues, busy-times charts, native apps,
admin dashboards, hardware sensors, and multiple universities are intentionally
not included. See `HANDOFF.md` for the current boundaries and next steps.
