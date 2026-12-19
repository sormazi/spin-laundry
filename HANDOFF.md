# Spin handoff

## Status

Spin's MVP is built and working in this repository on branch
`deepai-code/build-spin-laundry-mvp`. The repo is committed as small logical
commits (see `git log`). It is published as a private GitHub repo; see the
final build message / `git remote -v` for the exact URL.

What is in place:

- npm-workspaces monorepo: `packages/shared`, `apps/server`, `apps/web`.
- Fastify 5 + SQLite (`better-sqlite3`) server with plain SQL migrations,
  zod-validated API, rate-limited reports, watches, Web Push, and an in-process
  poller with per-source exponential backoff and health reporting.
- Pluggable `StatusSource` pipeline with `simulated` (default demo),
  `report` (from the `reports` table), and `hercules` (stubbed vendor source
  with pure, unit-tested mapping/inference helpers and `TODO(discovery)`
  markers).
- Pure shared resolver with thorough unit tests (report override, staleness,
  finishing threshold, confidence tie-break).
- Vite + React + TypeScript PWA (mobile-first, light/dark, manifest + custom
  service worker, 20 s polling while visible, hash routing, About/privacy page,
  machine sheet with start/report/pay-link/notify actions, Web Push client when
  VAPID keys are configured).
- Fictional seed data: 3 NYU-style halls, 5 rooms, 60 machines, with schema
  validation docs and reset/validate scripts.
- Discovery toolkit in `tools/discovery/`: emulator setup script, mitmproxy
  capture script + redacting addon, summarizer with secret self-scan (refuses to
  write on a match), jadx static scan fallback, fake fixture, and pytest suite.
- Docs: `README.md`, `ARCHITECTURE.md`, this file, `.env.example`, and
  `apps/server/seed/README.md`.

## Self-audit (honest)

### Definition of done — checklist

| # | Item | Result | Evidence / caveats |
| --- | --- | --- | --- |
| 1 | `npm install` | Pass | Installed all workspaces successfully; `package-lock.json` is committed. (In the build sandbox, network installs needed a one-off wider-permission approval; on your machine a normal `npm install` is expected.) |
| 2 | `npm run dev` shows seeded buildings + changing simulated status in one command | Pass (HTTP smoke) | `npm run dev` builds shared, starts Fastify on `:3000` and Vite on `:5173`; `/api/health` and proxied `/api/buildings` returned 3 buildings / 5 rooms / 60 machines; the simulated source inserted 60 observations on first poll. **Caveat:** the UI was typechecked, built, and served, but not manually clicked through in a real browser/device during the build. Visual layout, dark mode, and interactions have not been human-QA'd. |
| 3 | `npm test` passes, covering resolver (report override, staleness, finishing threshold, confidence tie-break), `inferFromLastVend`, `mapHerculesResponse` with placeholder fixture, poller backoff + kill switch, report rate limit | Pass | 42 tests in `@spin/shared` (37 resolver + 5 seed) and 65 tests in `@spin/server` across 7 files (env, poller, hercules, simulated, rate limit, watch service, API) — 107 Vitest tests, all passing. **Caveat:** there are no browser/E2E tests for the web UI, and push delivery is tested with injected fakes, not real push services. |
| 4 | `npm run build` + `npm run typecheck` with zero errors | Pass | `tsc` strict (`noUncheckedIndexedAccess`, `noImplicitOverride`) passes for shared, server, web; Vite build succeeds and emits `manifest.webmanifest`, `sw.js`, icons, and assets. |
| 5 | `npm start` serves prod build on one port | Pass | Verified on a test port: `/` (HTML), `/manifest.webmanifest`, `/sw.js`, `/api/health`, `/api/buildings`, `/api/rooms/:id/status`, `/api/config` all 200; static serving + SPA fallback are registered when `apps/web/dist` exists. Requires `npm run build` first. |
| 6 | `STATUS_SOURCES=hercules` with no env still runs and machines are `unknown` | Pass | Health reports `enabledSources: ["hercules"]`, source `lastResult: "ok"` with 0 observations; tested room returned only `unknown` states; one warning logged explaining missing env vars; no crash. |
| 7 | `npm run seed:validate` passes | Pass | Validated `/apps/server/seed/locations.json`: 3 buildings, 5 rooms, 60 machines. `npm run seed:reset` also ran successfully. |
| 8 | Discovery pytest passes and `summarize.py` runs on fake capture in `tools/discovery/fixtures/` | Pass | 40 pytest tests pass (`tools/discovery/.venv/bin/python -m pytest tools/discovery/tests -q`, also wired through `npm run test:discovery` using the venv when present). `python3 tools/discovery/summarize.py tools/discovery/fixtures/fake_capture.jsonl --screens "Home, Room view, Machine sheet"` wrote `tools/discovery/captures/SUMMARY.md` (9 requests, 5 endpoints) and printed the exact share instruction. **Caveat:** system `python3` (3.9) has no `pytest`; a local venv was created at `tools/discovery/.venv` (gitignored) and documented in the toolkit README. Discovery shell scripts were syntax-checked and `grep_endpoints.sh` was tested on a synthetic jadx-style directory, but nothing was run against a real emulator, APK, or mitmproxy (as instructed). |

### Skipped, stubbed, simplified, different, or suspected broken

- **Stubbed — Hercules network integration.** `HerculesSource.fetchObservations`
  never makes a network call. It logs once if env config is missing (returns
  `[]`), logs once if configured but undiscovered (returns `[]`), and has
  `TODO(discovery)` markers for base URL, endpoint(s), auth header, and response
  mapping. `mapHerculesResponse` uses a placeholder schema/status vocabulary and
  `fixtures/hercules-placeholder.json` is synthetic. This is by design until
  discovery is done.
- **Stubbed / unverified — discovery toolkit against real targets.** Per the
  brief, `setup_emulator.sh` and `capture.sh` were not run against an emulator
  or vendor app, and mitmproxy is not installed on the build machine. The addon
  was tested with fake flow objects; `grep_endpoints.sh` was tested on a
  synthetic dir; redaction + secret scan are unit-tested with fake JWT/email/
  card/phone values. Emulator-specific quirks (Android 14+ system CA trust,
  `adb remount` overlayfs behavior, apps that ignore the global proxy, TLS
  pinning) are documented with workarounds in `tools/discovery/README.md` but
  not verified on a device.
- **Simplified — watches / push delivery.** A watch is atomically claimed
  (`fired_at` set) *before* sending the push. If sending fails, or the device
  has no stored subscription, the watch stays fired and will not retry. There
  is no watch rate limit, expiry, or cleanup of unfired watches. Pushes have
  TTL 300 s; invalid subscriptions (404/410) are deleted. No real-browser
  PushManager/ServiceWorker push flow was exercised (no VAPID keys and no HTTPS
  in the build environment); iOS requires Add-to-Home-Screen and that path is
  untested on a real device.
- **Simplified — auth / abuse controls.** Per scope there are no accounts or
  logins. `X-Device-Id` is a client-generated UUID in `localStorage` and is
  trivially spoofable. Report rate limiting is an in-memory sliding window per
  process (defaults 10/device and 30/IP per 600 s); it resets on restart and
  does not coordinate across processes/instances. Watch creation and push
  subscription endpoints are not rate-limited.
- **Simplified — simulated state resets on restart.** `SimulatedSource` keeps
  its state in memory only, so restarting the server re-rolls machine states.
  Client-side personal countdowns ("I just started this") in `localStorage`
  survive restarts, but server-side simulated statuses do not.
- **Different — extra endpoint / behaviours.** `GET /api/config` was added so
  the PWA can learn the pay link, push availability, VAPID public key, and
  poll interval without build-time env. `POST /api/machines/:id/reports`
  returns `201` with `{ report, applied }`; `DELETE /api/watches/:id` returns
  `204`. Unknown `STATUS_SOURCES` names fail startup loudly; disabling a source
  hides its historical observations from the API immediately. The report
  endpoint validates the machine and body before consuming rate-limit quota.
- **Different — report retention/lookback.** `ReportSource` reads reports from
  the last 24 hours and emits all of them; the resolver only considers the
  newest report per machine. `reports` rows are never pruned. Only
  `observations` have 7-day retention (pruned on every stored poll).
- **Suspected broken / unverified — UI and PWA UX.** Typecheck and production
  build pass, and the server serves the built assets, but I did not visually
  inspect the PWA in a browser, test installability/offline behaviour, exercise
  the bottom sheet on touch, verify light/dark rendering, or test iOS home
  screen behavior. Treat visual polish/accessibility as needing a real QA pass.
- **Suspected rough edge — health `lastPollAt`.** Top-level `lastPollAt` is the
  max across enabled sources; per-source `lastPollAt`/`nextPollAt` are
  authoritative. A configured-but-undiscovered Hercules source reports
  `lastResult: "ok"` with `observationCount: 0` (it returned `[]`
  intentionally), which could look healthy in monitoring even though no real
  data is arriving.
- **Suspected rough edge — discovery redaction.** Redaction is regex/heuristic
  based: it redacts card-like numbers (Luhn-valid or grouped 13–19 digits),
  phones with separators or `+` international format, emails, JWTs, Bearer/
  Basic values, and secret-named keys, and skips payment-like routes. A novel
  secret format in a benign-named field could still slip into a raw capture.
  The summary's secret scan is a safety net; the README tells the user to review
  `SUMMARY.md` themselves before sharing. Raw captures under `captures/` are
  gitignored but remain sensitive.
- **Not done (intentional out-of-scope):** payments, accounts, reservations/
  queues, busy-times charts, native apps, admin dashboards, sensors, multiple
  universities. No load/performance testing, no CI config, no Docker/deploy
  configuration, and no real NYU hall seed data were added.

## Hercules integration takeover checklist

Use this as the ordered path from stub to live vendor status.

1. **Discover the vendor API (you, on your Mac).** Follow
   `tools/discovery/README.md`: create a Google APIs (not Google Play) AVD,
   `brew install mitmproxy`, `tools/discovery/setup_emulator.sh`, then
   `tools/discovery/capture.sh`. Browse only availability/room/machine screens
   (no payments/add-funds/checkout, no credentials). Press Ctrl-C, review
   `tools/discovery/captures/SUMMARY.md` yourself, and share it. If pinning
   blocks capture, `tools/discovery/grep_endpoints.sh <apk>` writes
   `captures/STATIC_ENDPOINTS.md` as a fallback.
2. **Map seed machines to vendor ids.** Fill `external_id` in
   `apps/server/seed/locations.json` for every machine the vendor exposes
   (unique; leave `null` for machines not in the vendor app). Run
   `npm run seed:validate` and `npm run seed:reset` (reset wipes local
   observations/reports/watches for machines).
3. **Update the pure mapping first.** In `apps/server/src/sources/hercules.ts`
   replace the `TODO(discovery)` placeholders:
   - `rawMachineSchema` / `rawResponseSchema` → real payload shape (keep the
     schema tolerant and `safeParse`-based so malformed responses map to `[]`).
   - `PLACEHOLDER_STATUS_MAP` → real status vocabulary (map unknown/unrecognised
     values to `unknown`, out-of-order/offline to `broken`/`unknown` as
     appropriate).
   - `mapHerculesResponse` → real field names, timestamps/timezones, cycle
     minutes, confidence values; keep skipping machines absent from
     `machinesByExternalId`.
   - `inferFromLastVend` → adjust if the vendor only exposes last-vend times;
     keep invalid inputs returning `unknown` rather than throwing.
   - Replace `apps/server/src/sources/fixtures/hercules-placeholder.json` with a
     small **synthetic/redacted** fixture matching the real shape (never commit
     real tokens or personal data).
4. **Implement `fetchObservations`.** Replace the TODOs with the real request(s):
   normalize `HERCULES_BASE_URL`, call the discovered location/machine endpoint
   for each id in `HERCULES_LOCATION_IDS` (or one bulk call), send
   `HERCULES_AUTH_TOKEN` in the confirmed header format plus any required extra
   headers, add a request timeout (`AbortSignal.timeout`), check `response.ok`,
   parse JSON, and return `mapHerculesResponse(raw, this.machinesByExternalId(), this.now())`.
   Keep the outer `try/catch` so errors return `[]` and the poller's backoff +
   health reporting handle failure; never log the auth token.
5. **Update tests.** Extend `apps/server/src/sources/hercules.test.ts` with the
   real fixture: success mapping, status vocabulary, missing external ids,
   malformed payloads, HTTP error handling, timeout/exception path. Keep
   `inferFromLastVend` tests passing. Run `npm test` and `npm run typecheck`.
6. **Configure and verify locally.** Set `HERCULES_BASE_URL`,
   `HERCULES_AUTH_TOKEN`, `HERCULES_LOCATION_IDS`, and
   `STATUS_SOURCES=hercules,report` (keep `report` so student overrides still
   work; `hercules` alone disables report overrides). Start the server, confirm
   `GET /api/health` shows `hercules` `lastResult: "ok"` with a non-zero
   `observationCount`, and inspect `GET /api/rooms/:id/status` for correct
   states/estimated ends. Re-check `STATUS_SOURCES=hercules` with no env still
   yields `unknown` without crashing.
7. **Operate it.** Decide how to rotate/refresh the vendor token (currently a
   static env var; there is no automatic refresh), watch `consecutiveFailures`
   in `/api/health`, tune `POLL_INTERVAL_SEC` against `STALE_AFTER_SEC` so
   healthy data does not flap to `unknown`, verify `finishing`/`broken`/stale
   behavior against real data, and do an end-to-end watch/push test with real
   VAPID keys over HTTPS. Update docs (`README.md`, this file, seed README) and
   remove the "stub" wording once live.

## Notes from the user

*User: add anything the build got wrong or skipped here.*

## Decisions

Ambiguities resolved during the build (change any of these if you disagree):

- **Sources and switch-off.** `STATUS_SOURCES` accepts
  `simulated`, `hercules`, `report`; defaults to `simulated,report`. Unknown
  names or an empty list fail startup. Only listed sources are constructed and
  polled. Read-side resolution only considers observations whose `source` is in
  the enabled list, so removing a source hides its history. `STATUS_SOURCES=report`
  is the hard kill switch; report posts still store rows and return
  `applied: false` when the report source is disabled.
- **Report semantics.** Kinds map to observations as: `started` → `in_use` with
  `estimatedEndAt = created_at + machine.cycle_minutes` (confidence 0.9),
  `wrong` → `unknown` (1.0), `broken` → `broken` (1.0), `fixed` → `free` (1.0).
  In the resolver, an active report beats automated sources; `started` stays
  active until its estimated end, others for `REPORT_OVERRIDE_SEC` (600 s). Only
  the newest report is considered; when it expires, automated data resumes.
  Reports are kept indefinitely; `ReportSource` emits reports from the last 24 h.
- **Resolver tie-breaks and staleness.** freshest `observedAt` wins, ties break
  on higher `confidence`, then lexicographically smaller source name.
  Staleness (`STALE_AFTER_SEC`, 600 s) applies to automated observations only;
  stale status becomes `unknown` while preserving the stale observation's
  `source`/`lastUpdated`/`confidence`. An `in_use` observation with less than
  `FINISHING_THRESHOLD_SEC` (300 s) left — including overdue — resolves to
  `finishing`; the source must publish `free` itself.
- **Polling / health.** Default `POLL_INTERVAL_SEC=90`. Each source is polled
  immediately at startup and then on its own due time; failure retries start at
  5 s, double per consecutive failure, and cap at 15 minutes. Health and
  post-poll hooks (watch evaluation) run after each source poll; hook failures
  do not fail the source. `GET /api/health` reports `ok`/`db`, enabled sources,
  top-level `lastPollAt` (max across sources), and per-source `lastResult`,
  `lastError`, `observationCount`, `consecutiveFailures`, `nextPollAt`.
- **API shape.** No auth per scope; write endpoints that act for a device
  require a UUID `X-Device-Id` header (400 if missing/invalid). Reports return
  `201 { report, applied }`; watches return `201 { watch }`; delete returns
  `204`; unknown rooms/machines/watches return `404` with `{ error, message }`;
  body validation uses strict zod schemas (extra fields rejected). `GET /api/config`
  exposes `payDeeplinkUrl`, `pushEnabled`, `vapidPublicKey`, and
  `clientPollIntervalSec` (20).
- **Rate limiting.** In-memory sliding window, default 10 reports per device
  and 30 per IP per 600 s, configurable via
  `REPORT_RATE_LIMIT_PER_DEVICE`, `REPORT_RATE_LIMIT_PER_IP`,
  `REPORT_RATE_WINDOW_SEC`. Returns 429 with `Retry-After` and a `scope` field.
- **Watches / push.** `next_free` fires when the room resolves ≥1 free machine
  of the requested type; `cycle_done` fires when the watched machine resolves
  to `free`. Watches are claimed (`fired_at`) atomically before sending and are
  single-attempt (no retry on failed push). Web Push is enabled only when both
  VAPID keys are set; payload is `{ title, body, url, tag }` with TTL 300 s, and
  404/410 subscriptions are removed. iOS requires Add-to-Home-Screen; UI shows a
  hint.
- **Hercules stub.** Pure helper `inferFromLastVend` treats a vend within its
  cycle window as `in_use` with an end time and otherwise `free`; invalid inputs
  return `unknown`. Placeholder status map and response schema are documented in
  `hercules.ts`; missing env logs once and returns `[]`; configured but
  undiscovered logs once and returns `[]`; `fetchObservations` never throws.
- **Simulated source.** All status is simulated in memory: washers 30–40 min,
  dryers 45–60 min (configured cycle used as centre with ±10% jitter, clamped),
  busy probability by local time (evenings/weekends busier, late night quiet),
  broken spells 15–120 min. Emits one observation per machine per poll; state
  resets on server restart.
- **Seed data.** Fictional NYU-style halls: Waverly House (Garden Level Laundry,
  floor G: 4 washers + 4 dryers; Upper Class Laundry, floor 3: 5 + 5),
  Lafayette Commons (Lower Level Laundry, floor LL: 6 + 6), Palladium Annex
  (East Wing Laundry, floor 2: 7 + 7; West Wing Laundry, floor 4: 8 + 8) —
  5 rooms, 60 machines; machine types/labels laid out on a simple grid. Every
  machine has a unique placeholder `external_id` (`cp-hercules-...`) ready to be
  replaced with real vendor ids. Seed validation is strict (unknown fields,
  duplicate ids/labels/grid positions/external ids rejected).
- **Database.** SQLite via `better-sqlite3`; migrations are plain SQL files in
  `apps/server/migrations/` tracked in `schema_migrations`; ISO-8601 UTC text
  timestamps; observations pruned after 7 days on each stored poll; seed loads
  automatically only when `buildings` is empty.
- **PWA / web.** Hash routing (`#/`, `#/room/:id`, `#/about`) so one static
  `index.html` works for all routes and push links; `/api/rooms/:id/status` is
  polled every 20 s while the tab is visible and on visibility change; the last
  selected room, device UUID, personal start timestamps, and watch mirrors live
  in `localStorage`. Machine state is always shown as text + symbol + color
  (never color alone). The vendor's name/logo/colors are not used. "Pay in
  vendor app" uses `PAY_DEEPLINK_URL`, falling back to generic App Store /
  Google Play links; no payments are processed.
- **Icons / styling.** Icons are simple generated teal "S" placeholders in
  `apps/web/public/icons/`; styling is hand-written CSS custom properties with
  light/dark via `prefers-color-scheme`, no component library.
- **Discovery toolkit.** Captures and summaries go to
  `tools/discovery/captures/` (gitignored, as is root `captures/`). Default
  proxy is `10.0.2.2:8080`; `setup_emulator.sh` installs the mitmproxy CA as a
  system CA via `adb root` + `adb remount` and sets the global proxy; it briefly
  starts `mitmdump` to generate a missing CA. `capture.sh` runs mitmdump with the
  addon and summarizes after Ctrl-C, prompting for visited screens
  (`--screens`/`SPIN_SCREENS`). JSONL records never include request headers,
  request bodies, or response headers; payment-like routes are skipped.
  Bodies are capped at 20 KB. `summarize.py` writes `captures/SUMMARY.md` only
  if its secret self-scan finds nothing; otherwise it prints masked matches and
  exits non-zero. `grep_endpoints.sh` is a heuristic jadx/static scan fallback
  and writes `captures/STATIC_ENDPOINTS.md`. Python tests live in
  `tools/discovery/tests/` (40 tests) and run via
  `tools/discovery/.venv/bin/python -m pytest` or `npm run test:discovery`.
  The fake fixture uses `api.laundryvendor.example` and synthetic data.
- **Tooling choices.** Node 20+ (tested on Node 26), npm workspaces, TypeScript
  5.9.3 strict with `NodeNext` for shared/server and `Bundler` for web. Fastify
  5 with `@fastify/static` 8 (v11 is incompatible with Fastify 5); `web-push`
  is imported as a namespace in ESM; PWA uses `vite-plugin-pwa` injectManifest
  with a custom `src/sw.ts`. Root `npm run test:discovery` prefers
  `tools/discovery/.venv/bin/python` when it exists.

## Next 5 recommended tasks

1. **Run the discovery workflow on your Mac** (emulator + `setup_emulator.sh` +
   `capture.sh`, no payments), review `SUMMARY.md` yourself, and add any
   corrections or skipped items under "Notes from the user" above.
2. **Implement the real Hercules source**: fill seed `external_id`s, replace
   the placeholder schema/status map/mapping with the captured payload, wire
   the HTTP request + auth header + timeout, add fixture-based tests, and verify
   `STATUS_SOURCES=hercules,report` end to end (plus token rotation needs).
3. **Do a browser/device QA pass on the PWA**: install as PWA on iOS and
   Android, check light/dark, countdowns, room grid, bottom sheet, tap targets,
   About page, offline shell, and fix any visual/accessibility issues.
4. **Make Web Push and watches production-ready**: test with real VAPID keys
   over HTTPS on a real device, add retry/unclaim or failure handling for
   watches, add watch rate limits/expiry/cleanup, and verify iOS Home Screen
   push behavior.
5. **Harden operations and seed real data**: persistent/distributed rate
   limiting if running more than one instance, HTTPS reverse-proxy/deploy
   setup, monitoring/alerting on source health and poll failures, DB backup and
   retention policy, and replace the fictional seed halls with real NYU
   buildings/rooms/machines and vendor ids.
