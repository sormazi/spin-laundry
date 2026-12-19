# Spin discovery toolkit

Purpose: help **you** learn the real laundry-vendor API shape and fields from an
Android emulator, so `mapHerculesResponse` (or any future `StatusSource`) can be
written with real data instead of guesses. Spin itself never talks to the vendor
app or captures your traffic — this toolkit runs only on your Mac and emulator,
and its captures stay local (`tools/discovery/captures/` is gitignored).

> Only inspect traffic from your own device and accounts, and only use APIs you
> are authorized to access. **Never open payments, add-funds, checkout, or store
> screens during capture**, and never enter credentials. The logger skips
> payment-like requests and redacts secrets, but you are still responsible for
> reviewing anything you share.

## What it produces

`captures/SUMMARY.md` — a small, reviewable summary you can paste to Claude:

- capture time range and the interactive screens you visited
- unique endpoints with `{id}` path templates and request/status counts
- query keys, inferred JSON shapes, and highlighted
  status/id/timestamp/cycle/price-like fields
- one ~1 KB redacted response example per endpoint
- a built-in secret self-scan: if it finds anything secret-shaped in the
  generated summary, it **refuses to write the file**, prints masked matches,
  and exits non-zero

Raw JSONL captures (`captures/capture-*.jsonl`) are still sensitive even after
redaction — keep them local and do not commit them.

## Files

| File | What it does |
| --- | --- |
| `setup_emulator.sh` | Finds the running emulator via adb, runs `adb root` + `adb remount`, installs the mitmproxy CA as a system CA, sets the global HTTP proxy to `10.0.2.2:8080`. Idempotent; `--clear` removes the proxy. |
| `capture.sh` | Runs `mitmdump` with `log_endpoints.py` on port 8080. Press Ctrl-C to stop, note which screens you visited, and automatically run `summarize.py`. |
| `log_endpoints.py` | mitmproxy addon + testable helpers. Writes JSONL records `{timestamp, method, host, path, query, status, contentType, truncated, body}` with bodies capped at 20 KB. Redacts Authorization/cookies/tokens/API keys/JWTs/emails/phones/card-like numbers and skips payment-like routes. Never stores request headers or request bodies. |
| `summarize.py` | Builds `captures/SUMMARY.md`, runs the secret self-scan, and prints the share instruction only on success. |
| `grep_endpoints.sh` | Fallback static scan: decompiles an APK with `jadx` (or scans an existing jadx output directory) and writes URL/path/host candidates to `captures/STATIC_ENDPOINTS.md`. |
| `fixtures/fake_capture.jsonl` | Synthetic, already-redacted capture for demos and tests (vendor names are fake). |
| `tests/` | pytest suite for redaction, truncation, record shape, endpoint templating, summary generation, and secret-scan write refusal. |

## 1. Prerequisites (macOS)

1. **Android Studio** with an emulator image that uses **Google APIs** (not
   Google Play). Google Play images block `adb root` / `adb remount`, which you
   need to install a system-level CA certificate.
   - Install Android Studio: `brew install --cask android-studio`
   - Open Android Studio → **More Actions / Tools → Device Manager → Create
     Virtual Device**.
   - Pick a recent Pixel profile and a system image marked **Google APIs**
     (e.g. API 34/35 "Google APIs"). **Do not pick "Google Play"**.
   - Before first launch, enable a writable system partition. Either start the
     emulator from a terminal with:
     ```bash
     emulator -avd <your_avd_name> -writable-system
     ```
     (the `emulator` binary lives in `$ANDROID_HOME/emulator/emulator`), or use
     Android Studio's Device Manager after following the remount troubleshooting
     below.
   - Confirm adb sees it: `adb devices` should show `emulator-5554 device`
     (install platform-tools with `brew install --cask android-platform-tools`
     if `adb` is missing).
2. **mitmproxy** (provides `mitmdump`):
   ```bash
   brew install mitmproxy
   ```
3. **Python tooling** for summarize/tests (macOS system Python 3.9 works; a
   workspace-local venv is recommended and already gitignored):
   ```bash
   cd tools/discovery
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt -r requirements-dev.txt
   ```
   If you use the venv, run `setup_emulator.sh` and `capture.sh` with it
   activated so `mitmdump` is on `PATH`. (If you `brew install mitmproxy` and
   install only pytest in the venv, both work too.)
4. **The laundry vendor's Android app** installed on the emulator. If you have
   an APK file:
   ```bash
   adb install /path/to/laundry-app.apk
   ```
   If an app bundle/split APK is provided, install all splits with
   `adb install-multiple *.apk`. Log in and open the machine-list screen once
   before capturing so setup/onboarding traffic is not mixed into the capture.
5. **openssl with `-subject_hash_old`** (Homebrew OpenSSL 3 is found
   automatically if the system `/usr/bin/openssl` lacks it):
   ```bash
   brew install openssl@3
   ```

## 2. Install the CA certificate and set the proxy

With the emulator booted and visible in `adb devices`:

```bash
tools/discovery/setup_emulator.sh
```

What it does (safe to re-run at any time):

- picks the running `emulator-*` device (or honors `ANDROID_SERIAL`)
- runs `adb root`, then `adb remount`
- computes the Android system-CA filename from the mitmproxy CA
  (`openssl x509 -subject_hash_old`) and pushes
  `~/.mitmproxy/mitmproxy-ca-cert.pem` to
  `/system/etc/security/cacerts/<hash>.0` (mode 644)
- sets the emulator's global HTTP proxy to `10.0.2.2:8080` (the emulator's
  alias for your Mac's loopback)
- if the mitmproxy CA does not exist yet, starts `mitmdump` briefly once to
  generate it

**First time installing the CA:** reboot the emulator so Android picks up the
new system certificate, then rerun `setup_emulator.sh` to confirm:

```bash
adb reboot
# wait for boot, then:
tools/discovery/setup_emulator.sh
```

Optional environment overrides: `SPIN_PROXY_PORT` (default 8080),
`SPIN_CA_CERT`, `ADB`, `ANDROID_SERIAL`.

## 3. Capture a session (no payments)

1. Start the capture on your Mac:
   ```bash
   tools/discovery/capture.sh
   ```
   It listens on port 8080 and writes `captures/capture-<timestamp>.jsonl`.
2. On the emulator, open the laundry app and browse only availability-related
   screens: building/room list, room machine list, machine detail, hours/info.
   Wait a few seconds on each so the app makes its status requests.
   **Do not** open payments, add funds, checkout, or store screens. The logger
   skips payment-like routes (Stripe/Braintree/PayPal/etc., wallet/checkout/
   payment paths) and never logs request bodies or headers, but staying out of
   those screens is the real safeguard.
3. Press **Ctrl-C** in the terminal running `capture.sh`. It stops `mitmdump`,
   asks which screens you visited (e.g. `Home, Room list, Machine sheet`), and
   runs `summarize.py`.
4. Open `tools/discovery/captures/SUMMARY.md` and review it yourself. If the
   secret self-scan found something, `SUMMARY.md` is **not** written; the
   script prints masked matches and exits non-zero. Delete that capture and do
   not share it.
5. Only after reviewing, paste `SUMMARY.md` to Claude.

Useful overrides: `SPIN_CAPTURE_DIR`, `CAPTURE_FILE`, `SPIN_SCREENS`,
`SPIN_PROXY_PORT`.

To run the summarizer manually on a capture:

```bash
python3 tools/discovery/summarize.py tools/discovery/captures/capture-*.jsonl \
  --screens "Home, Room view, Machine sheet"
# or try it on the synthetic fixture (writes captures/SUMMARY.md):
python3 tools/discovery/summarize.py tools/discovery/fixtures/fake_capture.jsonl \
  --screens "Home, Room view, Machine sheet"
```

When done, remove the emulator proxy:

```bash
tools/discovery/setup_emulator.sh --clear
```

## 4. Troubleshooting

### The app loads but shows no/empty data; mitmproxy log shows TLS errors

Symptoms in `captures/mitmproxy.log`: `Client TLS handshake failed`,
`certificate verify failed`, or the app shows an offline error while other apps
work. Causes, in order of likelihood:

1. **App ignores the system proxy** — some apps use their own HTTP stack or
   ignore Android's global proxy. Try restarting the app after
   `setup_emulator.sh`; some apps also read `http_proxy` only on cold start.
2. **CA not trusted as a system CA** — verify the file is present:
   ```bash
   adb shell "ls -l /system/etc/security/cacerts/ | grep -i mitm"
   ```
   and that you rebooted after installing it. On Android 14+ emulators, if
   `/system` is read-only, start the AVD with `-writable-system` (see below).
3. **Certificate pinning** — the app embeds/checks a specific certificate or
   public key, so it rejects the mitmproxy CA no matter what. You'll often see
   handshake failures only for the API host, or an in-app "secure connection"
   error. This is the case to fall back to `grep_endpoints.sh` (below), or to
   capture a different screen/vendor app that does not pin.

Other setup issues:

- `adb remount` fails / `/system` is read-only:
  ```bash
  adb shell avbctl disable-verification   # emulator only; may require adb root
  adb reboot
  # after boot:
  adb root && adb remount
  ```
  Or restart the AVD with `emulator -avd <name> -writable-system`. On some
  images `adb remount` uses overlayfs and succeeds; `setup_emulator.sh` checks
  that the cert file actually exists afterward.
- `adb root` says `adbd cannot run as root in production builds`: the AVD uses
  a **Google Play** image. Delete it and create a new AVD with a **Google
  APIs** system image.
- `setup_emulator.sh` cannot find `subject_hash_old`: install
  `brew install openssl@3`, or pass `OPENSSL=/path/to/openssl`.
- Proxy setting looks right but nothing reaches mitmproxy: confirm
  `adb shell settings get global http_proxy` returns `10.0.2.2:8080`, that
  `capture.sh` is running, and that the app was fully restarted. Check
  `captures/mitmproxy.log` for `[capture]` lines (each logged response prints
  one).
- Only HTTP (not HTTPS) traffic appears: the CA is not trusted for HTTPS.
  Revisit the CA install + reboot steps above.

### Fallback: static analysis with jadx

When pinning blocks capture, inspect the APK statically instead:

```bash
brew install jadx
tools/discovery/grep_endpoints.sh /path/to/laundry-app.apk
# or scan an already-decompiled directory:
tools/discovery/grep_endpoints.sh /path/to/jadx-out
```

Output goes to `tools/discovery/captures/STATIC_ENDPOINTS.md` with hosts, full
URLs (query values redacted), and path-like string literals, plus the files
they came from. It is a heuristic: obfuscation, concatenated URLs, and URLs
built at runtime may be missed, and decompiling a large app can take a minute.
Treat the result as leads for `mapHerculesResponse`, not as a contract.

## 5. Redaction and safety details

- **Never stored:** request headers, request bodies, response headers, cookies,
  and payment-like traffic.
- **Redacted in bodies/queries/paths:** Authorization/Bearer values, cookies,
  tokens, API keys, passwords, sessions, JWTs (`eyJ...`), emails, phone
  numbers, card-like numbers (Luhn-valid or grouped 13–19 digits). JSON keys
  whose names look sensitive are replaced with `[REDACTED]` recursively.
- **Bodies:** capped at 20 KB (UTF-8 bytes) with a `...[truncated]` marker;
  binary bodies are omitted with a byte count.
- **Self-scan:** `summarize.py` scans the finished summary for JWTs, emails,
  phone numbers, card-like numbers, bearer tokens, API-key shapes, secret-ish
  assignments, and auth/cookie headers. Any match means `SUMMARY.md` is not
  written and the command exits non-zero.

Run the tests (from `tools/discovery` with the venv active, or from the repo
root with `npm run test:discovery` if pytest is on `python3`):

```bash
python3 -m pytest tools/discovery/tests -q
```

The tests do not require mitmproxy or an emulator. `fixtures/fake_capture.jsonl`
is synthetic; its hosts (`api.laundryvendor.example`) and data are fake.
