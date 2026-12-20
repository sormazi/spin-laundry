# Spin discovery toolkit

Purpose: help **you** learn the real laundry-vendor API shape and fields from an
Android emulator, so `mapHerculesResponse` (or any future `StatusSource`) can be
written with real data instead of guesses. Spin itself never talks to the vendor
app or captures your traffic — this toolkit runs only on your Mac and emulator,
and its captures stay local (`tools/discovery/captures/` is gitignored).

## Capture quickstart

The turnkey path to a first live capture. Nothing here pays, adds funds, starts
a machine, or changes account settings.

> **Static-analysis caveat:** the decompiled app does not route a QR scan to
> `api/rooms/status`. The scan handler treats the decoded value as a machine
> label and starts the machine token → vend flow; the Room status tab is what
> reaches `api/rooms/status` (legacy) or `api/rooms/room_status` (new). See
> [`docs/discovery/qr-flow.md`](../../docs/discovery/qr-flow.md). If the scan
> shows "Invalid QR Code", try `<16 digits>` as the argument.

1. **Make a QR code for the room's code** (the 16-digit number from the machine
   QR, passed exactly as written):
   ```bash
   tools/discovery/.venv/bin/python tools/discovery/make_qr.py <the 16-digit number>
   ```
   Writes `tools/discovery/captures/room_qr.png` (gitignored) and prints the
   absolute path and the encoded value. Open the PNG on your phone.
2. **Point the emulator's back camera at your Mac webcam** (one time; only
   affects the `spin-discovery` AVD):
   ```bash
   bash tools/discovery/camera_setup.sh
   ```
3. **Start the guided run** (cleans up any stale capture state first, then runs
   the stages without monitor passes):
   ```bash
   npm run discover -- --cleanup && npm run discover -- --no-monitor
   ```
4. **At the login pause** (human checkpoint 1): in the emulator window, open
   the vendor app's **Room status** tab and your room so its status request is
   recorded, then press Enter. If you also want to try the QR scanner, hold
   your phone's `room_qr.png` up to the Mac webcam and let the room view load;
   see the caveat above before relying on it. **No pay / card / start — only
   view the room.**
5. **Review and share:** open `tools/discovery/captures/SUMMARY.md`, check it
   yourself, then type `share` at the prompt.

Later, for a busy-window run with monitoring: use the full
`npm run discover` (the `monitor` stage re-opens the same room every 5 minutes,
default 30 minutes; see `--monitor-minutes`).

## Scanning the QR into the emulator

Primary method for putting the room-status request into a capture: display
`room_qr.png` on your phone, point the Mac webcam at it, and scan it in the
emulator's vendor app. The QR is the code printed on the machine-room QR (for
400 Broome Street, a 16-digit number). Per the static notes in
[`docs/discovery/qr-flow.md`](../../docs/discovery/qr-flow.md), this build's
scanner may not lead to `api/rooms/status` — in that case open the app's
**Room status** tab instead (the steps below still cover the camera setup):

1. Run `tools/discovery/.venv/bin/python tools/discovery/make_qr.py <the 16-digit number>`
   and open the generated `room_qr.png` on your phone (AirDrop, Photos, or any
   viewer).
2. Run `bash tools/discovery/camera_setup.sh` once to set
   `hw.camera.back = webcam0` in `~/.android/avd/spin-discovery.avd/config.ini`.
   This only affects the `spin-discovery` AVD; other AVDs are refused and left
   alone. The emulator launch equivalent is `-camera-back webcam0`
   (`npm run discover` reads the AVD config, so no extra flag is needed).
   Restart the emulator if it was already running.
3. Start `npm run discover` (or `npm run discover -- --no-monitor` for a quick
   single-pass run). At the login pause, open the vendor app's QR scanner, point
   the Mac webcam at `room_qr.png` on your phone, and wait for the room view to
   load. If the scan is rejected or does not show the room, open the **Room
   status** tab and your room instead. Then press Enter in the terminal.

Notes: the scanner uses the back camera (`OpenCameraInterface` picks the
`facing == BACK` camera), so `hw.camera.back` is what matters. The Mac webcam
appears in the emulator's `-webcam-list` as `webcam0` (typically FaceTime HD
Camera); use `-camera-back webcam0` or `-camera-back webcam1` if you prefer a
different host camera. On macOS, grant the terminal/emulator camera permission
the first time it asks. Static notes on what the app does with the decoded
value are in [`docs/discovery/qr-flow.md`](../../docs/discovery/qr-flow.md).

## Quick start: one command

```bash
npm run discover
```

That is the whole guided flow. It runs these stages in order, with a banner and
progress saved in `tools/discovery/.state/` (gitignored) after each one:

1. **preflight** — checks macOS, CPU arch (Apple Silicon → `arm64-v8a`, Intel →
   `x86_64`), Homebrew, Android SDK tools (sdkmanager, avdmanager, emulator,
   adb), mitmproxy, jadx, and the Python toolkit venv. For anything missing it
   prints the exact install command and asks before running it.
2. **avd** — creates the `spin-discovery` AVD from Android 13 (API 33) Google
   APIs (not Google Play), matching your arch, if it does not exist.
3. **boot** — starts the emulator in a visible window and waits for
   `sys.boot_completed` (with a timeout and a clear error).
4. **cert** — `adb root`, runs `setenforce 0` on the `spin-discovery` device
   only (API 33 Google APIs enforces SELinux and blocks the tmpfs mount; this
   resets on reboot and is re-applied every run), then installs the mitmproxy CA
   as a system CA using a tmpfs overlay on `/system/etc/security/cacerts`
   (preserves existing certs, permissions, and SELinux labels; does not survive
   reboot, so it is re-applied every run and verified).
5. **apk** — gets the vendor app onto the emulator. Preference order:
   already installed → `APK_PATH` or files in `tools/discovery/apk/` (single
   `.apk`, split APKs via `install-multiple`, or `.xapk`/`.apks` bundles) →
   `tools/discovery/pull_apk_from_phone.sh` (preferred source: pulls every APK
   split from your own Android phone over USB debugging, after you confirm the
   package name).
6. **login** — **HUMAN CHECKPOINT 1.** Launches the app and asks you to sign in
   in the emulator window, open your laundry room once, and press Enter. The
   scripts never type, read, store, or log your credentials. Afterwards it takes
   a screenshot (gitignored) to confirm the app is in the foreground.
7. **capture** — starts `mitmdump` with `log_endpoints.py` and points the
   emulator's global proxy at `10.0.2.2:8080`. A trap clears the proxy and stops
   `mitmdump` on any exit.
8. **explore** — runs the safety crawler (`crawl.py`) for about 5 minutes or
   until no new screens appear.
9. **monitor** — re-opens the same location/room/machine screens every 5 minutes
   for 30 minutes by default (configurable with `--monitor-minutes N`, skipped
   with `--no-monitor`), so changing status/timestamp fields can be detected.
   A progress line is printed for each pass.
10. **static fallback** (automatic) — if the pinning check sees TLS handshake
    failures for a vendor host with no decrypted responses, the run is marked
    "pinning likely" and static analysis runs instead: `jadx -d` on the APK(s)
    into `tools/discovery/decompiled/` (gitignored), then `grep_endpoints.sh`
    writes `captures/STATIC_ENDPOINTS.md`.
11. **summarize** — builds `captures/SUMMARY.md`. The header records run mode
    (live or static), screens visited, monitor pass count, and pinning verdict.
    The most important section, **"Fields that changed between monitor passes"**,
    lists every field whose value differed across passes on the same endpoint
    with value *types* (never raw values), how often it changed, and flags
    likely status/time fields. The secret self-scan still blocks the file on any
    match.
12. **review & share** — **HUMAN CHECKPOINT 2.** Opens `SUMMARY.md` (and
    `STATIC_ENDPOINTS.md` if present) in `$EDITOR` (fallback `less`), then asks:
    `Type share to push this summary to GitHub so Claude can read it, or anything
    else to stop.` On `share` it re-runs the secret scan, copies only the summary
    file(s) to `docs/discovery/<YYYY-MM-DD>/`, commits them on a new branch
    `discovery/summary-<YYYY-MM-DD-HHMM>`, pushes that branch, and prints its
    name.
13. **teardown** — clears the proxy, stops `mitmdump`, asks whether to shut the
    emulator down (default: leave it running), and prints the final report
    (stage outcomes, local file locations, the pushed branch, and the line to
    tell Claude: `Summary pushed to \`<branch>\`.`).

Resume or restart:

```bash
npm run discover -- --resume               # continue from the last finished stage
npm run discover -- --from summarize       # restart from a given stage
npm run discover -- --help                 # all flags and stage names
npm run discover -- --from summarize \
  --fixture-capture tools/discovery/fixtures/fake_capture_multipass.jsonl \
  --fixture-meta tools/discovery/fixtures/fake_capture_multipass.meta.json
```

Other flags: `--dry-run` (print the plan; make no changes), `--monitor-minutes N`,
`--no-monitor`, `--skip-crawl`, `--no-push`, `--cleanup` (clear a stale
emulator proxy and stop a stale `mitmdump` using `.state/mitmdump.pid`, then
exit), `--port N`, `--avd-name NAME`, `--stage-help`.

On startup (non-dry-run), `discover.sh` also self-heals stale state left by a
crashed run before its lock is released: it stops a stale `mitmdump` recorded
in `.state/mitmdump.pid` and clears a non-default `http_proxy` on the
`spin-discovery` emulator (never another emulator or a physical phone). Signals
`EXIT`, `INT`, `TERM` and `HUP` all clear the proxy and stop `mitmdump`; every
`adb` device operation is pinned to the resolved `spin-discovery` serial (or an
explicit `ANDROID_SERIAL`).

## Safety rules (also enforced in code)

- **Read-only research on your own account.** Never trigger payments, add funds,
  start machines, change account settings, or log out.
- **No certificate-pinning bypass of any kind.** No Frida, no objection, no APK
  patching or repackaging. If pinning blocks live capture, the tool falls back to
  static analysis and says so clearly in `SUMMARY.md`.
- **One capture or monitor session at a time.** A lock in `.state/` rejects a
  second concurrent run. Monitor polling is never more often than every 5
  minutes (clamped to ≥ 300 s in `crawl.py`).
- **Captures stay local.** `tools/discovery/captures/` (and `.state/`, `apk/`,
  `decompiled/`) are gitignored. Only a reviewed, secret-scanned `SUMMARY.md`,
  and `STATIC_ENDPOINTS.md` if produced, may ever be committed — and only after
  you type `share`.
- **Never commit raw captures, APKs, screenshots, or decompiled source.**
- **Credentials:** the two human checkpoints are the only places you touch the
  vendor app or approve sharing. Scripts never type, read, store, or log
  credentials.

## What it produces

`captures/SUMMARY.md` — a small, reviewable summary:

- run mode, pinning verdict, monitor pass count, screens visited (from run
  metadata)
- **Fields that changed between monitor passes** (value types, change counts,
  status/time flags — never raw values)
- unique endpoints with `{id}` path templates and request/status counts
- query keys, inferred JSON shapes, highlighted
  status/id/timestamp/cycle/price-like fields
- one ~1 KB redacted response example per endpoint
- a built-in secret self-scan: any secret-shaped match means the file is **not
  written**, with masked matches printed and a non-zero exit

Raw JSONL captures (`captures/capture.jsonl`), crawl logs, screen maps,
screenshots, TLS failure logs, APKs, and decompiled source stay local and
gitignored.

## Files

| File | What it does |
| --- | --- |
| `discover.sh` | Guided orchestration behind `npm run discover` (stages, resume, lock, banners, final report). |
| `state.py` | State/metadata helper for `.state/state.json` and `.state/meta.json`. |
| `crawl.py` | Safety crawler: BFS over the app UI, deny-before-allow lists at the top of the file, `--dry-run`, fixture mode, monitor passes (interval ≥ 300 s), writes `crawl_log.jsonl` and `screen_map.md`. |
| `pinning.py` | Detects likely certificate pinning from TLS handshake failures + decrypted response counts. |
| `install_cert.sh` | Refuses any AVD other than `spin-discovery` (or `SPIN_AVD_NAME`); runs `setenforce 0` before installing the mitmproxy CA into `/system/etc/security/cacerts` via a tmpfs overlay (system CA, no partition edits; re-applied per session). |
| `setup_emulator.sh` | Legacy manual helper: `adb root` + `adb remount` + CA install + proxy; `--clear` removes the proxy. |
| `capture.sh` | Legacy manual capture: `mitmdump` + `log_endpoints.py`, Ctrl-C to stop and summarize. |
| `log_endpoints.py` | mitmproxy addon + testable helpers. Writes JSONL records `{timestamp, method, host, path, query, status, contentType, truncated, body}` (bodies capped at 20 KB), skips payment-like routes, redacts secrets, never stores request headers/bodies. Records client-side TLS handshake failures to `*.tls.jsonl` for the pinning check. |
| `summarize.py` | Builds `captures/SUMMARY.md` (metadata header, monitor-pass diff, secret self-scan); `--check-only` re-scans a file. |
| `share_summary.py` | Re-runs the secret scan on the exact bytes copied into `docs/discovery/<date>/`, stages only those paths via git plumbing, commits on `discovery/summary-<date-time>`, pushes only that branch, restores the starting branch's clean tree, and removes the local branch if the push fails. |
| `apk_tools.py` | APK input handling: installed detection, `APK_PATH`, `apk/` directory, `.apk`/splits/`.xapk`/`.apks`, `install -r` / `install-multiple -r`. |
| `pull_apk_from_phone.sh` | Pulls the vendor app APK(s) from your own Android phone (USB debugging), asking you to confirm the package name. |
| `make_qr.py` | Generates a QR PNG for the room's machine code (positional arg, default output `captures/room_qr.png`, prints the absolute path and encoded value). |
| `camera_setup.sh` | Idempotently sets `hw.camera.back = webcam0` in the `spin-discovery` AVD's `config.ini` (refuses any other AVD; never starts an emulator). |
| `grep_endpoints.sh` | Static fallback: decompiles with `jadx` (or scans existing jadx output) and writes URL/path/host candidates to `captures/STATIC_ENDPOINTS.md`. |
| `fixtures/fake_capture.jsonl` | Synthetic single-pass capture for demos/tests. |
| `fixtures/fake_capture_multipass.jsonl` + `.meta.json` | Synthetic multi-pass capture + metadata: one endpoint's status/end-time fields change between passes. |
| `fixtures/ui/*.xml` + `manifest.json` | Saved uiautomator dumps for crawler tests and `--dry-run --fixture-dir`. |
| `tests/` | pytest suite: redaction, truncation, secret scan, endpoint templating, summarize diff, crawler safety/loops/dry-run, pinning, state, share, APK tools, QR round-trip, camera setup. |

## Individual stages and manual tools

Run the full guided flow with `npm run discover`, or use pieces directly:

```bash
# list stages / flags
npm run discover -- --help

# room QR for the emulator camera (see "Capture quickstart" above)
tools/discovery/.venv/bin/python tools/discovery/make_qr.py <the 16-digit number>
bash tools/discovery/camera_setup.sh

# individual stages
tools/discovery/discover.sh --from preflight
tools/discovery/install_cert.sh                 # CA via tmpfs overlay on the running emulator
tools/discovery/capture.sh                      # legacy manual capture (Ctrl-C to stop)
tools/discovery/setup_emulator.sh [--clear]     # legacy manual CA + proxy setup
tools/discovery/pull_apk_from_phone.sh          # pull APKs from your phone into apk/

# crawler without a device, against saved UI dumps
python3 tools/discovery/crawl.py --dry-run --fixture-dir tools/discovery/fixtures/ui --out-dir /tmp/crawl-test

# summarize a capture + metadata
python3 tools/discovery/summarize.py tools/discovery/captures/capture.jsonl \
  --meta tools/discovery/.state/meta.json --screens "Home, Room view, Machine sheet"
python3 tools/discovery/summarize.py tools/discovery/fixtures/fake_capture_multipass.jsonl \
  --meta tools/discovery/fixtures/fake_capture_multipass.meta.json --out /tmp/SUMMARY.md

# pinning check on local files
python3 tools/discovery/pinning.py --capture captures/capture.jsonl --tls captures/capture.tls.jsonl

# share a reviewed summary (does the secret scan again; never stages other files)
python3 tools/discovery/share_summary.py --summary tools/discovery/captures/SUMMARY.md \
  [--static tools/discovery/captures/STATIC_ENDPOINTS.md]
```

Environment overrides: `SPIN_AVD_NAME`, `SPIN_PROXY_PORT`, `SPIN_MONITOR_MINUTES`,
`SPIN_PYTHON`, `SPIN_CAPTURE_DIR`, `SPIN_DISCOVERY_STATE_DIR`, `APK_PATH`,
`SPIN_CA_CERT`, `ANDROID_SDK_ROOT`/`ANDROID_HOME`, `EMULATOR`, `ADB`, `MITMDUMP`,
`JADX`, `OPENSSL`, `ANDROID_SERIAL`, `SPIN_AVD_HOME`, `SPIN_CAMERA_BACK`.

## Manual prerequisites (what preflight installs for you)

1. **Homebrew** — <https://brew.sh>
2. **Android command-line tools** — `brew install --cask android-commandlinetools`
   (puts `sdkmanager`/`avdmanager` in place; `ANDROID_SDK_ROOT` defaults to
   `~/Library/Android/sdk` and is exported by `discover.sh`).
3. **SDK packages** (exact commands printed by preflight when missing):
   ```bash
   sdkmanager "platform-tools" "emulator" \
     "system-images;android-33;google_apis;arm64-v8a"   # or x86_64 on Intel
   ```
   API 33 is pinned deliberately: Android 14+ moves CA certificates into APEX,
   which complicates system-CA handling.
4. **mitmproxy** — `brew install mitmproxy`
5. **jadx** — `brew install jadx` (static fallback)
6. **openssl@3** — `brew install openssl@3` (for `x509 -subject_hash_old`)
7. **Python tooling** — `tools/discovery/.venv` is created by preflight:
   ```bash
   python3 -m venv tools/discovery/.venv
   tools/discovery/.venv/bin/python -m pip install -r tools/discovery/requirements-dev.txt
   ```
   `requirements.txt` pins `mitmproxy>=11,<13`, `uiautomator2==3.14.1`, and
   `qrcode[pil]>=8,<9`; `requirements-dev.txt` adds `pytest` and
   `opencv-python` (used only for the QR round-trip test).
8. **The laundry vendor's Android app** on the emulator — either already
   installed, via `APK_PATH` / `tools/discovery/apk/` (APK, splits, `.xapk`,
   `.apks`), or pulled from your phone with `pull_apk_from_phone.sh`. The APK
   stage tries in that order.

## Troubleshooting

### Emulator won't boot or `adb` doesn't see it

- Make sure the `emulator` binary and a matching system image are installed:
  ```bash
  sdkmanager --list_installed
  ls ~/Library/Android/sdk/emulator/emulator
  adb devices
  ```
- Boot manually with a visible window so you can see errors:
  ```bash
  ~/Library/Android/sdk/emulator/emulator -avd spin-discovery -writable-system -no-snapshot-load
  ```
- `adb root` says `adbd cannot run as root in production builds`: the AVD is a
  Google **Play** image. Delete it and rerun the `avd` stage (it creates the
  Google APIs image).
- Check `tools/discovery/captures/emulator.log` (boot stage log) for crash
  messages. `discover.sh --from boot` retries the boot.

### Certificate didn't apply / no HTTPS decryption

- `install_cert.sh` must be re-run after every emulator reboot (the tmpfs
  overlay is per boot). `discover.sh --from cert` does this.
- Verify on the device:
  ```bash
  adb shell "ls -l /system/etc/security/cacerts/ | tail -n 5"
  adb shell "settings get global http_proxy"
  ```
  The proxy should read `10.0.2.2:8080`, and the overlay should contain
  `<subject_hash_old>.0` next to the original certificates.
- The app may ignore the global proxy (some HTTP stacks do); restart the app
  after the proxy is set. If `captures/mitmproxy.log` has `[capture]` lines for
  other apps but not the vendor app, the proxy is working but the app bypasses
  it or pins its own stack.
- On Android 14+ images, prefer the pinned API 33 AVD; see `avd` stage.

### No traffic appears in `captures/capture.jsonl`

- Confirm the app was in the foreground after sign-in (`login.png` is saved by
  the login stage to verify this) and that you opened your room once.
- Confirm `mitmdump` is running and listening: the capture stage prints its PID
  and port; `captures/mitmproxy.log` shows startup errors.
- Confirm the proxy: `adb shell settings get global http_proxy` →
  `10.0.2.2:8080`.
- Check for the TLS failure file `captures/capture.tls.jsonl` — if present, the
  app is rejecting the mitmproxy CA (likely pinning).

### Pinning likely

Symptoms: `captures/capture.tls.jsonl` (or `mitmproxy.log`) shows
`TLS handshake failed` / `certificate verify failed` for the vendor API host,
and `captures/capture.jsonl` has no decrypted responses for that host. The run
is marked **pinning likely** and `discover.sh` automatically:

1. decompiles the APK(s) with `jadx -d` into `tools/discovery/decompiled/`
   (gitignored),
2. runs `grep_endpoints.sh` to write `captures/STATIC_ENDPOINTS.md`,
3. summarizes in **static** mode (`SUMMARY.md` header says `static` and the
   verdict is `pinning likely`).

No certificate-pinning bypass is attempted (no Frida, objection, or APK
patching/repackaging). If jadx or the APK is missing, install jadx
(`brew install jadx`) or provide the APK (`pull_apk_from_phone.sh`), then rerun
`npm run discover -- --from summarize`.

### Static analysis missing a URL

`STATIC_ENDPOINTS.md` is heuristic: obfuscation, concatenated URLs, and URLs
built at runtime may be missed. Treat it as leads for `mapHerculesResponse`, not
as a contract. Scan an already-decompiled directory directly:

```bash
tools/discovery/grep_endpoints.sh /path/to/jadx-out
```

## Redaction and safety details

- **Never stored:** request headers, request bodies, response headers, cookies,
  and payment-like traffic.
- **Redacted in bodies/queries/paths:** Authorization/Bearer values, cookies,
  tokens, API keys, passwords, sessions, JWTs (`eyJ...`), emails, phone numbers,
  card-like numbers (Luhn-valid or grouped 13–19 digits). JSON keys whose names
  look sensitive are replaced with `[REDACTED]` recursively.
- **Bodies:** capped at 20 KB (UTF-8 bytes) with a `...[truncated]` marker;
  binary bodies are omitted with a byte count.
- **Self-scan:** `summarize.py` scans the finished summary for JWTs, emails,
  phone numbers, card-like numbers, bearer tokens, API-key shapes, secret-ish
  assignments, and auth/cookie headers. Any match means `SUMMARY.md` is not
  written and the command exits non-zero; `share_summary.py` re-runs it before
  committing anything.

Run the tests:

```bash
tools/discovery/.venv/bin/python -m pytest tools/discovery/tests -q
npm run test:discovery
```

The tests do not require mitmproxy or an emulator. `fixtures/fake_capture*.jsonl`
are synthetic; their hosts (`api.laundryvendor.example`) and data are fake.
