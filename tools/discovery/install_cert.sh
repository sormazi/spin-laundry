#!/usr/bin/env bash
# Responsibility: install the mitmproxy CA certificate into the running
# discovery emulator's system trust store using a tmpfs overlay on
# /system/etc/security/cacerts (works on Google APIs images without rebooting or
# modifying the system partition). Idempotent: re-applies on every run, preserves
# existing certificates, ownership, permissions and SELinux labels.

set -euo pipefail

ADB="${ADB:-adb}"
SERIAL="${ANDROID_SERIAL:-}"
AVD_NAME="${SPIN_AVD_NAME:-spin-discovery}"
CA_CERT="${SPIN_CA_CERT:-}"
CACERTS="/system/etc/security/cacerts"
OVERLAY_TAG="spin-cacerts"

usage() {
  cat <<'EOF'
Usage: tools/discovery/install_cert.sh

Installs the mitmproxy CA as a system CA in the running emulator via a tmpfs
overlay:
  1. resolve the spin-discovery emulator (or ANDROID_SERIAL) and refuse others
  2. adb root + wait-for-device
  3. setenforce 0 on that device (API 33 enforces SELinux on the tmpfs mount;
     resets on reboot, so it is re-applied every run)
  4. compute <subject_hash_old>.0 for the mitmproxy CA
  5. mount a tmpfs overlay over /system/etc/security/cacerts
  6. copy existing certs into the overlay (preserving perms/labels) + the new CA
  7. verify the hash file is in the overlay and readable

The overlay does NOT survive an emulator reboot, so this script is re-run for
every discovery session. It never modifies the system partition.

Environment overrides: ANDROID_SERIAL, SPIN_AVD_NAME, ADB, SPIN_CA_CERT.
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

if ! command -v "$ADB" >/dev/null 2>&1; then
  echo "adb not found. Install platform-tools or pass ADB=/path/to/adb." >&2
  exit 1
fi

# Resolve the AVD name of a serial via emulator console/properties. Every adb
# operation in this script is pinned to this one device.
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
  echo "Other emulators are left untouched. Run the boot stage, or set ANDROID_SERIAL for '${AVD_NAME}'." >&2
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
  echo "Emulator ${SERIAL} is not ready (adb state: ${STATE:-unknown})." >&2
  exit 1
fi
echo "Using emulator: ${SERIAL}"

# 1. Root (Google APIs image allows adb root; Google Play images do not).
ROOT_OUT="$(adb_cmd root 2>&1 || true)"
case "$ROOT_OUT" in
  *"cannot run as root"*)
    echo "adb root failed: ${ROOT_OUT}" >&2
    echo "This AVD uses a Google Play image. Recreate it with a 'Google APIs' image" >&2
    echo "(discover.sh uses system-images;android-33;google_apis;<abi>)." >&2
    exit 1
    ;;
esac
adb_cmd wait-for-device
echo "adb root: ${ROOT_OUT:-ok}"

# 1b. API 33 Google APIs images enforce SELinux, which blocks mounting a tmpfs
# over /system/etc/security/cacerts even as root. Switch to permissive for the
# mount; this resets on reboot and is re-applied on every discovery run.
SELINUX_BEFORE="$(adb_cmd shell getenforce 2>/dev/null | tr -d '\r' || true)"
SETENFORCE_OUT="$(adb_cmd shell setenforce 0 2>&1 || true)"
SELINUX_AFTER="$(adb_cmd shell getenforce 2>/dev/null | tr -d '\r' || true)"
echo "SELinux: ${SELINUX_BEFORE:-unknown} -> ${SELINUX_AFTER:-unknown} (setenforce 0: ${SETENFORCE_OUT:-ok}; re-applied every run)"
if [ "$SELINUX_AFTER" = "Enforcing" ]; then
  echo "WARNING: SELinux is still Enforcing; the tmpfs mount may be denied." >&2
fi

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
    while [ "$i" -lt 40 ]; do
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
  echo "Install mitmproxy (brew install mitmproxy) and run mitmdump once, or set SPIN_CA_CERT." >&2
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
  echo "Install OpenSSL 3 with 'brew install openssl@3' (or set OPENSSL=/path/to/openssl)." >&2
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
echo "CA file name: ${CERT_NAME}"

# 4. Build a tmpfs overlay over /system/etc/security/cacerts.
#    - mount a tmpfs (SELinux context tmpfs) over the original directory
#    - copy the original certs into it with their metadata (-rpa preserves owner,
#      mode and timestamps; restorecon fixes SELinux labels to system_file)
#    - push the mitmproxy CA, chmod 644, chown root:root, restorecon
echo "Mounting tmpfs overlay on ${CACERTS}..."
adb_cmd shell "umount ${CACERTS} 2>/dev/null || true"
# Snapshot the original certs (the system partition is read-only and intact).
adb_cmd shell "rm -rf /data/local/tmp/${OVERLAY_TAG} && mkdir -p /data/local/tmp/${OVERLAY_TAG} && cp -rpa ${CACERTS}/* /data/local/tmp/${OVERLAY_TAG}/ 2>/dev/null || true"
adb_cmd shell "mount -t tmpfs -o mode=755,context=u:object_r:system_file:s0 tmpfs ${CACERTS}"
adb_cmd shell "cp -rpa /data/local/tmp/${OVERLAY_TAG}/* ${CACERTS}/ 2>/dev/null || true"
adb_cmd shell "rm -rf /data/local/tmp/${OVERLAY_TAG} 2>/dev/null || true"
adb_cmd push "$CA_CERT" "${CACERTS}/${CERT_NAME}" >/dev/null
adb_cmd shell "chmod 644 ${CACERTS}/${CERT_NAME}"
adb_cmd shell "chown root:root ${CACERTS}/${CERT_NAME} 2>/dev/null || true"
adb_cmd shell "restorecon -R ${CACERTS} 2>/dev/null || true"

# 5. Verify the hash file is present in the overlay.
if ! adb_cmd shell "test -f ${CACERTS}/${CERT_NAME}" >/dev/null 2>&1; then
  echo "CA install failed: ${CACERTS}/${CERT_NAME} is not present in the overlay." >&2
  exit 1
fi
PERMS="$(adb_cmd shell "stat -c '%a %U:%G' ${CACERTS}/${CERT_NAME} 2>/dev/null | tr -d '\r'" || true)"
LABEL="$(adb_cmd shell "ls -Z ${CACERTS}/${CERT_NAME} 2>/dev/null | awk '{print \$1}' | tr -d '\r'" || true)"
echo "CA installed in overlay: ${CACERTS}/${CERT_NAME} (mode/owner: ${PERMS:-unknown}, label: ${LABEL:-unknown})"
COUNT="$(adb_cmd shell "ls ${CACERTS} | wc -l | tr -d ' \r'" || echo '?')"
echo "Certificates in overlay: ${COUNT}"
