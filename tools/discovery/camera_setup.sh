#!/usr/bin/env bash
# Responsibility: point the back camera of the `spin-discovery` AVD at the Mac's
# host webcam so the vendor app's QR scanner can "see" a QR code displayed on
# your phone. Idempotent; never touches any other AVD; never starts an emulator.

set -euo pipefail

AVD_NAME="${SPIN_AVD_NAME:-spin-discovery}"
CAMERA_MODE="${SPIN_CAMERA_BACK:-webcam0}"
CAMERA_GREP="${CAMERA_GREP:-}"   # testing override: usually `~/Library/Android/sdk/emulator/emulator -webcam-list`
DRY_RUN=0

usage() {
  cat <<EOF
Usage: tools/discovery/camera_setup.sh [--dry-run]

Points the back camera of the '${AVD_NAME}' AVD at the host webcam by setting
hw.camera.back = ${CAMERA_MODE} in its config.ini. Safe to re-run: if it is
already set, nothing changes. Refuses any AVD other than '${AVD_NAME}'.

This changes only '${AVD_NAME}' (~/.android/avd/${AVD_NAME}.avd/config.ini), not
other AVDs. The emulator must be restarted (or cold-booted) to use the change;
this script never starts an emulator itself.

Options:
  --dry-run   show what would change, write nothing
  -h, --help

Environment overrides:
  SPIN_AVD_NAME      AVD name (default spin-discovery)
  SPIN_AVD_HOME      AVD directory (default ~/.android/avd)
  SPIN_CAMERA_BACK   back camera mode (default webcam0)
  EMULATOR           emulator binary used only to list webcams (optional)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# Only the discovery AVD may be modified. Refuse anything else, including an
# explicit SPIN_AVD_NAME pointing at a different device.
if [ "$AVD_NAME" != "spin-discovery" ]; then
  echo "Refusing to modify AVD '${AVD_NAME}': this script only configures 'spin-discovery'." >&2
  exit 1
fi

AVD_DIR="${SPIN_AVD_HOME:-$HOME/.android/avd}/${AVD_NAME}.avd"
CONFIG="${AVD_DIR}/config.ini"

if [ ! -f "$CONFIG" ]; then
  echo "AVD '${AVD_NAME}' config not found: ${CONFIG}" >&2
  echo "Run 'npm run discover' (the avd stage creates it) or create it with avdmanager first." >&2
  exit 1
fi

avd_name_for_serial() {
  local candidate="$1"
  local name=""
  name="$("$ADB_BIN" -s "$candidate" emu avd name 2>/dev/null | tr -d '\r' | awk 'NF && $0 != "OK" { print; exit }' || true)"
  if [ "$name" != "$AVD_NAME" ]; then
    name="$("$ADB_BIN" -s "$candidate" shell getprop ro.kernel.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  if [ "$name" != "$AVD_NAME" ]; then
    name="$("$ADB_BIN" -s "$candidate" shell getprop ro.boot.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  echo "$name"
}

# Best-effort information only: never required, never fails the script.
ADB_BIN="${ADB:-adb}"
RUNNING_SERIAL=""
if command -v "$ADB_BIN" >/dev/null 2>&1; then
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if [ "$(avd_name_for_serial "$candidate")" = "$AVD_NAME" ]; then
      RUNNING_SERIAL="$candidate"
      break
    fi
  done < <("$ADB_BIN" devices 2>/dev/null | awk 'NR > 1 && $2 == "device" && $1 ~ /^emulator-/ { print $1 }' || true)
fi

# Best-effort webcam check (documentation-friendly, never fails).
if [ -n "$CAMERA_GREP" ]; then
  WEBCAM_OUT="$($CAMERA_GREP 2>/dev/null || true)"
else
  EMULATOR_BIN="${EMULATOR:-}"
  if [ -z "$EMULATOR_BIN" ]; then
    for candidate in "$HOME/Library/Android/sdk/emulator/emulator" "$(command -v emulator 2>/dev/null || true)"; do
      if [ -n "$candidate" ] && [ -x "$candidate" ]; then
        EMULATOR_BIN="$candidate"
        break
      fi
    done
  fi
  if [ -n "$EMULATOR_BIN" ] && [ -x "$EMULATOR_BIN" ]; then
    WEBCAM_OUT="$("$EMULATOR_BIN" -webcam-list 2>/dev/null || true)"
  else
    WEBCAM_OUT=""
  fi
fi

case "$WEBCAM_OUT" in
  *"webcam0"*)
    echo "Host webcam detected (webcam0):"
    printf '%s\n' "$WEBCAM_OUT" | sed -n '1,4p'
    ;;
  "")
    echo "Note: could not list host webcams (emulator binary not found)."
    echo "      Check with: emulator -webcam-list  (webcam0 should be your built-in camera)."
    ;;
  *)
    echo "Note: 'webcam0' was not listed by the emulator's -webcam-list output:"
    printf '%s\n' "$WEBCAM_OUT" | sed -n '1,4p'
    echo "      Confirm which entry is your Mac camera before launching the emulator."
    ;;
esac

if grep -Eq "^[[:space:]]*hw\.camera\.back[[:space:]]*=[[:space:]]*${CAMERA_MODE}[[:space:]]*$" "$CONFIG"; then
  echo "AVD '${AVD_NAME}' already uses hw.camera.back = ${CAMERA_MODE} (no change)."
  echo "Config: ${CONFIG}"
else
  CURRENT="$(grep -E '^[[:space:]]*hw\.camera\.back[[:space:]]*=' "$CONFIG" | tail -n 1 || true)"
  if [ -n "$CURRENT" ]; then
    echo "Changing AVD '${AVD_NAME}': ${CURRENT} -> hw.camera.back = ${CAMERA_MODE}"
  else
    echo "Setting AVD '${AVD_NAME}': hw.camera.back = ${CAMERA_MODE} (was unset)"
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] Would update ${CONFIG}"
  else
    TMP_CONFIG="$(mktemp "${TMPDIR:-/tmp}/spin-avd-config.XXXXXX")"
    # Replace every existing hw.camera.back line with one canonical line;
    # append the line if the key was absent.
    awk -v mode="$CAMERA_MODE" '
      /^[[:space:]]*hw\.camera\.back[[:space:]]*=/ {
        if (!done) { print "hw.camera.back = " mode; done = 1 }
        next
      }
      { print }
      END { if (!done) print "hw.camera.back = " mode }
    ' "$CONFIG" > "$TMP_CONFIG"
    cp "$TMP_CONFIG" "$CONFIG"
    rm -f "$TMP_CONFIG"
    echo "Updated ${CONFIG}"
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] No files were changed."
  exit 0
fi

if [ -n "$RUNNING_SERIAL" ]; then
  echo
  echo "The '${AVD_NAME}' emulator (${RUNNING_SERIAL}) is running; restart it so it picks up the new camera:"
  echo "  adb -s ${RUNNING_SERIAL} emu kill"
  echo "  then let 'npm run discover' (boot stage) start it again."
  echo "  (Or launch manually: emulator -avd ${AVD_NAME} -writable-system -no-snapshot-load -camera-back ${CAMERA_MODE})"
else
  echo
  echo "Next: start the emulator as usual ('npm run discover'); it reads the AVD config and"
  echo "      uses the host webcam as its back camera."
  echo "      Manual launch equivalent: emulator -avd ${AVD_NAME} -writable-system -no-snapshot-load -camera-back ${CAMERA_MODE}"
fi
echo
echo "Then display room_qr.png on your phone (make_qr.py) and point the Mac webcam at it while the vendor app's QR scanner is open."
