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

## Self-reporting v1

Shipped on branch `deepai-code/self-report-v1` (PR into `main`). Live status now
comes entirely from student self-reports with deterministic timers doing most of
the work, so nobody has to report "free."

### What changed

- **Timer lifecycle + new state.** Added `done_awaiting_pickup` to the shared
  `MachineState` and resolver. A timed `started` report runs `in_use` →
  `finishing` (under 5 min) → `done_awaiting_pickup` at the timer end → `free`
  after `COLLECT_GRACE_SEC` (default 600 s). A `collected` or `fixed` ("It's
  free") report clears it immediately. Resolver output now carries `basis`
  (`timer` / `report` / `none`) and `autoFreeAt` for awaiting-pickup states.
- **Schema (migration `002_self_report_v1.sql`).** Rebuilt `observations`
  (adds `done_awaiting_pickup`), `reports` (adds `cycle_minutes`, `collected`),
  and `watches` (adds `collect_nudge`, `due_at`), preserving existing rows.
- **Near-zero-friction start.** Machine sheet's primary action is now "Start
  this machine" with cycle presets derived from the machine's `cycle_minutes`
  (60 min washer → 30/45/60; 54 min dryer → 30/45/54; default the machine's
  cycle). One tap writes a `started` report with the chosen `cycleMinutes`,
  starts a personal countdown, and (when push is configured, toggle default
  on and remembered) creates a personal `cycle_done` watch. Failures to set up
  the watch don't undo the start report.
- **Trust/freshness UI.** Every tile shows a text + icon badge: `timer`
  (running countdown), `reported Nm ago` (correction report), or
  `no recent data` (`unknown`), alongside the existing state text, shape,
  border, live countdown and "updated Ns ago" line. `done_awaiting_pickup` has
  its own label ("Awaiting pickup"), symbol (`◉`), double border, and countdown
  to auto-free.
- **Prominent one-tap corrections.** "It's free" (`fixed`), `In use (~Nm)`
  (`started` with the machine's `cycle_minutes`), "Broken" (`broken`), and
  "Collected" (`collected`) live in a 2×2 grid on the sheet; "Status looks
  wrong" (`wrong`) remains as a secondary action.
- **Notifications.** `next_free` room + type watches fire when the resolver
  shows ≥1 free machine of that type ("Notify me when a washer/dryer frees up
  in this room"). `cycle_done` fires at timer end ("Your cycle is done") and
  creates a one-shot `collect_nudge` due `COLLECT_NUDGE_MIN` (default 10) after
  done; it is cancelled/skipped if the latest report is `collected`/`fixed`.
  All watches are single-fire (`fired_at`). Without VAPID keys push controls
  are hidden and the existing iOS "install to Home Screen" hint is shown.
- **Deep links + client routing.** `/r/:roomId` opens a room; `/m/:machineId`
  opens that machine's sheet; `/m/:machineId?action=start` opens it with the
  Start action focused. Added `GET /api/machines/:id` for room lookup and a
  tiny path/hash router (`apps/web/src/router.ts`); legacy `#/room/:id` links
  still work. Production SPA fallback serves `index.html` for these paths.
- **Adoption kit.** First visit shows a one-time onboarding room picker that
  remembers building + room and lands on the room grid; launching `/` with a
  saved room redirects straight to `/r/:roomId` (`/rooms` remains the picker).
  Room page has "Invite your floor" (Web Share or clipboard copy of
  `/r/:roomId` with a short message). `/admin/posters` (no auth) renders a
  print-friendly room poster (QR → `/r/:roomId`) and per-machine QR sheet
  (QR → `/m/:machineId?action=start`), clearly labelled "Only post with
  building permission." About shows the per-device "You've helped N loads."
  counter (localStorage, no accounts/leaderboard).
- **Sources config.** Default `STATUS_SOURCES=report`; `simulated` stays for
  local demos (`STATUS_SOURCES=simulated,report`). `hercules` stub kept and
  disabled with the note "not viable via the resident app; requires a
  vendor/NYU partnership." `.env.example` documents `STATUS_SOURCES=report`,
  `COLLECT_GRACE_SEC`, `COLLECT_NUDGE_MIN`.
- **Dependencies.** Added `qrcode` + `@types/qrcode` to `@spin/web` (no QR
  library existed in the repo; the Python `qr` CLI in `tools/discovery/.venv`
  is not a web dependency).

### Tests added/updated

- `packages/shared/src/resolver.test.ts`: `moves through in_use -> finishing
  -> done_awaiting_pickup at the timer end`, `automatically becomes free after
  the default 10-minute grace period`, `honours a custom collectGraceSec`,
  `jumps straight to free when the grace period is zero`, `collected shortcut
  clears done_awaiting_pickup immediately`, `an It's free (fixed) correction
  also clears done_awaiting_pickup immediately`, `marks report-sourced
  corrections and no-data states with the right basis`, plus updated
  timer-grace expectations (`a started report overrides automated sources
  through its timer and grace period`).
- `apps/server/src/watchService.test.ts`: `waits through done_awaiting_pickup
  and fires when the timer auto-frees after grace`, `fires at timer end
  (done_awaiting_pickup) and schedules the collect nudge`, `skips the collect
  nudge when someone marks the machine collected`, `fires a started-report
  cycle_done watch at the timer end instead of waiting for free`; updated
  `next_free` and `cycle_done` tests.
- `apps/server/src/api.test.ts`: `honours cycleMinutes on a started report and
  accepts the collected kind`, `looks up a machine room for deep links`, `keeps
  simulated available as an explicit local demo source`; updated health and
  countdown lifecycle tests.
- `apps/server/src/env.test.ts`: `defaults to report (production
  self-reporting)` and `COLLECT_GRACE_SEC` / `COLLECT_NUDGE_MIN` expectations.
- `apps/web/e2e/laundry.spec.ts`: `onboarding, Start this machine countdown,
  and It's free correction clears it`, `deep links /r/:id and
  /m/:id?action=start resolve in the built PWA`, `all-states fixture shows
  every state including done_awaiting_pickup with trust badges`.
- Refreshed phone-sized (390×844) screenshots in `docs/screenshots/`:
  `home.png`, `room.png`, `machine-sheet.png`, `room-all-states.png`, and new
  `done-awaiting-pickup.png`.

### Commits

- `36a4d64` feat(shared): add done_awaiting_pickup timer lifecycle and trust basis to resolver
- `6b31a40` feat(server): self-reporting v1 schema, report kinds, cycle nudge, and report default
- `9766e52` feat(web): one-tap start, corrections, trust badges, deep links, and adoption kit
- `5c181c9` test(e2e): cover start/correction flow, deep links, and done_awaiting_pickup screenshots
- docs commit (this file + README) follows on the same branch.

### Verification

`npm install`, `npm run dev` (serves 400 Broome grid; API health shows
`enabledSources: ["report"]`), `npm run build`, `npm run typecheck`,
`npm run seed:validate`, `npm test` (49 shared + 71 server = 120 tests), and
`npm run e2e` (3 Playwright tests, 390×844 screenshots) all pass.

## Self-audit (honest)

### Definition of done — discovery automation round

| # | Item | Result | Evidence / caveats |
| --- | --- | --- | --- |
| 1 | `npm test` and discovery pytest pass (incl. new crawler / summarize-diff / secret-scan tests) | Pass | `npm test`: 42 `@spin/shared` + 65 `@spin/server` Vitest tests. Discovery: 95 pytest tests (40 prior + 55 new: crawler safety/allow/deny/loop/dry-run, summarize multi-pass diff, pinning, state, share, APK tools). **Caveat:** crawler tests use saved uiautomator XML dumps and a mocked uiautomator2 device; no real vendor UI was exercised. |
| 2 | `shellcheck` passes on every `.sh` in `tools/discovery/` | Pass | `shellcheck tools/discovery/*.sh` → clean (includes new `discover.sh`, `install_cert.sh`, `pull_apk_from_phone.sh`; the prior SC2337 in `setup_emulator.sh` was fixed). Scripts are bash 3.2-compatible (macOS default). |
| 3 | `npm run discover -- --help` prints stages and flags | Pass | Lists all 12 stages, all flags (`--resume`, `--from`, `--dry-run`, `--monitor-minutes`, `--no-monitor`, `--skip-crawl`, fixtures, `--no-push`, `--port`, `--avd-name`) and env overrides. |
| 4 | `npm run discover -- --from summarize` succeeds on a fake multi-pass fixture where a field changes between passes, and the field appears under "Fields that changed between monitor passes" | Pass | Ran the exact command `npm run discover -- --from summarize` with no capture present: since there is no live capture it prints a warning and falls back to the bundled **synthetic** `fixtures/fake_capture_multipass.jsonl` + `.meta.json` (the same fixture is also selectable explicitly with `--fixture-capture` / `--fixture-meta`). Exit 0; `captures/SUMMARY.md` header shows run mode, pinning verdict, **Monitor passes: 3**; the section lists `machines[].status`, `machines[].estimatedEndAt`, `status`, `statusUpdatedAt` etc. with value types and change counts (1 of 2 transitions), flagged as likely status/time fields. **Caveat:** with a real `captures/capture.jsonl` present the command summarizes that real capture instead; the synthetic fallback is flagged as non-shareable (typing `share` is refused). In a non-interactive shell the review stage does not share and teardown leaves the emulator alone. |
| 5 | Crawler `--dry-run` works against fixture dumps | Pass | `python3 tools/discovery/crawl.py --dry-run --fixture-dir tools/discovery/fixtures/ui --out-dir /tmp/crawl-test` exits 0, prints every would-tap (`Founders Hall`, `Harbor Annex`) and makes zero taps; the mocked-device test asserts no `click`/`swipe`/`press` calls. Deny list blocks `Pay $2.25`, `Start machine`, `Add funds`, dialogs titled `Start machine?` / `Add funds to wallet`; text fields are never candidates; loop detection skips already-tapped selectors and re-navigates via the recorded path. |
| 6 | `npm run e2e` passes and screenshots exist | Pass | `npm run e2e` builds everything, starts the production server with a temp SQLite DB and `STATUS_SOURCES=simulated,report`, drives Chromium (390×844): Home → building/room → room view → machine sheet. Asserts every card has state text + `W1` shows `In use` and a `MM:SS left` countdown; sheet shows `In use`, `${n}:${n} left`, and the pay link. Wrote `docs/screenshots/home.png`, `room.png`, `machine-sheet.png` (390×844 PNGs, committed). Playwright came from `@playwright/test@1.66.1`; `npx playwright install chromium` was run on this machine. **Caveat:** the countdown is made deterministic by posting a `started` report to `waverly-garden-w1` via the API in the test. |
| 7 | Did NOT install the vendor app or run a real capture | Pass with caveat | No vendor app installed, no mitmproxy capture, no proxy override, and no UI tapped on the pre-existing `emulator-5584`. Preflight/AVD/boot/cert/capture were validated statically (`bash -n`, shellcheck, mocks, pytest). **Incident/caveat:** while testing interactive preflight, the script continued past failing stages and reached the pre-existing unrelated emulator (a grocery-list app): `install_cert.sh` failed before changing anything (no mitmproxy CA), `apk` failed (no APK), `login` saved one local gitignored screenshot, and `crawl.py` logged one screen with **zero candidates and zero taps** before the test timeout killed it (no capture proxy was running). The local screenshot/log/state were deleted. `discover.sh` was then hardened: it aborts at the first failed stage, skips explore/monitor unless mitmdump is active, and only accepts an emulator whose AVD name is `spin-discovery` (or an explicit `ANDROID_SERIAL`), leaving unrelated emulators untouched. |

### Definition of done — checklist (build round)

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

- **Unverified on real hardware — discovery automation.** `npm run discover`
  was exercised end to end only on the bundled fake multi-pass fixture
  (`--from summarize`), fixture-driven crawler runs, and unit tests. The real
  emulator stages (`avd`, `boot`, `cert` tmpfs overlay, `login`, `capture`,
  `explore`, `monitor`) and the pinning static fallback (`jadx`) were
  shell-checked/static-checked but not run against the vendor app or a real
  AVD because the brief forbids installing the vendor app or running a real
  capture. Preflight on this machine found: Android SDK at
  `~/Library/Android/sdk` with cmdline-tools/platform-tools/platform-35 only
  (no `emulator` binary or system image), mitmproxy and jadx missing → those
  stages will prompt for `sdkmanager`, `brew install mitmproxy`, `brew install
  jadx` on first run.
- **Heuristic — crawler allow/deny lists.** `crawl.py` uses word-boundary
  denylist phrases (`pay`, `start`, `confirm`, ...) and keyword allowlist; a
  vendor UI label phrased unusually could be missed (it would then not be
  tapped) or a harmless label containing a deny word would be skipped. Dialogs
  with a deny phrase are always backed out of. Screen identity is
  package+hash(sorted texts, resource-ids); a screen that only changes
  whitespace will not be distinguished.
- **Heuristic — pinning verdict.** `pinning.py` treats TLS failures with no
  decrypted response for that host as "pinning likely" and parses common
  mitmdump log lines; it cannot prove pinning vs. a misconfigured proxy/CA, and
  some mitmproxy versions may not expose the SNI in `tls_failed_client` (the
  log fallback covers that). No bypass is attempted by design.
- **Simplified — static fallback.** `jadx -d` runs on every APK in
  `tools/discovery/apk/` during the static fallback; if jadx fails for one
  split the summary still records the pinning verdict. The `grep_endpoints.sh`
  output is heuristic and noisy.
- **Simplified — monitor passes.** `monitor_pass_count` uses
  `ceil(minutes/5)` passes after explore; the explore stage runs the crawler
  with `--monitor-passes N` and `--monitor-interval 300`, and the separate
  `monitor` stage only runs if explore did not complete the passes (it is a
  safety net for `--skip-crawl`/custom paths and sleeps 300 s between passes).
  When resuming into explore/monitor, `discover.sh` restarts `mitmdump` and
  appends to the same capture file rather than starting a second session.
- **Different — `install_cert.sh` vs. `setup_emulator.sh`.** The new cert
  stage uses a tmpfs overlay (`mount -t tmpfs` + snapshot/restore of the
  original cacerts dir), so it does not need `adb remount`/`-writable-system`;
  the legacy `setup_emulator.sh` (adb remount path) is kept for manual use. The
  overlay is lost on reboot and is re-applied every run.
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

### Safety hardening + real-data pass

Run locally on simulated data only; no emulator was started, no vendor app was
installed and `npm run discover` was not run in this pass.

| Item | What changed | Test / evidence | Commit |
| --- | --- | --- | --- |
| Subtree-aware crawler deny (hand hotfix kept) | `evaluate_screen` and `detect_blocking_dialog` read the candidate's whole subtree (`text`, `content-desc`, `resource-id`) instead of only the element's own `node.label`, so a clickable container whose child says `Pay $2.25` is blocked. Resource-id separators are normalized for matching, and the remaining `label = node.label` sites were audited/replaced. | `test_clickable_container_with_child_pay_is_blocked`, `test_clickable_container_with_child_start_cycle_is_blocked`, `test_content_desc_only_child_add_funds_is_blocked`, `test_resource_id_only_pay_child_is_blocked`, `test_positive_control_washer_available_child_stays_candidate`; fixtures `container_*.xml`. | `b21cfe4` |
| Screen-level loophole | Removed the `screen_denied and not list_items and not non_item_allowed` bypass; per-candidate subtree deny check runs on every candidate regardless of lists/allow-list. Dialogs and bottom sheets with deny text always press Back and record `blocked`. Denied controls are logged as skipped (`blocked: deny phrase`). | `test_list_screen_with_deny_row_still_browses_safe_rows`, `test_bottom_sheet_with_deny_phrase_blocks_screen`, `test_blocked_bottom_sheet_presses_back`; fixtures `room_mixed_rows.xml`, `sheet_pay.xml`. | `27f4f18` |
| Cleanup / traps / self-heal / `--cleanup` | `discover.sh` now traps `EXIT`, `INT`, `TERM`, `HUP` (clears proxy on `spin-discovery`, stops `mitmdump`, releases lock, prints resume hint); capture writes `.state/mitmdump.pid`; a startup self-heal and `--cleanup` stop a stale mitmdump from that PID file (only if its command line mentions mitmdump) and clear a non-default `http_proxy` on the `spin-discovery` emulator only; a live `.lock` makes `--cleanup` exit 3. | Manual local simulations: stale same-name process stopped and PID file removed; non-mitmdump PID left alive; live lock → `--cleanup` exit 3. **Caveat:** no live emulator/proxy was touched in this pass. | `27f4f18` |
| Device targeting | Every `adb` call in `discover.sh` uses `-s "$SERIAL"` resolved from `spin-discovery` (or `ANDROID_SERIAL`); `install_cert.sh` and `setup_emulator.sh` now refuse any AVD other than `spin-discovery`/`SPIN_AVD_NAME`; `pull_apk_from_phone.sh` resolves a single serial and `adb_cmd` refuses to run without `-s`. | `shellcheck tools/discovery/*.sh`; `bash -n`; grep audit; unit tests for `apk_tools.py` (passes `--serial`). | `27f4f18` |
| Cert stage SELinux | `install_cert.sh` runs `setenforce 0` on the resolved `spin-discovery` device before the tmpfs mount, logs `SELinux: Enforcing -> Permissive` (or warns if still Enforcing), and re-applies every run. | `bash -n`, `shellcheck`; static review only (no emulator run). | `27f4f18` |
| `pull_apk_from_phone.sh` bash 3.2 | Replaced `mapfile` with a `while IFS= read`/awk device list; macOS bash 3.2 syntax check passes. | `/bin/bash -n tools/discovery/pull_apk_from_phone.sh`; `shellcheck tools/discovery/*.sh` clean. | `27f4f18` |
| Share step hygiene | Re-scans the exact bytes copied into `docs/discovery/<date>/`; stages only those relative paths via a temp `GIT_INDEX_FILE` (never `git add -A`); pushes only `refs/heads/<summary-branch>`; restores the starting branch's working tree (including pre-existing files/empty dirs); removes the local branch if push fails (no partial commit). `--no-push` returns 0. | `test_share_refuses_secret_and_commits_only_reviewed_files`, `test_share_pushes_to_remote`, `test_share_scans_exact_copied_bytes`, `test_share_push_failure_removes_local_branch_and_restores_tree`, `test_share_restores_pre_existing_docs_file_and_clean_tree`. | `27f4f18` |
| Real seed (400 Broome Street) | Replaced fictional seed with **400 Broome Street** (1 building, 1 room `Laundry Room`, floor `B1`, 12 machines: washers W26–W31 at 60 min, dryers D26–D31 at 54 min/$1.00; W26/W27/W28 and D26/D27/D28 are confirmed visible numbers; 29–31 are clearly labeled estimate placeholders in `apps/server/seed/README.md`). `external_id` stays `null` with a TODO(discovery) note. Server/e2e tests updated to the new ids/labels/counts. | `npm run seed:validate` → 1 building, 1 room, 12 machines; `npm test` 65 server tests pass. | `fd3bccc` |
| UI QA on simulated data + screenshots | `npm run e2e`: phone room grid now two columns on narrow screens (labels/symbols no longer clipped); sheet pill shows the state symbol; state symbols are distinct shapes (`✓` free, `■` in use, `◐` finishing, `✕` broken, `?` unknown) plus text and border style; `updated Ns ago` shown on every card; countdown tick asserted. Refreshed `docs/screenshots/{home,room,machine-sheet}.png`, added `room-all-states.png` (test-only status route fixture covering all five states). | `npm run e2e` passes; all four screenshots are 390×844; `npm run typecheck`; `npm run build`. | `8503dc1` |

**Skipped / not done in this pass:** no real emulator, vendor app, mitmdump,
`npm run discover`, or live `adb`/proxy cleanup was run (explicitly out of
scope). The `setenforce 0` + tmpfs cert flow, stale-proxy clearing on a real
device, and `pull_apk_from_phone.sh` against a real phone are statically/unit
validated only. `react`/`apps/web` has no standalone unit-test runner; UI
checks are the Playwright e2e test.

## Discovery automation

`npm run discover` (wrapper for `tools/discovery/discover.sh`) replaces the
manual multi-step workflow with one guided, idempotent, resumable command. See
`tools/discovery/README.md` for the full stage list, flags, troubleshooting, and
individual tools.

- **Stages** (progress in `tools/discovery/.state/`, gitignored): `preflight`
  (checks macOS/arch/Homebrew/Android SDK/mitmproxy/jadx/venv; prints exact
  install commands and asks before running), `avd` (creates `spin-discovery`
  from Android 13 / API 33 Google APIs, matching arch), `boot` (visible window,
  waits for `sys.boot_completed`), `cert` (`install_cert.sh`: `adb root` + tmpfs
  overlay on `/system/etc/security/cacerts`, preserves existing certs/perms/
  labels, re-applied each run), `apk` (already installed → `APK_PATH` /
  `tools/discovery/apk/` → `pull_apk_from_phone.sh`; supports APK, split APKs,
  `.xapk`, `.apks`), `login` (human checkpoint 1), `capture` (`mitmdump` +
  `log_endpoints.py`, emulator proxy `10.0.2.2:8080`, trap always clears proxy
  and stops mitmdump), `explore` (`crawl.py` ~5 min), `monitor` (passes every
  5 min, default 30 min, `--monitor-minutes` / `--no-monitor`),
  `summarize` (pinning check → static fallback if likely: `jadx -d` into
  gitignored `decompiled/` + `grep_endpoints.sh` → `captures/STATIC_ENDPOINTS.md`;
  `SUMMARY.md` header + **Fields that changed between monitor passes** + secret
  self-scan), `review` (human checkpoint 2: open in `$EDITOR`/`less`, type
  `share`; `share_summary.py` re-scans, copies only `SUMMARY.md` /
  `STATIC_ENDPOINTS.md` to `docs/discovery/<date>/`, commits on
  `discovery/summary-<date-time>` via git plumbing, pushes), `teardown` (clears
  proxy, stops mitmdump, asks about shutting the emulator down — default leave
  running — prints final report).
- **Resume/restart:** `--resume` skips completed stages; `--from <stage>`
  restarts from a stage (clears later completions). Unknown stage exits 2.
- **Flags:** `--help`, `--dry-run`, `--monitor-minutes N`, `--no-monitor`,
  `--skip-crawl`, `--no-push`, `--port N`, `--avd-name NAME`, `--stage-help`,
  `--fixture-capture PATH`, `--fixture-meta PATH` (testing).
- **Safety enforced in code:** single-session lock directory
  (`.state/.lock`, second concurrent run exits 3); monitor interval clamped to
  ≥ 300 s; no pinning bypass (no Frida/objection/patching); payment-like routes
  skipped by the addon; crawler never taps deny phrases, never types into text
  fields, backs out of deny dialogs, dry-run makes no taps; share only ever adds
  `docs/discovery/<date>/{SUMMARY,STATIC_ENDPOINTS}.md` via a temp git index
  (never stages captures/APKs/screenshots/decompiled source) and re-runs the
  secret scan, refusing on any hit.
- **New testing fixtures:** `fixtures/fake_capture_multipass.jsonl` +
  `.meta.json` (three passes, 7 changed fields across 2 endpoints, raw values
  absent from the diff section), `fixtures/ui/*.xml` + `manifest.json`
  (`home`, `room`, `machine`, `details`, `dialog_pay`, `dialog_pay_title`,
  `room_dialog`).
- **E2E:** `npm run e2e` (Playwright 1.66.1, Chromium) builds the app, starts
  the production server with a temporary DB and `STATUS_SOURCES=simulated,report`,
  verifies Home → building/room → room view → machine sheet (state text +
  countdown), and saves 390×844 screenshots to `docs/screenshots/` (`home.png`,
  `room.png`, `machine-sheet.png`).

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

### Self-reporting v1 decisions

- **done_awaiting_pickup is derived, not stored.** The resolver synthesizes it
  from a timed `started` report after `estimatedEndAt` and before
  `estimatedEndAt + collectGraceSec`; after grace it returns `free` with
  `source: "report"`, `basis: "timer"`, `lastUpdated = grace end`. The DB
  observation CHECK still includes the state for future sources. Grace is
  `COLLECT_GRACE_SEC` (default 600 s; 0 jumps straight to free).
- **Collected vs It's free.** "It's free" keeps the existing `fixed` kind;
  "Collected" is a new `collected` report kind. Both map to `free` with
  confidence 1 in `ReportSource` and cancel a pending collect nudge. "In use
  (~Nm)" writes `started` with `cycleMinutes = machine.cycle_minutes`; `started`
  reports accept an optional `cycleMinutes` (1–240) stored in
  `reports.cycle_minutes` and used for `estimatedEndAt`.
- **Trust basis.** `ResolvedStatus.basis` and `MachineStatusView.basis` are
  `"timer"` for timer-driven states (including auto-free), `"report"` for
  report/observed states, and `"none"` for `unknown`/no data. Cards render a
  text + icon badge (`⏱ timer`, `✎ reported Nm ago`, `∅ no recent data`) in
  addition to state text/shape/border, never color alone.
- **Cycle presets.** Presets are the machine's `cycle_minutes` plus any of
  30/45/60 min below it, sorted; the machine's configured cycle is the default.
  The sheet sends the selected preset on Start, stores it with the local
  personal countdown, and labels the correction `In use (~<machine minutes>m)`.
- **Remembered notify toggle.** Stored per device in localStorage, default on.
  The `cycle_done` watch is only created when push is configured and the toggle
  is on; if push setup fails the started report still stands and the sheet
  reports the notification error. Without VAPID keys, push controls are hidden
  and the iOS install hint is shown.
- **Watch semantics.** `cycle_done` fires at `done_awaiting_pickup` (timer end)
  or `free`, then creates a `collect_nudge` watch due at timer end +
  `COLLECT_NUDGE_MIN` (default 10 min), deduped per device+machine. A nudge is
  marked fired without a push when the latest report is `collected`/`fixed` or
  the machine is no longer awaiting pickup/free. All watches are single-fire
  and claim `fired_at` before sending. Push URLs use the new deep links
  (`/r/:roomId`, `/m/:machineId`).
- **Deep links and routing.** Path routes `/r/:roomId`, `/m/:machineId`,
  `/m/:machineId?action=start`, `/admin/posters`, `/rooms`, `/about` are handled
  client-side (history pushState + popstate) while legacy `#/room/:id` and
  `#/about` still parse. `/` with a remembered room redirects to `/r/:roomId`;
  `/rooms` is the home/room picker and first visit shows the one-time onboarding
  picker. `GET /api/machines/:id` resolves a machine's room for `/m/:id`.
- **QR dependency.** No QR library was present in the JS workspaces, so
  `qrcode` (+ `@types/qrcode` dev types) was added to `@spin/web`; QRs are
  generated client-side as data URLs on `/admin/posters`. The page is
  unauthenticated for v1, print-styled, and every poster/QR sheet carries
  "Only post with building permission."
- **Helped-loads counter.** A localStorage counter (`spin:helpedLoads`)
  increments on each successful report from this device; About shows "You've
  helped N loads." No accounts, sync, or leaderboard.
- **Sources / demo.** Default is `STATUS_SOURCES=report`. E2E keeps
  `STATUS_SOURCES=simulated,report` explicitly for deterministic mixed-state
  screenshots; `simulated` remains a local demo option. `hercules` stays in
  `SOURCE_NAMES` so it can be opted into, but is disabled by default and
  documents why it is not viable via the resident app.
- **SQLite migration approach.** Migration 002 rebuilds `observations`,
  `reports`, and `watches` (copy → drop → rename → recreate indexes) because
  SQLite cannot alter CHECK constraints in place; existing rows are preserved
  and `due_at`/`cycle_minutes` default NULL.

### Discovery automation decisions

- **API 33 pinned deliberately.** The AVD uses Android 13 (API 33) Google APIs
  (`system-images;android-33;google_apis;<abi>`) because Android 14+ moved CA
  certificates into APEX; the tmpfs overlay over
  `/system/etc/security/cacerts` is simplest and most reliable on API 33.
  Google APIs (not Google Play) is required for `adb root`.
- **Cert via tmpfs overlay.** `install_cert.sh` mounts a tmpfs over
  `/system/etc/security/cacerts`, snapshots/restores original certs with
  `cp -rpa`, pushes `<subject_hash_old>.0` (mode 644, root:root,
  `restorecon`), and verifies the hash file exists in the overlay. Nothing
  persists across reboots, so it runs every session. `setup_emulator.sh`
  (adb remount path) remains as the legacy manual helper.
- **APK source preference.** Already-installed vendor package (heuristic names:
  hercules/laundry/spin/wash/...) → `APK_PATH` or `tools/discovery/apk/`
  (single `.apk`, split APKs via `install-multiple -r`, `.xapk`/`.apks`
  extracted), → `pull_apk_from_phone.sh` (preferred when empty; confirms the
  package against keyword guesses, pulls every `pm path` split). APK files are
  never patched, repackaged, or committed.
- **Pinning verdict and static fallback.** The addon records client TLS
  handshake failures in `*.tls.jsonl`; `pinning.py` also parses mitmdump log
  lines. Verdict is `pinning_likely` when there are TLS failures and zero
  decrypted responses (overall, or for a host with no decrypted response),
  `no_pinning` otherwise, `no_traffic` with neither. On `pinning_likely`,
  `discover.sh` runs `jadx -d` into `tools/discovery/decompiled/` (gitignored),
  `grep_endpoints.sh` → `captures/STATIC_ENDPOINTS.md`, and summarizes in
  static mode (`--allow-empty` permits zero live records). No bypass is ever
  attempted.
- **Monitor diff semantics.** `summarize.py --meta meta.json` reads `explore`
  + `monitor_passes` (or a `passes` list); each JSON response field path is
  compared across passes, counting transitions where its set of values differs.
  Only value *types*, change counts, pass counts, and a `likely_status_time`
  flag are rendered — never raw values. Status/time field names are matched by
  token (status/state/available/remaining/eta/time/updated/start/end/finish/...).
  A header always shows Run mode, Pinning verdict, Monitor passes.
- **Monitor cadence.** `--monitor-minutes` defaults to 30 → `ceil(minutes/5)`
  passes after explore; the crawler enforces a ≥ 300 s interval between passes
  and re-opens the same screens from the root by recorded selector path. The
  separate `monitor` stage is skipped when explore already ran the passes.
- **Share mechanics.** `share_summary.py` re-runs `scan_for_secrets` on each
  file, copies to `docs/discovery/<YYYY-MM-DD>/`, and creates
  `discovery/summary-<YYYY-MM-DD-HHMM>` (suffix `-2` on collision) with a
  temporary `GIT_INDEX_FILE` + `read-tree`/`hash-object`/`update-index`/
  `write-tree`/`commit-tree`/`update-ref`, then `git push -u origin <branch>`.
  The working tree / current branch is left untouched; only the summary files
  are committed. `discover.sh` prints `Summary pushed to \`<branch>\`.` on
  success and a resume hint on push failure.
- **Test/fixture flags.** `--fixture-capture` and `--fixture-meta` let the
  summarize/review/teardown path run without a device (used for DoD #4). In
  fixture mode teardown never touches `adb`, the proxy, or the emulator.
- **Fail fast + emulator ownership.** `discover.sh` stops at the first failed
  stage (prints the final report and resume hint; `teardown` is not run
  automatically, but the EXIT/INT trap clears the proxy and stops mitmdump if a
  capture was active). Every stage that talks to a device resolves the serial
  via `serial_is_ours`: it only accepts an emulator whose `adb emu avd name` is
  `spin-discovery` (or an explicit `ANDROID_SERIAL`), so an unrelated emulator
  already running on the machine is never touched. Explore/monitor are skipped
  if mitmdump is not active, so the crawler cannot run without a capture.
- **`state.py` formats.** `.state/state.json` holds `run_tag`, `completed`,
  `stages`, `run_mode`, `pinning_verdict`, `screens`, `monitor_passes`,
  device/tool paths; `.state/meta.json` holds `run_mode`, `pinning_verdict`,
  `screens`, `static_endpoints_file`, `explore`, `monitor_passes[]`. Both are
  gitignored.
- **E2E determinism.** `apps/web/e2e/start-server.mjs` starts the built
  production server on port 4173 with a temp SQLite DB (`os.tmpdir()`),
  `STATUS_SOURCES=simulated,report`, 2 s poll, generous report rate limits, and
  cleans up on exit. The spec posts a `started` report for
  `400-broome-laundry-w26` (UUID `X-Device-Id`) so the countdown card is
  deterministic; screenshots are captured at 390×844 after the sheet animation.
  A test-only Playwright route fixture (`stateShowcase()`) feeds a
  deterministic all-six-states room (including `done_awaiting_pickup`) for `room-all-states.png` and `done-awaiting-pickup.png`.


### Safety hardening + real-data decisions

- **Real seed shape.** `400-broome-street` → room `400-broome-laundry` ("Laundry Room", floor `B1`) with 6 washers (`W26`–`W31`, 60-minute washers, front-load Maytag/Hercules) and 6 dryers (`D26`–`D31`, 54 minutes for $1.00). Confirmed visible numbers 26–28 are exact; 29–31 are placeholders noted as estimates (JSON has no comments). All `external_id: null` with the `TODO(discovery)` note; fill from the live capture later. Tests use machine `400-broome-laundry-w26`.
- **Phone room grid.** On viewports under 560 px the room grid renders at most 2 columns and assigns cards by sequence (so 6-machine banks read as 3 rows of 2 and never clip labels/marks); at ≥560 px it restores the original position-aware grid (`position_x`/`position_y`). This is a layout fix only, no feature change.
- **State shapes.** Symbols were changed to distinct shapes (`✓` free, `■` in use, `◐` finishing, `✕` broken, `?` unknown); cards also use solid/hollow mark styling, dashed border for unknown, and strikethrough for broken. The machine sheet pill shows the same symbol next to its label.
- **All-states e2e fixture.** The all-states screenshot test intercepts `GET **/api/rooms/*/status` in Playwright and serves a deterministic fixture (one machine per state plus counts) after the real server-backed flow has already run; the production data path is still exercised by the first part of the e2e test. This is test-only and not shipped in the app.
- **Share cleanup semantics.** `share_summary.py` now builds the commit with a temporary index so the checked-out branch, index, and working tree are untouched at the end (it never runs `git checkout` or `git add`), removes the temporary summary branch on push failure, and stages only the relative summary paths. `--no-push` returns 0 because a local branch is a valid outcome.
- **Stale-process safety.** `discover.sh --cleanup` only stops a PID from `.state/mitmdump.pid` when `ps -p` shows a command line containing `mitmdump`, and only clears `http_proxy` on a serial that resolves to the `spin-discovery` AVD; it exits 3 if a live `.lock` indicates another discovery run.
- **SELinux for the cert overlay.** `install_cert.sh` calls `setenforce 0` on the discovery emulator right after `adb root` and before mounting the tmpfs; this is per-session (re-applied on each run, resets on reboot) and is logged with before/after `getenforce`. No other device is touched because the script refuses non-`spin-discovery` AVDs.

## Next 5 recommended tasks

1. **Validate push end-to-end on real phones** with VAPID keys over HTTPS:
   confirm `next_free`, "Your cycle is done", and "Collect your laundry" on iOS
   Home Screen and Android, and add retry/unclaim handling plus rate limits and
   expiry/cleanup for watches (claims currently fire once even if push fails).
2. **Pilot in 400 Broome with building permission**: print the room poster and
   per-machine QR sheet, verify the `?action=start` flow with a real phone
   camera, measure report adoption, and tune `COLLECT_GRACE_SEC`,
   `COLLECT_NUDGE_MIN`, and `REPORT_OVERRIDE_SEC` from real usage.
3. **Harden self-report trust**: add light per-device/room soft limits on
   `started`, let users dismiss a clearly wrong correction, show the report
   kind/time in the sheet, and consider a "still running" extension button.
4. **Device QA + accessibility pass on the new UI**: 390 px grid with trust
   badges, dark mode, sheet focus/trap, share sheet behavior on iOS/Android,
   and verify the printed poster/QR sheet on a real printer.
5. **Operations for report-only production**: persistent/distributed rate
   limiting if running multiple instances, HTTPS deploy with monitoring on
   `/api/health` and report volume/no-data rooms, DB backup and retention, and
   revisit the Hercules vendor partnership later (stub stays disabled).
