#!/usr/bin/env bash
# Responsibility: pull the laundry vendor app's APK(s) from the user's own
# Android phone (USB debugging enabled) into tools/discovery/apk/ (gitignored),
# for local static analysis and the APK stage of discover.sh.
#
# This is the PREFERRED APK source when the vendor app is not already installed
# in the discovery emulator. It only reads packages on the user's own device.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APK_DIR="${SPIN_APK_DIR:-$SCRIPT_DIR/apk}"
ADB="${ADB:-adb}"
SERIAL="${ANDROID_SERIAL:-}"
PACKAGE="${SPIN_VENDOR_PACKAGE:-}"
ASSUME_YES=0

usage() {
  cat <<EOF
Usage: tools/discovery/pull_apk_from_phone.sh [--package NAME] [--serial SERIAL] [--yes]

Pulls the laundry app APK(s) from your own Android phone into
${APK_DIR} (gitignored).

Steps:
  1. list third-party packages on the connected phone (adb shell pm list packages -3)
  2. offer likely matches (keywords: hercules, laundry, spin, wash, ...)
  3. ask you to confirm the package name
  4. run 'pm path' and pull every APK (base + splits) with 'adb pull'

Options:
  --package NAME   skip the package confirmation prompt
  --serial SERIAL  pick a specific adb device
  --yes            accept the first suggested package without prompting
  -h, --help

Environment overrides: ADB, ANDROID_SERIAL, SPIN_VENDOR_PACKAGE, SPIN_APK_DIR.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --package)
      shift
      PACKAGE="${1:-}"
      ;;
    --serial)
      shift
      SERIAL="${1:-}"
      ;;
    --yes) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if ! command -v "$ADB" >/dev/null 2>&1; then
  echo "adb not found. Install Android platform-tools (brew install --cask android-commandlinetools)." >&2
  exit 1
fi

adb_cmd() {
  if [ -z "$SERIAL" ]; then
    echo "No device serial resolved; refusing to run adb without -s." >&2
    return 1
  fi
  "$ADB" -s "$SERIAL" "$@"
}

if [ -z "$SERIAL" ]; then
  # Bash 3.2-compatible (macOS ships bash 3.2; no mapfile/readarray).
  DEVICES="$("$ADB" devices | awk 'NR > 1 && $2 == "device" { print $1 }')"
  COUNT="$(printf '%s\n' "$DEVICES" | awk 'NF { count += 1 } END { print count + 0 }')"
  if [ "$COUNT" -eq 0 ]; then
    echo "No Android device found. Connect your phone with USB debugging enabled"
    echo "(Settings > Developer options > USB debugging), unlock it, and accept the RSA prompt." >&2
    exit 1
  fi
  if [ "$COUNT" -gt 1 ]; then
    echo "Multiple adb devices found:" >&2
    printf '%s\n' "$DEVICES" | sed 's/^/  /' >&2
    echo "Pick one with --serial <id> (or ANDROID_SERIAL=<id>)." >&2
    exit 1
  fi
  SERIAL="$(printf '%s\n' "$DEVICES" | awk 'NF { print; exit }')"
fi
echo "Using device: ${SERIAL}"
adb_cmd wait-for-device

if [ -z "$PACKAGE" ]; then
  PACKAGES="$("$ADB" -s "$SERIAL" shell pm list packages -3 2>/dev/null | tr -d '\r' | sed 's/^package://')"
  if [ -z "$PACKAGES" ]; then
    PACKAGES="$("$ADB" -s "$SERIAL" shell pm list packages 2>/dev/null | tr -d '\r' | sed 's/^package://')"
  fi
  SUGGESTED="$(printf '%s\n' "$PACKAGES" | grep -Ei 'hercules|laundry|spin|wash|cleanpay|payrange' || true)"
  if [ -n "$SUGGESTED" ]; then
    echo
    echo "Likely laundry app packages found on your phone:"
    printf '  %s\n' "$SUGGESTED"
    echo
    if [ "$ASSUME_YES" -eq 1 ]; then
      PACKAGE="${SUGGESTED%%$'\n'*}"
      echo "Using suggested package: ${PACKAGE}"
    else
      printf 'Confirm the vendor app package name (or type another package): '
      read -r PACKAGE || true
      if [ -z "$PACKAGE" ]; then
        PACKAGE="${SUGGESTED%%$'\n'*}"
        echo "No input; using suggested package: ${PACKAGE}"
      fi
    fi
  else
    echo
    echo "No obvious laundry app package was found on your phone."
    echo "All third-party packages:"
    printf '%s\n' "$PACKAGES" | sed 's/^/  /'
    if [ "$ASSUME_YES" -eq 1 ]; then
      echo "Run again with --package <name> (or SPIN_VENDOR_PACKAGE)." >&2
      exit 1
    fi
    printf 'Enter the package name of the laundry app: '
    read -r PACKAGE || true
  fi
fi

if [ -z "$PACKAGE" ]; then
  echo "No package name given; aborting." >&2
  exit 1
fi

PATHS="$(adb_cmd shell pm path "$PACKAGE" 2>/dev/null | tr -d '\r' | sed 's/^package://')"
if [ -z "$PATHS" ]; then
  echo "Package '${PACKAGE}' is not installed on ${SERIAL} (pm path returned nothing)." >&2
  echo "Check the package name with: adb -s ${SERIAL} shell pm list packages -3" >&2
  exit 1
fi

mkdir -p "$APK_DIR"
echo "Pulling APK files for ${PACKAGE}:"
PULLED=0
while IFS= read -r REMOTE; do
  [ -z "$REMOTE" ] && continue
  NAME="$(basename "$REMOTE")"
  echo "  ${REMOTE} -> ${APK_DIR}/${NAME}"
  adb_cmd pull "$REMOTE" "${APK_DIR}/${NAME}" >/dev/null
  PULLED=$((PULLED + 1))
done <<< "$PATHS"

if [ "$PULLED" -eq 0 ]; then
  echo "No APK files were pulled." >&2
  exit 1
fi

echo
echo "Pulled ${PULLED} APK file(s) into ${APK_DIR} (gitignored)."
echo "Next: rerun 'npm run discover' (the APK stage will reuse these files)."
echo "Do not commit APK files to the repository."
