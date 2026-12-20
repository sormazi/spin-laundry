#!/usr/bin/env bash
# Responsibility: idempotently prepare a running Android emulator for capture —
# install the mitmproxy CA certificate as a system CA (adb root + remount) and
# point the emulator's global HTTP proxy at 10.0.2.2:<port>.

set -euo pipefail

PROXY_HOST="${SPIN_PROXY_HOST:-10.0.2.2}"
PROXY_PORT="${SPIN_PROXY_PORT:-8080}"
ADB="${ADB:-adb}"
AVD_NAME="${SPIN_AVD_NAME:-spin-discovery}"
CA_CERT="${SPIN_CA_CERT:-}"
CLEAR=0

usage() {
  cat <<EOF
Usage: tools/discovery/setup_emulator.sh [--clear]

Idempotently configures a running Android emulator (Google APIs image, not
Google Play) for HTTPS capture:
  1. finds the emulator via adb
  2. adb root + adb remount
  3. installs the mitmproxy CA as /system/etc/security/cacerts/<hash>.0
  4. sets the global HTTP proxy to ${PROXY_HOST}:${PROXY_PORT}

Options:
  --clear   remove the global proxy setting and exit
  -h, --help

Environment overrides: SPIN_PROXY_HOST, SPIN_PROXY_PORT, SPIN_CA_CERT,
ADB, ANDROID_SERIAL, SPIN_AVD_NAME.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --clear) CLEAR=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if ! command -v "$ADB" >/dev/null 2>&1; then
  echo "adb not found. Install Android Studio platform-tools or 'brew install android-platform-tools'." >&2
  exit 1
fi

avd_name_for_serial() {
  local candidate="$1"
  local name=""
  name="$("$ADB" -s "$candidate" emu avd name 2>/dev/null | tr -d '\r' | awk 'NF && $0 != "OK" { print; exit }' || true)"
  if [ "$name" != "$AVD_NAME" ]; then
    name="$("$ADB" -s "$candidate" shell getprop ro.kernel.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  if [ "$name" != "$AVD_NAME" ]; then
    name="$("$ADB" -s "$candidate" shell getprop ro.boot.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  echo "$name"
}

SERIAL="${ANDROID_SERIAL:-}"
if [ -z "$SERIAL" ]; then
  CANDIDATES="$("$ADB" devices | awk 'NR > 1 && $2 == "device" && $1 ~ /^emulator-/ { print $1 }')"
  while IFS= read -r CANDIDATE; do
    [ -n "$CANDIDATE" ] || continue
    if [ "$(avd_name_for_serial "$CANDIDATE")" = "$AVD_NAME" ]; then
      SERIAL="$CANDIDATE"
      break
    fi
  done <<< "$CANDIDATES"
fi
if [ -z "$SERIAL" ]; then
  echo "No running '${AVD_NAME}' emulator found in 'adb devices'." >&2
  echo "Start the AVD with: emulator -avd ${AVD_NAME} -writable-system" >&2
  exit 1
fi

adb_cmd() {
  "$ADB" -s "$SERIAL" "$@"
}

DETECTED_AVD="$(avd_name_for_serial "$SERIAL")"
if [ "$DETECTED_AVD" != "$AVD_NAME" ]; then
  echo "Refusing to modify ${SERIAL}: AVD is '${DETECTED_AVD:-unknown}', expected '${AVD_NAME}'." >&2
  echo "This script only touches the discovery emulator (override name with SPIN_AVD_NAME)." >&2
  exit 1
fi

STATE="$(adb_cmd get-state 2>/dev/null || true)"
if [ "$STATE" != "device" ]; then
  echo "Emulator ${SERIAL} is not ready (adb state: ${STATE:-unknown}). Wait for it to boot and retry." >&2
  exit 1
fi
echo "Using emulator: ${SERIAL}"

if [ "$CLEAR" -eq 1 ]; then
  adb_cmd shell settings put global http_proxy :0
  echo "Cleared global HTTP proxy on ${SERIAL}."
  exit 0
fi

# 1. Root + writable /system (needs a Google APIs / non-Play image).
ROOT_OUT="$(adb_cmd root 2>&1 || true)"
case "$ROOT_OUT" in
  *"cannot run as root"*)
    echo "adb root failed: ${ROOT_OUT}" >&2
    echo "This AVD uses a Google Play image. Recreate it with a 'Google APIs' system image." >&2
    exit 1
    ;;
esac
adb_cmd wait-for-device
echo "adb root: ${ROOT_OUT:-ok}"

if ! REMOUNT_OUT="$(adb_cmd remount 2>&1)"; then
  echo "adb remount failed: ${REMOUNT_OUT}" >&2
  echo "Start the emulator with '-writable-system' (or run 'adb shell avbctl disable-verification' once," >&2
  echo "reboot, then rerun this script). See tools/discovery/README.md." >&2
  exit 1
fi
echo "adb remount: ${REMOUNT_OUT:-ok}"

# 2. Locate (or briefly generate) the mitmproxy CA certificate.
if [ -z "$CA_CERT" ]; then
  for candidate in "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" "$HOME/.mitmproxy/mitmproxy-ca-cert.cer"; do
    if [ -f "$candidate" ]; then
      CA_CERT="$candidate"
      break
    fi
  done
fi

if [ -z "$CA_CERT" ] || [ ! -f "$CA_CERT" ]; then
  if command -v mitmdump >/dev/null 2>&1; then
    echo "No mitmproxy CA found yet; starting mitmdump briefly to generate it..."
    mitmdump --listen-port 0 -q >/dev/null 2>&1 &
    GEN_PID=$!
    i=0
    while [ "$i" -lt 20 ]; do
      if [ -f "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" ] || [ -f "$HOME/.mitmproxy/mitmproxy-ca-cert.cer" ]; then
        break
      fi
      sleep 0.25
      i=$((i + 1))
    done
    kill -INT "$GEN_PID" 2>/dev/null || true
    wait "$GEN_PID" 2>/dev/null || true
  fi
fi

if [ -z "$CA_CERT" ]; then
  for candidate in "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" "$HOME/.mitmproxy/mitmproxy-ca-cert.cer"; do
    if [ -f "$candidate" ]; then
      CA_CERT="$candidate"
      break
    fi
  done
fi

if [ -z "$CA_CERT" ] || [ ! -f "$CA_CERT" ]; then
  echo "Could not find the mitmproxy CA certificate." >&2
  echo "Run 'mitmdump' once (or run capture.sh briefly), then rerun this script." >&2
  echo "Expected ~/.mitmproxy/mitmproxy-ca-cert.pem (or set SPIN_CA_CERT)." >&2
  exit 1
fi
echo "Using CA certificate: ${CA_CERT}"

# 3. Android names system CAs by the OpenSSL "subject_hash_old" of the cert.
OPENSSL_BIN="${OPENSSL:-}"
if [ -z "$OPENSSL_BIN" ]; then
  for candidate in openssl /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl; do
    if command -v "$candidate" >/dev/null 2>&1; then
      HELP_OUT="$("$candidate" x509 -help 2>&1 || true)"
      case "$HELP_OUT" in
        *subject_hash_old*)
          OPENSSL_BIN="$candidate"
          break
          ;;
      esac
    fi
  done
fi
if [ -z "$OPENSSL_BIN" ]; then
  echo "Could not find an openssl with 'x509 -subject_hash_old'." >&2
  echo "Install OpenSSL 3 with 'brew install openssl@3' and retry (or set OPENSSL=/path/to/openssl)." >&2
  exit 1
fi

HASH="$("$OPENSSL_BIN" x509 -inform PEM -subject_hash_old -in "$CA_CERT" 2>/dev/null | head -n 1 || true)"
if [ -z "$HASH" ]; then
  HASH="$("$OPENSSL_BIN" x509 -inform DER -subject_hash_old -in "$CA_CERT" 2>/dev/null | head -n 1 || true)"
fi
if [ -z "$HASH" ]; then
  echo "Failed to compute the certificate subject hash from ${CA_CERT}." >&2
  exit 1
fi
CERT_NAME="${HASH}.0"
echo "Installing CA as /system/etc/security/cacerts/${CERT_NAME}"

adb_cmd shell "mkdir -p /system/etc/security/cacerts" >/dev/null 2>&1 || true
adb_cmd push "$CA_CERT" "/system/etc/security/cacerts/${CERT_NAME}" >/dev/null
adb_cmd shell "chmod 644 /system/etc/security/cacerts/${CERT_NAME}"
if ! adb_cmd shell "test -f /system/etc/security/cacerts/${CERT_NAME}" >/dev/null 2>&1; then
  echo "CA push appears to have failed (file not present on device after remount)." >&2
  echo "Make sure the AVD was started with '-writable-system' and retry." >&2
  exit 1
fi
echo "CA installed: /system/etc/security/cacerts/${CERT_NAME}"

# 4. Route emulator traffic through mitmproxy (host loopback is 10.0.2.2).
adb_cmd shell settings put global http_proxy "${PROXY_HOST}:${PROXY_PORT}"
adb_cmd shell settings put global global_http_proxy_host "${PROXY_HOST}" >/dev/null 2>&1 || true
adb_cmd shell settings put global global_http_proxy_port "${PROXY_PORT}" >/dev/null 2>&1 || true
CURRENT="$(adb_cmd shell settings get global http_proxy | tr -d '\r')"
echo "Emulator global http_proxy: ${CURRENT}"

cat <<EOF

Done. Next steps:
  1. If this was the first CA install, reboot the emulator (adb -s ${SERIAL} reboot) so
     Android trusts the new system CA, then rerun this script if the proxy was lost.
  2. Start the capture on your Mac:
       tools/discovery/capture.sh
  3. Open the laundry app on the emulator and browse a few screens (NO payments).
  4. Press Ctrl-C in capture.sh and review tools/discovery/captures/SUMMARY.md.
  5. To remove the proxy later: tools/discovery/setup_emulator.sh --clear
EOF
