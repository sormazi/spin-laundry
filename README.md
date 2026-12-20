# Spin

Real-time laundry machine availability for NYU dorms — a mobile-first PWA that
shows which washers and dryers are free, in use, finishing, or broken in each
laundry room, with live countdowns, student reports, "notify me" watches, and
Web Push notifications.

Spin ships with a realistic **simulated** data source so it works fully offline
out of the box. A vendor integration point (`HerculesSource`) is stubbed and
ready for real API details gathered with [`tools/discovery/`](tools/discovery/README.md).

> The included buildings, rooms, and machines are **fictional**. Replace
> `apps/server/seed/locations.json` now contains the real 400 Broome Street room.

## Quick start

Requirements: Node.js 20+ (developed on Node 26) and npm 10+. Python 3.9+ is
only needed for the optional discovery toolkit.

```bash
npm install        # install all workspaces (shared, server, web)
npm run dev        # one command: Fastify on :3000 + Vite PWA on :5173
```

Open <http://localhost:5173>. You should see three seeded buildings, rooms with
washers and dryers, and statuses that change as the simulated source polls.
Vite proxies `/api` to the server on port 3000.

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
| `npm run e2e` | Builds everything, starts the production server with a temp DB and simulated data, and runs the Playwright phone-sized UI test (saves screenshots to `docs/screenshots/`). |

## How status works (short version)

1. Every status comes from a pluggable `StatusSource` that emits
   `MachineObservation { machineId, state, estimatedEndAt?, observedAt, source, confidence }`.
2. Enabled sources (`STATUS_SOURCES`, default `simulated,report`) are polled by a
   background poller (`POLL_INTERVAL_SEC`, default 90 s) with exponential
   backoff on failure (capped at 15 minutes). Devices only ever talk to Spin.
3. The **report source** turns `reports` rows into observations. In the pure
   resolver, an active student report beats automated sources (10 minutes by
   default, or until the estimated end for "I just started this").
4. Otherwise the freshest observation wins (ties break on confidence, then
   source name). Automated observations older than `STALE_AFTER_SEC` (600 s)
   become `unknown`; `in_use` with under 5 minutes left becomes `finishing`.
5. `GET /api/rooms/:id/status` runs the resolver; the PWA polls it every 20 s
   while the tab is visible.

There are three sources:

- **`simulated`** (default): offline demo with realistic 30–40 min washers,
  45–60 min dryers, busier evenings/weekends, and occasional broken machines.
- **`report`**: student reports stored in `reports` — "I just started this",
  "status looks wrong", "report broken", "it's fixed".
- **`hercules`**: **stub** for the CP Hercules vendor API. It logs once and
  returns `[]` unless `HERCULES_BASE_URL`, `HERCULES_AUTH_TOKEN`, and
  `HERCULES_LOCATION_IDS` are set, and even when configured it makes no network
  call until the `TODO(discovery)` placeholders are filled in. With
  `STATUS_SOURCES=hercules`, the server still runs and machines show `unknown`.

`STATUS_SOURCES=report` is the kill switch: no automated sources are constructed
or polled. Disabling a source also immediately hides its historical observations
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
| `POST` | `/api/machines/:id/reports` | Body `{ "kind": "started" \| "wrong" \| "broken" \| "fixed" }`. Requires `X-Device-Id`. Rate-limited per device and per IP (defaults 10 / 30 per 10 min), returns `201` and refreshes the report source immediately. |
| `POST` | `/api/watches` | Create a watch: `{ "kind": "next_free", "roomId", "machineType" }` or `{ "kind": "cycle_done", "machineId" }`. Requires `X-Device-Id`. |
| `DELETE` | `/api/watches/:id` | Cancel a watch owned by this device. |
| `POST` | `/api/push/subscribe` | Store a browser PushSubscription (`{ endpoint, keys: { p256dh, auth } }`). Requires `X-Device-Id`. |
| `GET` | `/api/config` | Public client config: payment deep link, whether push is enabled, VAPID public key, client poll interval. |
| `GET` | `/api/health` | DB status, enabled sources, and per-source last poll time/result, error, failure count, and next poll time. |

## PWA, push, and payments

- The web app is a PWA (manifest + service worker via `vite-plugin-pwa`,
  installable, standalone display, icons in `apps/web/public/icons/`).
  `npm run build && npm start` serves everything from one port.
- **Web Push** is enabled only when both `VAPID_PUBLIC_KEY` and
  `VAPID_PRIVATE_KEY` are set (generate with `npx web-push generate-vapid-keys`).
  Without them, "notify me" buttons are hidden. On iOS, web push requires the
  app to be added to the Home Screen; the UI shows a hint.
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
