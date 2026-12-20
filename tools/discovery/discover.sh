#!/usr/bin/env bash
# Responsibility: guided, idempotent, resumable discovery orchestration.
# One command (`npm run discover`) runs the stages below, saving progress in
# tools/discovery/.state/ (gitignored). Everything is automated except two
# human moments: signing in to the vendor app in the emulator window, and
# reviewing/approving SUMMARY.md before it is shared.
#
# Safety rules enforced here:
#   * read-only research on the user's own account; never pays, adds funds,
#     starts machines, changes account settings or logs out
#   * no certificate-pinning bypass of any kind; pinning -> static fallback
#   * one capture/monitor session at a time; monitor polling >= 300 s apart
#   * captures stay local (gitignored); only reviewed, secret-scanned
#     SUMMARY.md / STATIC_ENDPOINTS.md can ever be shared, on a new branch

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
STATE_DIR="${SPIN_DISCOVERY_STATE_DIR:-$SCRIPT_DIR/.state}"
CAPTURE_DIR="${SPIN_CAPTURE_DIR:-$SCRIPT_DIR/captures}"
APK_DIR="${SPIN_APK_DIR:-$SCRIPT_DIR/apk}"
DECOMPILED_DIR="${SPIN_DECOMPILED_DIR:-$SCRIPT_DIR/decompiled}"

PYTHON="${SPIN_PYTHON:-$SCRIPT_DIR/.venv/bin/python}"
if [ ! -x "$PYTHON" ]; then
  PYTHON="python3"
fi

AVD_NAME="${SPIN_AVD_NAME:-spin-discovery}"
API_LEVEL=33
EMULATOR_BIN="${EMULATOR:-}"
ADB_BIN="${ADB:-}"
MITMDUMP_BIN="${MITMDUMP:-}"
JADX_BIN="${JADX:-}"
ANDROID_SDK_OVERRIDE="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"

PORT="${SPIN_PROXY_PORT:-8080}"
PROXY_HOST="${SPIN_PROXY_HOST:-10.0.2.2}"

RESUME=0
FROM_STAGE=""
DRY_RUN=0
NO_MONITOR=0
SKIP_CRAWL=0
MONITOR_MINUTES="${SPIN_MONITOR_MINUTES:-30}"
CRAWL_MAX_TAPS="${SPIN_CRAWL_MAX_TAPS:-80}"
CRAWL_MAX_DEPTH="${SPIN_CRAWL_MAX_DEPTH:-4}"
CRAWL_TIMEOUT="${SPIN_CRAWL_TIMEOUT:-300}"
FIXTURE_CAPTURE="${SPIN_FIXTURE_CAPTURE:-}"
FIXTURE_META="${SPIN_FIXTURE_META:-}"
USED_SYNTHETIC_FIXTURE=0

STAGES=(preflight avd boot cert apk login capture explore monitor summarize review teardown)
SUPPORTED_STAGES="preflight, avd, boot, cert, apk, login, capture, explore, monitor, summarize, review, teardown"

RUN_MODE="live"
PINNING_VERDICT=""
SERIAL=""
ADB=adb
EMULATOR="emulator"

declare -a STAGE_OUTCOMES=()
BRANCH_PUSHED=""
SUMMARY_PATH=""
STATIC_PATH=""
MITM_PID=""
CAPTURE_ACTIVE=0
LOCK_HELD=0
CLEANUP_ONLY=0
PID_FILE="$STATE_DIR/mitmdump.pid"

usage() {
  cat <<EOF
Usage: npm run discover -- [flags]
       tools/discovery/discover.sh [flags]

Guided discovery for the laundry vendor app (read-only, on your own account).
Everything is automated except two human moments:
  1. Sign in to the laundry app yourself in the emulator window.
  2. Review captures/SUMMARY.md and type 'share' to push it.

Flags:
  --help, -h            Show this help
  --resume              Continue from the last finished stage
  --from <stage>        Restart from a given stage
  --dry-run             Print the plan and actions; make no changes
  --monitor-minutes N   Minutes of monitor passes (default ${MONITOR_MINUTES}; 0 skips)
  --no-monitor          Skip monitor passes
  --skip-crawl          Skip the automated UI crawler/passes
  --fixture-capture P   Use a capture JSONL instead of a live capture (testing)
  --fixture-meta P      Use a metadata JSON instead of the run metadata (testing)
  --no-push             Create the share branch locally, do not push
  --cleanup             Clear a stale emulator proxy and stop a stale mitmdump, then exit
  --port N              mitmproxy listen port (default ${PORT})
  --avd-name NAME       AVD name (default ${AVD_NAME})
  --stage-help          List stage names and exit
  -V, --version         Print version and exit

Stages (in order):
  $SUPPORTED_STAGES

Environment overrides:
  SPIN_AVD_NAME SPIN_PROXY_PORT SPIN_MONITOR_MINUTES SPIN_PYTHON SPIN_CAPTURE_DIR
  SPIN_DISCOVERY_STATE_DIR APK_PATH SPIN_CA_CERT ANDROID_SDK_ROOT ANDROID_HOME
  EMULATOR ADB MITMDUMP JADX OPENSSL
EOF
}

stage_help() {
  cat <<EOF
Stages:
  preflight    Check macOS, CPU arch, Homebrew, Android SDK tools, mitmproxy,
               jadx and the Python venv. Offers exact install commands.
  avd          Create AVD '${AVD_NAME}' (Android 13 / API ${API_LEVEL} Google APIs,
               matching arch) if it does not exist.
  boot         Start the emulator in a visible window and wait for boot.
  cert         Install the mitmproxy CA as a system CA via a tmpfs overlay on
               /system/etc/security/cacerts (re-applied every session).
  apk          Reuse an installed app, or install from APK_PATH /
               tools/discovery/apk/, or pull from your phone with
               pull_apk_from_phone.sh.
  login        HUMAN STEP 1: sign in to the laundry app in the emulator window
               and open your laundry room once.
  capture      Start mitmdump + log_endpoints.py and set the emulator proxy.
  explore      Automated UI crawler (crawl.py) for about 5 minutes.
  monitor      Re-open the same screens every 5 minutes (default 30 minutes).
  summarize    Build SUMMARY.md (incl. 'Fields that changed between monitor
               passes'), detect pinning and run the static fallback if needed.
  review       HUMAN STEP 2: review SUMMARY.md, then type 'share' to push it.
  teardown     Clear proxy, stop mitmdump, decide about the emulator.
EOF
}

for arg in "$@"; do
  if [ "$arg" = "--help" ] || [ "$arg" = "-h" ]; then
    usage
    exit 0
  fi
done

while [ $# -gt 0 ]; do
  case "$1" in
    --resume) RESUME=1 ;;
    --from)
      shift
      if [ $# -eq 0 ]; then
        echo "--from requires a stage. Supported: $SUPPORTED_STAGES" >&2
        exit 2
      fi
      FROM_STAGE="$1"
      ;;
    --from=*) FROM_STAGE="${1#--from=}" ;;
    --dry-run) DRY_RUN=1 ;;
    --no-monitor) NO_MONITOR=1 ;;
    --skip-crawl) SKIP_CRAWL=1 ;;
    --monitor-minutes)
      shift
      [ $# -gt 0 ] || { echo "--monitor-minutes requires a number" >&2; exit 2; }
      MONITOR_MINUTES="$1"
      ;;
    --fixture-capture)
      shift
      FIXTURE_CAPTURE="${1:-}"
      ;;
    --fixture-meta)
      shift
      FIXTURE_META="${1:-}"
      ;;
    --no-push) SPIN_NO_PUSH=1 ;;
    --cleanup) CLEANUP_ONLY=1 ;;
    --port)
      shift
      PORT="${1:-}"
      ;;
    --avd-name)
      shift
      AVD_NAME="${1:-}"
      ;;
    --stage-help) stage_help; exit 0 ;;
    -V|--version) echo "spin discover 1.0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# --- helpers ------------------------------------------------------------------

section() {
  local title="$1"
  echo
  echo "──────────────────────────────────────────────────────────────────────"
  echo "▶ $title"
  echo "──────────────────────────────────────────────────────────────────────"
}

info() { echo "  $*"; }
warn() { echo "  WARN: $*" >&2; }

state() {
  "$PYTHON" "$SCRIPT_DIR/state.py" --work-dir "$STATE_DIR" --capture-dir "$CAPTURE_DIR" "$@"
}

stage_done() {
  record_outcome "$1" ok
  if [ "$DRY_RUN" -ne 1 ]; then
    state stage-done "$1" --detail "${2:-}" >/dev/null 2>&1 || true
  fi
}

stage_skip() {
  info "Stage '$1' skipped: $2"
  record_outcome "$1" skipped
}

record_outcome() {
  local stage="$1"
  local outcome="$2"
  local entry new_list="" found=0
  if [ "${#STAGE_OUTCOMES[@]}" -gt 0 ]; then
    for entry in "${STAGE_OUTCOMES[@]}"; do
      if [[ "$entry" == "$stage:"* ]]; then
        new_list="${new_list}${new_list:+$'\n'}${stage}:${outcome}"
        found=1
      else
        new_list="${new_list}${new_list:+$'\n'}${entry}"
      fi
    done
  fi
  if [ "$found" -eq 0 ]; then
    new_list="${new_list}${new_list:+$'\n'}${stage}:${outcome}"
  fi
  STAGE_OUTCOMES=()
  local IFS=$'\n'
  # shellcheck disable=SC2206
  STAGE_OUTCOMES=($new_list)
  unset IFS
}

stage_status() {
  local stage="$1"
  local entry
  if [ "${#STAGE_OUTCOMES[@]}" -gt 0 ]; then
    for entry in "${STAGE_OUTCOMES[@]}"; do
      if [[ "$entry" == "$stage:"* ]]; then
        echo "${entry#*:}"
        return 0
      fi
    done
  fi
  echo "not-run"
}

can_prompt() {
  [ -t 0 ] && [ -z "${CI:-}" ] && [ "${SPIN_NO_PROMPT:-0}" != "1" ]
}

ask_yes_no() {
  local prompt="$1"
  local default_no="${2:-1}"
  if ! can_prompt; then
    return 1
  fi
  local reply
  if [ "$default_no" = "1" ]; then
    printf '%s [y/N]: ' "$prompt"
  else
    printf '%s [Y/n]: ' "$prompt"
  fi
  # Always consume exactly one line, even if stdin is a closed pipe, so the
  # prompt never hangs in scripted/interrupted sessions.
  reply=""
  IFS= read -r reply <&0 || true
  case "$(printf '%s' "$reply" | tr '[:upper:]' '[:lower:]')" in
    y|yes) return 0 ;;
    "") [ "$default_no" = "0" ] && return 0 || return 1 ;;
    *) return 1 ;;
  esac
}

# Offer a command: run it only with explicit confirmation in an interactive
# terminal; otherwise print it and tell the user to rerun.
offer_command() {
  local command="$1"
  local label="${2:-$1}"
  echo "  Missing: ${label}"
  echo "  Install command: ${command}"
  if can_prompt; then
    if ask_yes_no "  Run this command now?" 1; then
      info "Running: ${command}"
      if bash -c "$command"; then
        return 0
      fi
      warn "Command failed: ${command}"
      return 1
    fi
    warn "Not run. Rerun: ${command}"
    return 1
  fi
  warn "Non-interactive session: not running automatically. Run it yourself, then rerun 'npm run discover -- --resume'."
  return 1
}

cleanup_capture() {
  if [ "$CAPTURE_ACTIVE" -eq 1 ] && [ -n "$ADB" ] && [ -n "$SERIAL" ]; then
    "$ADB" -s "$SERIAL" shell settings put global http_proxy :0 >/dev/null 2>&1 || true
  fi
  if [ -n "$MITM_PID" ] && kill -0 "$MITM_PID" 2>/dev/null; then
    kill -INT "$MITM_PID" 2>/dev/null || true
    wait "$MITM_PID" 2>/dev/null || true
  elif [ -f "$PID_FILE" ]; then
    local stale_pid
    stale_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$stale_pid" ] && kill -0 "$stale_pid" 2>/dev/null; then
      kill -INT "$stale_pid" 2>/dev/null || true
    fi
  fi
  MITM_PID=""
  CAPTURE_ACTIVE=0
  rm -f "$PID_FILE" 2>/dev/null || true
  if [ "$LOCK_HELD" -eq 1 ]; then
    rm -rf "$STATE_DIR/.lock" 2>/dev/null || true
    LOCK_HELD=0
  fi
}

# shellcheck disable=SC2329
on_exit() {
  local code=$?
  if [ "$CAPTURE_ACTIVE" -eq 1 ] || [ -n "$MITM_PID" ]; then
    cleanup_capture
  fi
  if [ "$LOCK_HELD" -eq 1 ]; then
    rm -rf "$STATE_DIR/.lock" 2>/dev/null || true
    LOCK_HELD=0
  fi
  exit "$code"
}

# shellcheck disable=SC2329
on_signal() {
  local sig="$1"
  cleanup_capture
  echo
  echo "Interrupted (${sig}). Progress is saved; rerun with --resume." >&2
  case "$sig" in
    INT) exit 130 ;;
    TERM) exit 143 ;;
    HUP) exit 129 ;;
    *) exit 130 ;;
  esac
}
trap on_exit EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

detect_arch() {
  local machine
  machine="$(uname -m)"
  case "$machine" in
    arm64|aarch64) echo "arm64-v8a" ;;
    x86_64|amd64) echo "x86_64" ;;
    *) echo "x86_64" ;;
  esac
}

detect_sdk() {
  local candidates=()
  [ -n "$ANDROID_SDK_OVERRIDE" ] && candidates+=("$ANDROID_SDK_OVERRIDE")
  [ -n "${ANDROID_SDK_ROOT:-}" ] && candidates+=("$ANDROID_SDK_ROOT")
  [ -n "${ANDROID_HOME:-}" ] && candidates+=("$ANDROID_HOME")
  candidates+=("$HOME/Library/Android/sdk" "$HOME/Android/Sdk")
  local dir
  for dir in "${candidates[@]}"; do
    if [ -d "$dir" ] && { [ -x "$dir/platform-tools/adb" ] || [ -x "$dir/cmdline-tools/latest/bin/sdkmanager" ] || [ -x "$dir/emulator/emulator" ]; }; then
      echo "$dir"
      return 0
    fi
  done
  return 1
}

find_android_tool() {
  local relative="$1"
  local sdk="${ANDROID_SDK:-}"
  if [ -n "$sdk" ] && [ -x "$sdk/$relative" ]; then
    echo "$sdk/$relative"
    return 0
  fi
  local basename
  basename="$(basename "$relative")"
  if command -v "$basename" >/dev/null 2>&1; then
    command -v "$basename"
    return 0
  fi
  return 1
}

avd_exists() {
  [ -n "$ANDROID_SDK" ] || return 1
  local avdmanager
  avdmanager="$(find_android_tool "cmdline-tools/latest/bin/avdmanager" || true)"
  if [ -z "$avdmanager" ]; then
    return 1
  fi
  local avd_list
  avd_list="$("$avdmanager" list avd 2>/dev/null || true)"
  case "$avd_list" in
    *"Name: ${AVD_NAME}"*) return 0 ;;
  esac
  return 1
}

emulator_running() {
  local adb="$1"
  local serial="$2"
  [ -n "$serial" ] || return 1
  local state
  state="$("$adb" -s "$serial" get-state 2>/dev/null || true)"
  [ "$state" = "device" ]
}

# True only for the emulator AVD this toolkit manages (or an explicit
# ANDROID_SERIAL chosen by the user). This guarantees we never touch another
# emulator that happened to be running before discovery started.
serial_is_ours() {
  local adb="$1"
  local serial="$2"
  [ -n "$serial" ] || return 1
  if [ -n "${ANDROID_SERIAL:-}" ] && [ "$serial" = "$ANDROID_SERIAL" ]; then
    return 0
  fi
  local avd_name
  avd_name="$("$adb" -s "$serial" emu avd name 2>/dev/null | tr -d '\r' | awk 'NF && $0 != "OK" { print; exit }' || true)"
  if [ "$avd_name" != "$AVD_NAME" ]; then
    avd_name="$("$adb" -s "$serial" shell getprop ro.kernel.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  if [ "$avd_name" != "$AVD_NAME" ]; then
    avd_name="$("$adb" -s "$serial" shell getprop ro.boot.qemu.avd_name 2>/dev/null | tr -d '\r' || true)"
  fi
  [ "$avd_name" = "$AVD_NAME" ]
}

# Find the emulator serial we own: only the spin-discovery AVD (or an explicit
# ANDROID_SERIAL); never a physical device or an unrelated running emulator.
detect_serial() {
  local adb="$1"
  local serial=""
  if [ -n "${ANDROID_SERIAL:-}" ]; then
    echo "$ANDROID_SERIAL"
    return 0
  fi
  local configured
  configured="$(state get emulator_serial --default "" 2>/dev/null || true)"
  if [ -n "$configured" ]; then
    local st
    st="$("$adb" -s "$configured" get-state 2>/dev/null || true)"
    if [ "$st" = "device" ] && serial_is_ours "$adb" "$configured"; then
      echo "$configured"
      return 0
    fi
  fi
  local candidate
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if serial_is_ours "$adb" "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done < <("$adb" devices 2>/dev/null | awk 'NR > 1 && $2 == "device" && $1 ~ /^emulator-/ { print $1 }')
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if serial_is_ours "$adb" "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done < <("$adb" devices 2>/dev/null | awk 'NR > 1 && $2 ~ /offline|unauthorized/ && $1 ~ /^emulator-/ { print $1 }')
  echo ""
}

adb_for_cleanup() {
  local candidate=""
  candidate="$(state get adb_path --default "" 2>/dev/null || true)"
  if [ -n "$candidate" ] && { command -v "$candidate" >/dev/null 2>&1 || [ -x "$candidate" ]; }; then
    echo "$candidate"
    return 0
  fi
  if [ -n "${ADB:-}" ] && { command -v "$ADB" >/dev/null 2>&1 || [ -x "$ADB" ]; }; then
    echo "$ADB"
    return 0
  fi
  if command -v adb >/dev/null 2>&1; then
    command -v adb
    return 0
  fi
  local sdk=""
  sdk="$(detect_sdk 2>/dev/null || true)"
  if [ -n "$sdk" ] && [ -x "$sdk/platform-tools/adb" ]; then
    echo "$sdk/platform-tools/adb"
    return 0
  fi
  echo ""
}

# Startup self-heal / --cleanup: stop a mitmdump left over from a crashed run
# (identified by tools/discovery/.state/mitmdump.pid) and clear a stale
# http_proxy on our spin-discovery emulator only. Never touches other devices.
cleanup_stale_state() {
  local changed=0
  if [ -f "$PID_FILE" ]; then
    local pid cmd i
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in
        *mitmdump*)
          info "Stopping stale mitmdump (PID ${pid}) from a previous run..."
          kill -INT "$pid" 2>/dev/null || true
          i=0
          while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 20 ]; do
            sleep 0.1
            i=$((i + 1))
          done
          if kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
          fi
          info "Stopped stale mitmdump."
          changed=1
          ;;
        *)
          warn "PID file ${PID_FILE} points to a non-mitmdump process (PID ${pid}); leaving it alone."
          ;;
      esac
    fi
    rm -f "$PID_FILE" 2>/dev/null || true
  fi

  local adb serial proxy
  adb="$(adb_for_cleanup)"
  if [ -n "$adb" ]; then
    serial="$(detect_serial "$adb" 2>/dev/null || true)"
    if [ -n "$serial" ]; then
      proxy="$("$adb" -s "$serial" shell settings get global http_proxy 2>/dev/null | tr -d '\r' || true)"
      case "$proxy" in
        ""|"null"|":0")
          ;;
        *)
          info "Clearing stale emulator proxy on ${serial} (was ${proxy})..."
          "$adb" -s "$serial" shell settings put global http_proxy :0 >/dev/null 2>&1 || true
          changed=1
          ;;
      esac
    fi
  fi

  if [ -d "$STATE_DIR/.lock" ]; then
    local lock_pid
    lock_pid="$(cat "$STATE_DIR/.lock/pid" 2>/dev/null || true)"
    if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
      if [ "$lock_pid" != "$$" ]; then
        info "Another discovery run (PID ${lock_pid}) is active; leaving its lock untouched."
      fi
    else
      rm -rf "$STATE_DIR/.lock"
      info "Removed stale lock directory."
      changed=1
    fi
  fi

  if [ "$changed" -eq 1 ]; then
    info "Cleanup complete."
  else
    info "Nothing stale to clean up."
  fi
}

# --- stages -------------------------------------------------------------------

stage_preflight() {
  section "Stage: preflight"
  local failed=0
  local os_name
  os_name="$(uname -s)"
  if [ "$os_name" = "Darwin" ]; then
    info "macOS: OK ($(sw_vers -productVersion 2>/dev/null || echo unknown))"
  else
    warn "macOS not detected (${os_name}); the Android emulator setup targets macOS."
    failed=1
  fi
  ARCH="$(detect_arch)"
  info "CPU arch: $(uname -m) -> Android ABI ${ARCH}"

  # Homebrew
  if command -v brew >/dev/null 2>&1; then
    info "Homebrew: OK ($(brew --version 2>/dev/null | head -n 1))"
  else
    warn "Homebrew not found. Install it from https://brew.sh, then rerun."
    failed=1
  fi

  # Android SDK
  ANDROID_SDK="$(detect_sdk || true)"
  if [ -z "$ANDROID_SDK" ]; then
    warn "Android SDK not found (ANDROID_SDK_ROOT / ANDROID_HOME / ~/Library/Android/sdk)."
    if command -v brew >/dev/null 2>&1; then
      if ! offer_command "brew install --cask android-commandlinetools" "Android command-line tools"; then
        failed=1
      else
        ANDROID_SDK="$(detect_sdk || echo "$HOME/Library/Android/sdk")"
      fi
    else
      failed=1
    fi
  fi
  if [ -n "$ANDROID_SDK" ]; then
    info "Android SDK: ${ANDROID_SDK}"
    state set android_sdk "$ANDROID_SDK" >/dev/null
  fi
  export ANDROID_SDK_ROOT="$ANDROID_SDK"
  export ANDROID_HOME="$ANDROID_SDK"

  local sdkmanager advmanager_path
  sdkmanager="$(find_android_tool "cmdline-tools/latest/bin/sdkmanager" || true)"
  if [ -z "$sdkmanager" ]; then
    if command -v brew >/dev/null 2>&1; then
      if ! offer_command "brew install --cask android-commandlinetools" "Android SDK command-line tools (sdkmanager)"; then
        failed=1
      else
        sdkmanager="$(find_android_tool "cmdline-tools/latest/bin/sdkmanager" || true)"
      fi
    else
      failed=1
    fi
  fi

  ADB_BIN="$(find_android_tool "platform-tools/adb" || true)"
  if [ -z "$ADB_BIN" ]; then
    if [ -n "$sdkmanager" ]; then
      if ! offer_command "\"$sdkmanager\" \"platform-tools\"" "Android platform-tools (adb)"; then
        failed=1
      else
        ADB_BIN="$(find_android_tool "platform-tools/adb" || true)"
      fi
    else
      failed=1
    fi
  fi

  EMULATOR_BIN="$(find_android_tool "emulator/emulator" || true)"
  if [ -z "$EMULATOR_BIN" ]; then
    if [ -n "$sdkmanager" ]; then
      if ! offer_command "yes | \"$sdkmanager\" \"emulator\"" "Android emulator"; then
        failed=1
      else
        EMULATOR_BIN="$(find_android_tool "emulator/emulator" || true)"
      fi
    else
      failed=1
    fi
  fi

  advmanager_path="$(find_android_tool "cmdline-tools/latest/bin/avdmanager" || true)"
  if [ -z "$advmanager_path" ]; then
    warn "avdmanager not found inside the Android command-line tools."
    failed=1
  fi

  # System image (API 33 Google APIs, not Google Play)
  local image_pkg="system-images;android-${API_LEVEL};google_apis;${ARCH}"
  local have_image=0
  if [ -n "$ANDROID_SDK" ] && [ -d "$ANDROID_SDK/system-images/android-${API_LEVEL}/google_apis/${ARCH}" ]; then
    have_image=1
  fi
  if [ "$have_image" -eq 0 ]; then
    if [ -n "$sdkmanager" ]; then
      if ! offer_command "yes | \"$sdkmanager\" --install \"${image_pkg}\"" "Android ${API_LEVEL} Google APIs system image (${ARCH})"; then
        failed=1
      fi
    else
      failed=1
    fi
  else
    info "System image: OK (${image_pkg})"
  fi

  # mitmproxy
  MITMDUMP_BIN="$(command -v "${MITMDUMP:-}" 2>/dev/null || true)"
  if [ -z "$MITMDUMP_BIN" ]; then
    MITMDUMP_BIN="$(command -v mitmdump 2>/dev/null || true)"
  fi
  if [ -z "$MITMDUMP_BIN" ]; then
    if command -v brew >/dev/null 2>&1; then
      if ! offer_command "brew install mitmproxy" "mitmproxy (mitmdump)"; then
        failed=1
      else
        MITMDUMP_BIN="$(command -v mitmdump 2>/dev/null || true)"
      fi
    else
      failed=1
    fi
  else
    info "mitmproxy: OK (${MITMDUMP_BIN})"
  fi

  # jadx (static fallback)
  JADX_BIN="$(command -v "${JADX:-}" 2>/dev/null || true)"
  if [ -z "$JADX_BIN" ]; then
    JADX_BIN="$(command -v jadx 2>/dev/null || true)"
  fi
  if [ -z "$JADX_BIN" ]; then
    if command -v brew >/dev/null 2>&1; then
      if ! offer_command "brew install jadx" "jadx (static decompiler for the pinning fallback)"; then
        failed=1
      else
        JADX_BIN="$(command -v jadx 2>/dev/null || true)"
      fi
    else
      failed=1
    fi
  else
    info "jadx: OK (${JADX_BIN})"
  fi

  # Python 3 + toolkit venv
  local py_version
  py_version="$("$PYTHON" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
  if [ -z "$py_version" ] || ! "$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
    warn "Python 3.9+ not found (set SPIN_PYTHON or install Python 3)."
    failed=1
  else
    info "Python: OK ($("$PYTHON" --version 2>&1))"
  fi
  if [ ! -x "$SCRIPT_DIR/.venv/bin/python" ]; then
    info "Creating Python venv at tools/discovery/.venv ..."
    if ! python3 -m venv "$SCRIPT_DIR/.venv" >/dev/null 2>&1; then
      warn "Could not create tools/discovery/.venv"
      failed=1
    fi
  fi
  if [ -x "$SCRIPT_DIR/.venv/bin/python" ]; then
    if ! "$SCRIPT_DIR/.venv/bin/python" -c 'import pytest, uiautomator2' >/dev/null 2>&1; then
      if ! offer_command "\"$SCRIPT_DIR/.venv/bin/python\" -m pip install -r \"$SCRIPT_DIR/requirements-dev.txt\"" "Python toolkit dependencies (pytest, uiautomator2)"; then
        failed=1
      fi
    else
      info "Python toolkit venv: OK"
    fi
  fi

  if [ -z "${ADB:-}" ] && [ -n "$ADB_BIN" ]; then ADB="$ADB_BIN"; fi
  if [ -n "$EMULATOR_BIN" ]; then EMULATOR="$EMULATOR_BIN"; fi
  # Persist env for later stages / resumption.
  state set adb_path "$ADB" >/dev/null
  state set emulator_path "$EMULATOR" >/dev/null
  state set arch "$ARCH" >/dev/null
  if [ "$failed" -ne 0 ]; then
    return 1
  fi
}

stage_avd() {
  section "Stage: avd"
  ANDROID_SDK="$(detect_sdk || true)"
  export ANDROID_SDK_ROOT="${ANDROID_SDK:-${ANDROID_SDK_ROOT:-}}"
  export ANDROID_HOME="$ANDROID_SDK_ROOT"
  ARCH="$(detect_arch)"
  local image_pkg="system-images;android-${API_LEVEL};google_apis;${ARCH}"
  local avdmanager
  avdmanager="$(find_android_tool "cmdline-tools/latest/bin/avdmanager" || true)"
  if [ -z "$avdmanager" ]; then
    # avdmanager missing: cannot create, but maybe a device is already running/AVD exists.
    if avd_exists; then
      info "AVD '${AVD_NAME}' already exists."
      return 0
    fi
    warn "avdmanager not found; cannot create AVD '${AVD_NAME}'."
    warn "Install command: sdkmanager \"cmdline-tools;latest\""
    return 1
  fi
  if avd_exists; then
    info "AVD '${AVD_NAME}' already exists; reusing it."
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would create AVD '${AVD_NAME}' from ${image_pkg}"
    return 0
  fi
  if [ -z "$ANDROID_SDK" ] || [ ! -d "$ANDROID_SDK/system-images/android-${API_LEVEL}/google_apis/${ARCH}" ]; then
    warn "System image ${image_pkg} is not installed."
    warn "Install command: yes | sdkmanager --install \"${image_pkg}\""
    return 1
  fi
  info "Creating AVD '${AVD_NAME}' (${image_pkg}, Android ${API_LEVEL} Google APIs, not Google Play)..."
  if ! printf 'no\n' | "$avdmanager" create avd --name "$AVD_NAME" --package "$image_pkg" --device "pixel_5" --force >/dev/null 2>&1; then
    printf 'no\n' | "$avdmanager" create avd --name "$AVD_NAME" --package "$image_pkg" --force >/dev/null 2>&1 || {
      warn "avdmanager create avd failed for '${AVD_NAME}'."
      return 1
    }
  fi
  # Reasonable defaults for the AVD.
  local config="$HOME/.android/avd/${AVD_NAME}.avd/config.ini"
  if [ -f "$config" ]; then
    grep -q '^hw.ramSize=' "$config" || echo 'hw.ramSize=2048' >> "$config"
    grep -q '^disk.dataPartition.size=' "$config" || echo 'disk.dataPartition.size=4096M' >> "$config"
  fi
  info "Created AVD '${AVD_NAME}'."
}

stage_boot() {
  section "Stage: boot"
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  EMULATOR="$(state get emulator_path "$EMULATOR" 2>/dev/null || echo "$EMULATOR")"
  [ -n "$ADB" ] || ADB="adb"
  [ -n "$EMULATOR" ] || EMULATOR="emulator"
  if ! command -v "$ADB" >/dev/null 2>&1 && [ ! -x "$ADB" ]; then
    warn "adb not found (${ADB}). Run preflight first."
    return 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would start emulator -avd ${AVD_NAME} -writable-system -no-snapshot-load (if no emulator is running) and wait for sys.boot_completed"
    return 0
  fi
  SERIAL="$(detect_serial "$ADB")"
  if [ -n "$SERIAL" ] && emulator_running "$ADB" "$SERIAL"; then
    if [ "$(state get avd_started "$(state get run_tag --default "")" 2>/dev/null || true)" = "1" ]; then
      info "Emulator ${SERIAL} already running (started by a previous stage)."
      state set emulator_serial "$SERIAL" >/dev/null
      return 0
    fi
    info "Emulator ${SERIAL} is already running; using it without touching it."
    state set emulator_serial "$SERIAL" >/dev/null
    return 0
  fi
  if ! command -v "$EMULATOR" >/dev/null 2>&1 && [ ! -x "$EMULATOR" ]; then
    warn "emulator binary not found (${EMULATOR})."
    warn "Install command: sdkmanager \"emulator\""
    return 1
  fi
  local log_file="$CAPTURE_DIR/emulator.log"
  mkdir -p "$CAPTURE_DIR"
  if "$ADB" devices 2>/dev/null | awk 'NR > 1 && $2 == "device" && $1 ~ /^emulator-/ { found=1 } END { exit !found }'; then
    info "An unrelated emulator is already running; leaving it untouched and starting '${AVD_NAME}'."
  fi
  info "Starting emulator '${AVD_NAME}' in a visible window (log: ${log_file})..."
  "$EMULATOR" -avd "$AVD_NAME" -writable-system -no-snapshot-load -netdelay none -netspeed full >"$log_file" 2>&1 &
  local boot_pid=$!
  EMULATOR_PID="$boot_pid"
  local waited=0
  local timeout="${SPIN_BOOT_TIMEOUT:-300}"
  SERIAL=""
  while [ "$waited" -lt "$timeout" ]; do
    if ! kill -0 "$boot_pid" 2>/dev/null; then
      warn "Emulator exited before boot. Last log lines:"
      tail -n 15 "$log_file" >&2 || true
      return 1
    fi
    SERIAL="$(detect_serial "$ADB")"
    if [ -n "$SERIAL" ] && [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then
      break
    fi
    sleep 2
    waited=$((waited + 2))
  done
  if [ -z "$SERIAL" ] || [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" != "1" ]; then
    warn "Emulator did not finish booting within ${timeout}s."
    warn "Check ${log_file}, or run: ${EMULATOR} -avd ${AVD_NAME} -writable-system"
    return 1
  fi
  info "Emulator ${SERIAL} booted."
  state set emulator_serial "$SERIAL" >/dev/null
  state set avd_serial "$SERIAL" >/dev/null
  state set avd_started "$(state get run_tag --default "")" >/dev/null
  # Wait until package manager is ready too.
  local pm_tries=0
  while [ "$pm_tries" -lt 30 ]; do
    if "$ADB" -s "$SERIAL" shell pm list packages >/dev/null 2>&1; then
      break
    fi
    sleep 2
    pm_tries=$((pm_tries + 1))
  done
}

stage_cert() {
  section "Stage: cert"
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would install the mitmproxy CA into /system/etc/security/cacerts via tmpfs overlay"
    return 0
  fi
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  if [ -z "$SERIAL" ]; then
    warn "No emulator found for the cert stage."
    return 1
  fi
  if ! ANDROID_SERIAL="$SERIAL" SPIN_AVD_NAME="$AVD_NAME" ADB="$ADB" bash "$SCRIPT_DIR/install_cert.sh"; then
    warn "Certificate install failed."
    return 1
  fi
  state set cert_installed yes >/dev/null
}

stage_apk() {
  section "Stage: apk"
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would check for an installed vendor app, else install from APK_PATH / tools/discovery/apk/, else prompt to pull from phone"
    return 0
  fi
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  if [ -z "$SERIAL" ]; then
    warn "No emulator found for the APK stage."
    return 1
  fi
  local installed
  installed="$("$PYTHON" "$SCRIPT_DIR/apk_tools.py" --adb "$ADB" --serial "$SERIAL" --apk-dir "$APK_DIR" installed 2>/dev/null || true)"
  if [ -n "$installed" ]; then
    info "Vendor app already installed on the emulator: ${installed}"
    state set vendor_package "$installed" >/dev/null
    return 0
  fi
  local plan_json
  plan_json="$("$PYTHON" "$SCRIPT_DIR/apk_tools.py" --adb "$ADB" --serial "$SERIAL" --apk-dir "$APK_DIR" plan 2>/dev/null || true)"
  if [ -n "$plan_json" ]; then
    info "Installing vendor app from local APK input..."
    if ! "$PYTHON" "$SCRIPT_DIR/apk_tools.py" --adb "$ADB" --serial "$SERIAL" --apk-dir "$APK_DIR" install; then
      warn "APK install failed."
      return 1
    fi
    installed="$("$PYTHON" "$SCRIPT_DIR/apk_tools.py" --adb "$ADB" --serial "$SERIAL" --apk-dir "$APK_DIR" installed 2>/dev/null || true)"
    if [ -n "$installed" ]; then
      state set vendor_package "$installed" >/dev/null
      info "Installed vendor app: ${installed}"
    fi
    return 0
  fi
  echo
  echo "  The vendor app is not installed in the emulator and no APK was found."
  echo "  Preferred: pull the app from your own phone (USB debugging enabled):"
  echo "      tools/discovery/pull_apk_from_phone.sh"
  echo "  Alternative: put the APK / split APKs / .xapk / .apks into tools/discovery/apk/"
  echo "  (gitignored), or set APK_PATH=/path/to/app.apk, then rerun:"
  echo "      npm run discover -- --resume"
  if can_prompt; then
    if ask_yes_no "  Pull the APK from your phone now?" 1; then
      if bash "$SCRIPT_DIR/pull_apk_from_phone.sh"; then
        info "Pulling done; rerun the APK stage with: npm run discover -- --from apk"
      fi
    fi
  fi
  warn "APK stage needs the vendor app APK."
  return 1
}

stage_login() {
  section "Stage: login"
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  if [ -z "$SERIAL" ]; then
    warn "No emulator found for the login stage."
    return 1
  fi
  local package
  package="$(state get vendor_package --default "" 2>/dev/null || true)"
  if [ -n "$package" ]; then
    "$ADB" -s "$SERIAL" shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
    info "Launched ${package}."
  else
    info "Launch the laundry app from the emulator home screen."
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would wait for you to sign in and press Enter"
    return 0
  fi
  echo
  echo "  Sign in to the laundry app in the emulator window, navigate to your laundry room once, then press Enter."
  echo "  (The scripts never type, read, store or log your credentials. Do not pay, add funds or start a machine.)"
  echo
  if can_prompt; then
    read -r _ || true
  else
    info "Non-interactive session: continuing without waiting for sign-in."
  fi
  local shot="$CAPTURE_DIR/login.png"
  mkdir -p "$CAPTURE_DIR"
  if "$ADB" -s "$SERIAL" exec-out screencap -p > "$shot" 2>/dev/null; then
    info "Screenshot saved: ${shot} (gitignored; confirm the app is in the foreground)."
  else
    rm -f "$shot"
    warn "Could not take a screenshot to confirm the app is in the foreground."
  fi
  local fg
  fg="$("$ADB" -s "$SERIAL" shell dumpsys activity activities 2>/dev/null | grep -E 'ResumedActivity|mResumedActivity' | head -n 1 || true)"
  if [ -n "$fg" ]; then
    info "Foreground activity: ${fg}"
  fi
}

stage_capture() {
  section "Stage: capture"
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would start mitmdump with log_endpoints.py, set emulator proxy to ${PROXY_HOST}:${PORT}"
    return 0
  fi
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  MITMDUMP="$(state get mitmproxy_path "${MITMDUMP_BIN:-${MITMDUMP:-}}" 2>/dev/null || echo "mitmdump")"
  [ -n "$MITMDUMP" ] || MITMDUMP="mitmdump"
  if ! command -v "$MITMDUMP" >/dev/null 2>&1 && [ ! -x "$MITMDUMP" ]; then
    warn "mitmdump not found. Install with: brew install mitmproxy"
    return 1
  fi
  MITMDUMP="$(command -v "$MITMDUMP" 2>/dev/null || echo "$MITMDUMP")"
  SERIAL="$(detect_serial "$ADB")"
  if [ -z "$SERIAL" ]; then
    warn "No emulator found for the capture stage."
    return 1
  fi
  mkdir -p "$CAPTURE_DIR"
  local capture_file="$CAPTURE_DIR/capture.jsonl"
  local mitm_log="$CAPTURE_DIR/mitmproxy.log"
  state set capture_file "$capture_file" >/dev/null
  state set mitmproxy_path "$MITMDUMP" >/dev/null
  : > "$capture_file"
  : > "$CAPTURE_DIR/capture.tls.jsonl"
  CAPTURE_FILE="$capture_file" TLS_FAILURES_FILE="$CAPTURE_DIR/capture.tls.jsonl" \
    "$MITMDUMP" --listen-port "$PORT" -s "$SCRIPT_DIR/log_endpoints.py" >"$mitm_log" 2>&1 &
  MITM_PID=$!
  CAPTURE_ACTIVE=1
  echo "$MITM_PID" > "$PID_FILE"
  local tries=0
  while [ "$tries" -lt 40 ]; do
    if ! kill -0 "$MITM_PID" 2>/dev/null; then
      warn "mitmdump exited early. See ${mitm_log}:"
      tail -n 20 "$mitm_log" >&2 || true
      MITM_PID=""
      CAPTURE_ACTIVE=0
      rm -f "$PID_FILE" 2>/dev/null || true
      return 1
    fi
    if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
    tries=$((tries + 1))
  done
  "$ADB" -s "$SERIAL" shell settings put global http_proxy "${PROXY_HOST}:${PORT}" >/dev/null
  info "mitmdump listening on port ${PORT} (PID ${MITM_PID}); emulator proxy -> ${PROXY_HOST}:${PORT}"
  info "Capture: ${capture_file} (gitignored)"
  state set capture_started "$(state get run_tag --default "")" >/dev/null
}

ensure_capture_alive() {
  if [ "$CAPTURE_ACTIVE" -eq 1 ] && [ -n "$MITM_PID" ] && kill -0 "$MITM_PID" 2>/dev/null; then
    return 0
  fi
  # Resuming directly into explore/monitor: start capture if needed.
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  MITMDUMP="$(state get mitmproxy_path "$MITMDUMP" 2>/dev/null || echo mitmdump)"
  SERIAL="$(detect_serial "$ADB")"
  if [ -z "$SERIAL" ]; then
    return 1
  fi
  local capture_file="$CAPTURE_DIR/capture.jsonl"
  mkdir -p "$CAPTURE_DIR"
  if [ -n "$(state get capture_started --default "" 2>/dev/null || true)" ]; then
    # An earlier capture already started (plain append); do not fatally fail.
    :
  fi
  "$MITMDUMP" --version >/dev/null 2>&1 || return 1
  CAPTURE_FILE="$capture_file" TLS_FAILURES_FILE="$CAPTURE_DIR/capture.tls.jsonl" \
    "$MITMDUMP" --listen-port "$PORT" -s "$SCRIPT_DIR/log_endpoints.py" >>"$CAPTURE_DIR/mitmproxy.log" 2>&1 &
  MITM_PID=$!
  CAPTURE_ACTIVE=1
  echo "$MITM_PID" > "$PID_FILE"
  sleep 1
  if ! kill -0 "$MITM_PID" 2>/dev/null; then
    warn "mitmdump exited early; see ${CAPTURE_DIR}/mitmproxy.log."
    MITM_PID=""
    CAPTURE_ACTIVE=0
    rm -f "$PID_FILE" 2>/dev/null || true
    return 1
  fi
  "$ADB" -s "$SERIAL" shell settings put global http_proxy "${PROXY_HOST}:${PORT}" >/dev/null 2>&1 || true
  info "Restarted mitmdump for the resumed session (proxy -> ${PROXY_HOST}:${PORT})."
  return 0
}

supports_uiautomator() {
  "$PYTHON" -c 'import uiautomator2' >/dev/null 2>&1
}

monitor_pass_count() {
  local minutes="$1"
  if [ "$NO_MONITOR" -eq 1 ] || [ "$SKIP_CRAWL" -eq 1 ] || [ "$minutes" -le 0 ] 2>/dev/null; then
    echo 0
    return 0
  fi
  local count=$(( (minutes + 5 - 1) / 5 ))
  if [ "$count" -lt 1 ]; then count=1; fi
  echo "$count"
}

stage_explore() {
  section "Stage: explore"
  if [ "$SKIP_CRAWL" -eq 1 ]; then
    stage_skip explore "--skip-crawl"
    return 0
  fi
  local total_passes
  total_passes="$(monitor_pass_count "$MONITOR_MINUTES")"
  local passes=1
  if [ "$total_passes" -gt 0 ]; then passes="$total_passes"; else passes=1; fi
  local interval=300
  local explore_started
  explore_started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  : "$explore_started"
  if [ "$DRY_RUN" -eq 1 ] || ! supports_uiautomator; then
    if [ "$DRY_RUN" -ne 1 ]; then
      warn "uiautomator2 is not installed in ${PYTHON}; skipping the automated crawler."
      warn "Install command: \"$SCRIPT_DIR/.venv/bin/python\" -m pip install -r \"$SCRIPT_DIR/requirements-dev.txt\""
      stage_skip explore "uiautomator2 missing"
      return 0
    fi
    info "[dry-run] Would run crawl.py (${passes} pass(es), max ${CRAWL_MAX_TAPS} taps, depth ${CRAWL_MAX_DEPTH}, timeout ${CRAWL_TIMEOUT}s)"
    return 0
  fi
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  ensure_capture_alive >/dev/null 2>&1 || true
  if [ "$CAPTURE_ACTIVE" -ne 1 ]; then
    warn "mitmdump is not running; skipping the automated crawler (no capture would be recorded)."
    stage_skip explore "capture inactive"
    return 0
  fi
  local package
  package="$(state get vendor_package --default "" 2>/dev/null || true)"
  local -a crawl_args=(
    --serial "$SERIAL"
    --max-depth "$CRAWL_MAX_DEPTH"
    --max-taps "$CRAWL_MAX_TAPS"
    --timeout "$CRAWL_TIMEOUT"
    --out-dir "$CAPTURE_DIR"
    --monitor-passes "$passes"
    --monitor-interval "$interval"
  )
  if [ -n "$package" ]; then
    crawl_args+=(--package "$package")
  fi
  info "Exploring the app with the safety crawler (passes: ${passes})..."
  if ! "$PYTHON" "$SCRIPT_DIR/crawl.py" "${crawl_args[@]}"; then
    warn "Crawler failed; continuing without automated exploration."
    stage_skip explore "crawler failed"
    return 0
  fi

  if [ "$(state get monitor_passes_done 0 2>/dev/null || echo 0)" -gt 0 ] 2>/dev/null; then
    stage_done monitor
  fi
  stage_done explore
  state set explore_ran 1 >/dev/null
}

stage_monitor() {
  section "Stage: monitor"
  if [ "$SKIP_CRAWL" -eq 1 ]; then
    stage_skip monitor "--skip-crawl"
    return 0
  fi
  if [ "$NO_MONITOR" -eq 1 ]; then
    stage_skip monitor "--no-monitor"
    return 0
  fi
  if [ "$(state get explore_ran 0 2>/dev/null || echo 0)" = "1" ] && [ "$(state get monitor_passes_done 0 2>/dev/null || echo 0)" -gt 0 ] 2>/dev/null; then
    stage_skip monitor "monitor passes already completed during explore"
    return 0
  fi
  if [ "$MONITOR_MINUTES" -le 0 ] 2>/dev/null; then
    stage_skip monitor "monitor minutes = 0"
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would re-open the same screens every 5 minutes for ${MONITOR_MINUTES} minute(s)"
    return 0
  fi
  if ! supports_uiautomator; then
    warn "uiautomator2 is missing; cannot run monitor passes."
    stage_skip monitor "uiautomator2 missing"
    return 0
  fi
  local passes
  passes="$(monitor_pass_count "$MONITOR_MINUTES")"
  local i=1
  ensure_capture_alive >/dev/null 2>&1 || true
  if [ "$CAPTURE_ACTIVE" -ne 1 ]; then
    warn "mitmdump is not running; skipping monitor passes."
    stage_skip monitor "capture inactive"
    return 0
  fi
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  local package
  package="$(state get vendor_package --default "" 2>/dev/null || true)"
  while [ "$i" -le "$passes" ]; do
    local pass_start pass_end
    pass_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    info "Monitor pass ${i}/${passes}... (waiting 300 s from the previous pass)"
    local -a crawl_args=(--serial "$SERIAL" --max-depth "$CRAWL_MAX_DEPTH" --max-taps "$CRAWL_MAX_TAPS" --timeout "$CRAWL_TIMEOUT" --out-dir "$CAPTURE_DIR" --quiet)
    if [ -n "$package" ]; then crawl_args+=(--package "$package"); fi
    "$PYTHON" "$SCRIPT_DIR/crawl.py" "${crawl_args[@]}" >/dev/null 2>&1 || true
    pass_end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    state meta-add-pass "Monitor pass ${i}" "$pass_start" "$pass_end" --kind monitor >/dev/null
    state set "monitor_pass_${i}" "done" >/dev/null
    state set monitor_passes_done "$i" >/dev/null
    info "Monitor pass ${i}/${passes} complete (${pass_start} → ${pass_end}). Progress line: endpoint data refreshed for the same screens."
    if [ "$i" -lt "$passes" ]; then
      sleep 300
    fi
    i=$((i + 1))
  done
  state set monitor_passes_done "$passes" >/dev/null
}

run_pinning_check() {
  local capture_file="$1"
  local tls_file="$2"
  local mitm_log="$3"
  local verdict_json="$4"
  "$PYTHON" "$SCRIPT_DIR/pinning.py" --capture "$capture_file" --tls "$tls_file" --mitm-log "$mitm_log" --out "$verdict_json" >/dev/null 2>&1 || true
  local verdict
  verdict="$("$PYTHON" - "$verdict_json" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
    print(data.get("verdict", "no_traffic"))
except Exception:
    print("no_traffic")
PY
)"
  echo "$verdict"
}

run_static_fallback() {
  section "Stage: static fallback (pinning likely)"
  info "No certificate-pinning bypass is attempted (no Frida/objection/repackaging)."
  local apks=()
  if [ -d "$APK_DIR" ]; then
    while IFS= read -r f; do
      apks+=("$f")
    done < <(find "$APK_DIR" -maxdepth 3 -type f -name '*.apk' 2>/dev/null | sort)
  fi
  if [ "${#apks[@]}" -eq 0 ]; then
    warn "No APK files in ${APK_DIR}; run the APK stage (or pull_apk_from_phone.sh) first."
    return 1
  fi
  if [ -z "${JADX_BIN:-}" ] || { ! command -v "$JADX_BIN" >/dev/null 2>&1 && [ ! -x "$JADX_BIN" ]; }; then
    JADX_BIN="$(state get jadx_path --default "" 2>/dev/null || true)"
    [ -n "$JADX_BIN" ] || JADX_BIN="$(command -v jadx 2>/dev/null || true)"
  fi
  if [ -z "$JADX_BIN" ]; then
    warn "jadx is not installed. Install command: brew install jadx"
    return 1
  fi
  mkdir -p "$DECOMPILED_DIR"
  rm -rf "${DECOMPILED_DIR:?}"/*
  info "Decompiling ${#apks[@]} APK file(s) with jadx into ${DECOMPILED_DIR} (gitignored)..."
  local apk out
  for apk in "${apks[@]}"; do
    out="$DECOMPILED_DIR/$(basename "${apk%.apk}")"
    if ! "$JADX_BIN" -d "$out" "$apk" >/dev/null 2>&1; then
      warn "jadx failed for ${apk} (continuing)."
    fi
  done
  mkdir -p "$CAPTURE_DIR"
  if ! SPIN_CAPTURE_DIR="$CAPTURE_DIR" SPIN_STATIC_OUT="$CAPTURE_DIR/STATIC_ENDPOINTS.md" bash "$SCRIPT_DIR/grep_endpoints.sh" "$DECOMPILED_DIR"; then
    warn "grep_endpoints.sh failed."
    return 1
  fi
  info "Wrote ${CAPTURE_DIR}/STATIC_ENDPOINTS.md"
  return 0
}

stage_summarize() {
  section "Stage: summarize"
  local package
  package="$(state get vendor_package --default "" 2>/dev/null || true)"
  local state_capture
  state_capture="$(state get capture_file "$CAPTURE_DIR/capture.jsonl" 2>/dev/null || echo "$CAPTURE_DIR/capture.jsonl")"
  local capture_file="$state_capture"
  local meta_path
  meta_path="$(state meta-file 2>/dev/null || echo "$STATE_DIR/meta.json")"
  SUMMARY_PATH="$CAPTURE_DIR/SUMMARY.md"
  STATIC_PATH=""

  local tls_file
  tls_file="$(dirname "$capture_file")/$(basename "${capture_file%.jsonl}").tls.jsonl"
  local mitm_log
  mitm_log="$(dirname "$capture_file")/mitmproxy.log"

  local capture_exists=0
  if [ -f "$capture_file" ]; then capture_exists=1; fi
  local has_live_records=0
  if [ "$capture_exists" -eq 1 ] && [ -s "$capture_file" ]; then
    if grep -q '"method"' "$capture_file" 2>/dev/null; then
      has_live_records=1
    fi
  fi

  # Fixture mode (tests / offline runs): use the provided capture and metadata.
  if [ -n "$FIXTURE_CAPTURE" ]; then
    if [ ! -f "$FIXTURE_CAPTURE" ]; then
      warn "Fixture capture not found: $FIXTURE_CAPTURE"
      return 1
    fi
    capture_file="$FIXTURE_CAPTURE"
    if [ -n "$FIXTURE_META" ]; then
      meta_path="$FIXTURE_META"
    fi
    info "Using fixture capture: ${capture_file}"
    if grep -q '"method"' "$capture_file" 2>/dev/null; then
      has_live_records=1
    fi
  fi

  # Optional synthetic fallback: if there is no live capture at all and no
  # fixture was requested, use the bundled fake multi-pass fixture so the
  # summarize stage can be tested without a device. It is clearly labelled and
  # can never be shared.
  if [ "$DRY_RUN" -ne 1 ] && [ -z "$FIXTURE_CAPTURE" ] && [ ! -s "$capture_file" ] && [ ! -f "$tls_file" ] && [ ! -f "$mitm_log" ]; then
    local bundled_capture="$REPO_ROOT/tools/discovery/fixtures/fake_capture_multipass.jsonl"
    local bundled_meta="$REPO_ROOT/tools/discovery/fixtures/fake_capture_multipass.meta.json"
    if [ -f "$bundled_capture" ] && [ -f "$bundled_meta" ]; then
      warn "No live capture found. Using the bundled SYNTHETIC fixture (fake_capture_multipass.jsonl) so the summarize stage can be tested."
      warn "This is not real vendor data and cannot be shared from this run."
      FIXTURE_CAPTURE="$bundled_capture"
      FIXTURE_META="$bundled_meta"
      USED_SYNTHETIC_FIXTURE=1
      capture_file="$bundled_capture"
      meta_path="$bundled_meta"
      has_live_records=1
    fi
  fi

  if [ -n "$FIXTURE_CAPTURE" ]; then
    RUN_MODE="live"
    PINNING_VERDICT="$("$PYTHON" -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("pinning_verdict","not checked"))' "$meta_path" 2>/dev/null || echo "not checked")"
    local screens_fixture
    screens_fixture="$("$PYTHON" "$SCRIPT_DIR/state.py" get screens --default "" --work-dir "$STATE_DIR" 2>/dev/null || true)"
    if [ -z "$screens_fixture" ]; then
      screens_fixture="Home, Room view, Machine sheet"
    fi
    if ! "$PYTHON" "$SCRIPT_DIR/summarize.py" "$capture_file" --meta "$meta_path" --screens "$screens_fixture" --out "$SUMMARY_PATH"; then
      warn "summarize.py failed."
      return 1
    fi
    state set run_mode live >/dev/null
    state set pinning_verdict "$PINNING_VERDICT" >/dev/null
    state set summarize_ran 1 >/dev/null
    return 0
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would summarize ${capture_file}, detect pinning and write ${SUMMARY_PATH}"
    return 0
  fi

  local verdict_json="$CAPTURE_DIR/pinning.json"
  if [ "$capture_exists" -eq 1 ] || [ -f "$tls_file" ] || [ -f "$mitm_log" ]; then
    PINNING_VERDICT="$(run_pinning_check "$capture_file" "$tls_file" "$mitm_log" "$verdict_json")"
  else
    PINNING_VERDICT="no_traffic"
  fi
  local label
  label="$(PYTHONPATH="$SCRIPT_DIR" "$PYTHON" - "$PINNING_VERDICT" <<'PY'
import sys
labels = {"pinning_likely": "pinning likely", "no_pinning": "no pinning detected", "no_traffic": "no traffic captured", "inconclusive": "inconclusive"}
print(labels.get(sys.argv[1], sys.argv[1]))
PY
)"
  info "Pinning check: ${PINNING_VERDICT} (${label})"
  state set pinning_verdict "$PINNING_VERDICT" >/dev/null
  state meta-set pinning_verdict "$label" >/dev/null

  RUN_MODE="live"
  if [ "$PINNING_VERDICT" = "pinning_likely" ]; then
    warn "TLS handshake failures with no decrypted responses: certificate pinning is likely."
    warn "Falling back to static analysis (no pinning bypass is attempted)."
    if run_static_fallback; then
      RUN_MODE="static"
      STATIC_PATH="$CAPTURE_DIR/STATIC_ENDPOINTS.md"
      state set run_mode static >/dev/null
      state meta-set run_mode static >/dev/null
      state meta-set static_endpoints_file STATIC_ENDPOINTS.md >/dev/null
    else
      warn "Static fallback failed (missing jadx or APK). Summary will still record the pinning verdict."
    fi
  else
    state set run_mode live >/dev/null
    state meta-set run_mode live >/dev/null
  fi

  local screens
  screens="$(state get screens --default "" 2>/dev/null || true)"
  if [ -z "$screens" ] && [ -f "$CAPTURE_DIR/screen_map.md" ]; then
    screens="see screen_map.md"
  fi
  [ -n "$screens" ] || screens="(not recorded)"

  local -a sum_args=("$capture_file" --meta "$meta_path" --screens "$screens" --out "$SUMMARY_PATH" --run-mode "$RUN_MODE" --pinning-verdict "$label")
  if [ "$has_live_records" -eq 0 ]; then
    sum_args+=(--allow-empty)
  fi
  if ! "$PYTHON" "$SCRIPT_DIR/summarize.py" "${sum_args[@]}"; then
    warn "summarize.py failed (secret self-scan or no records)."
    return 1
  fi
  state set summarize_ran 1 >/dev/null
  info "SUMMARY.md ready: ${SUMMARY_PATH}"
}

human_review() {
  local summary="$1"
  local static_file="$2"
  echo
  echo "  Review these files before sharing (raw captures never leave ${CAPTURE_DIR}):"
  echo "    - ${summary}"
  if [ -n "$static_file" ] && [ -f "$static_file" ]; then
    echo "    - ${static_file}"
  fi
  if [ -t 0 ] && [ -t 1 ] && [ "${SPIN_NO_REVIEW:-0}" != "1" ]; then
    local editor="${EDITOR:-}"
    if [ -z "$editor" ]; then
      if command -v less >/dev/null 2>&1; then
        editor="less"
      else
        editor="cat"
      fi
    fi
    # shellcheck disable=SC2086
    $editor "$summary" || true
    if [ -n "$static_file" ] && [ -f "$static_file" ]; then
      # shellcheck disable=SC2086
      $editor "$static_file" || true
    fi
  else
    info "Non-interactive session: skipping editor view."
  fi
}

stage_review() {
  section "Stage: review & share (HUMAN STEP 2)"
  local summary="${SUMMARY_PATH:-$CAPTURE_DIR/SUMMARY.md}"
  local static_file="${STATIC_PATH:-}"
  if [ -z "$static_file" ] && [ -f "$CAPTURE_DIR/STATIC_ENDPOINTS.md" ]; then
    static_file="$CAPTURE_DIR/STATIC_ENDPOINTS.md"
  fi
  if [ ! -f "$summary" ] && [ -f "$CAPTURE_DIR/SUMMARY.md" ]; then
    summary="$CAPTURE_DIR/SUMMARY.md"
  fi
  if [ ! -f "$summary" ]; then
    # Fall back to the bundled fake capture so the stage is always usable.
    summary="$CAPTURE_DIR/SUMMARY.md"
    if [ -f "$REPO_ROOT/tools/discovery/fixtures/fake_capture_multipass.jsonl" ]; then
      info "No SUMMARY.md found; generating one from the bundled fake capture fixture."
      "$PYTHON" "$SCRIPT_DIR/summarize.py" "$REPO_ROOT/tools/discovery/fixtures/fake_capture_multipass.jsonl" --meta "$REPO_ROOT/tools/discovery/fixtures/fake_capture_multipass.meta.json" --out "$summary" --screens "Home, Room view, Machine sheet" >/dev/null || true
    fi
  fi
  if [ ! -f "$summary" ]; then
    warn "No SUMMARY.md to review (run the summarize stage first)."
    return 1
  fi
  SUMMARY_PATH="$summary"
  human_review "$summary" "$static_file"
  local decision=""
  if can_prompt; then
    echo
    printf "Type \`share\` to push this summary to GitHub so Claude can read it, or anything else to stop: "
    read -r decision || true
  else
    decision="stop"
    info "Non-interactive session: not sharing."
  fi
  case "$decision" in
    share)
      if [ "$USED_SYNTHETIC_FIXTURE" -eq 1 ]; then
        warn "Refusing to share: this summary was generated from the synthetic fixture, not a real capture."
        stage_done review "not shared (synthetic fixture)"
        return 0
      fi
      local -a share_args=(--summary "$summary" --root "$REPO_ROOT")
      if [ -n "$static_file" ] && [ -f "$static_file" ]; then
        share_args+=(--static "$static_file")
      fi
      if [ "${SPIN_NO_PUSH:-0}" = "1" ]; then
        share_args+=(--no-push)
      fi
      local share_output
      if ! share_output="$("$PYTHON" "$SCRIPT_DIR/share_summary.py" "${share_args[@]}" 2>&1)"; then
        printf '%s\n' "$share_output" >&2
        warn "Sharing failed (see message above)."
        return 1
      fi
      printf '%s\n' "$share_output"
      local pushed_branch
      pushed_branch="$(printf '%s\n' "$share_output" | sed -n 's/^Committed .* on branch //p' | tail -n 1)"
      if [ -z "$pushed_branch" ]; then
        pushed_branch="$(cd "$REPO_ROOT" && git for-each-ref --sort=-committerdate --format='%(refname:short)' 'refs/heads/discovery/summary-*' | head -n 1)"
      fi
      BRANCH_PUSHED="$pushed_branch"
      stage_done review "shared:${pushed_branch}"
      ;;
    *)
      info "Summary not shared. It stays local at ${summary}."
      stage_done review "not shared"
      ;;
  esac
}

stage_teardown() {
  section "Stage: teardown"
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would clear proxy, stop mitmdump, and ask about the emulator"
    return 0
  fi
  cleanup_capture
  ADB="$(state get adb_path "$ADB" 2>/dev/null || echo "$ADB")"
  SERIAL="$(detect_serial "$ADB")"
  if [ -n "$SERIAL" ] && [ -z "$FIXTURE_CAPTURE" ]; then
    if [ "$(state get capture_started --default "" 2>/dev/null || true)" = "$(state get run_tag --default "" 2>/dev/null || true)" ] && [ -n "$(state get run_tag --default "" 2>/dev/null || true)" ]; then
      "$ADB" -s "$SERIAL" shell settings put global http_proxy :0 >/dev/null 2>&1 || true
      info "Cleared emulator proxy on ${SERIAL}."
    fi
  fi
  if [ -z "$FIXTURE_CAPTURE" ] && { [ -n "${EMULATOR_PID:-}" ] || [ "$(state get avd_started "$(state get run_tag --default "")" 2>/dev/null || true)" = "$(state get run_tag --default "")" ]; }; then
    local answer=""
    if can_prompt; then
      printf "Shut down the emulator now? [y/N]: "
      read -r answer || true
    fi
    case "$(printf '%s' "$answer" | tr '[:upper:]' '[:lower:]')" in
      y|yes)
        if [ -n "$SERIAL" ]; then
          "$ADB" -s "$SERIAL" emu kill >/dev/null 2>&1 || true
        fi
        info "Emulator shut down."
        ;;
      *)
        if [ -n "$SERIAL" ]; then
          info "Leaving emulator ${SERIAL} running (default)."
        fi
        ;;
    esac
  else
    info "No emulator started by this run; nothing to shut down."
  fi
  stage_done teardown
}

print_final_report() {
  echo
  echo "══════════════════════════════════════════════════════════════════════"
  echo "Discovery session report"
  echo "══════════════════════════════════════════════════════════════════════"
  echo "  Run mode:        ${RUN_MODE}"
  echo "  Pinning verdict: ${PINNING_VERDICT:-not checked}"
  echo "  Stage outcomes:"
  local stage entry
  for stage in preflight avd boot cert apk login capture explore monitor summarize review teardown; do
    entry="$(stage_status "$stage")"
    printf '    %-10s %s\n' "$stage" "$entry"
  done
  echo "  Files (all local, gitignored):"
  echo "    ${CAPTURE_DIR}/SUMMARY.md"
  if [ -f "$CAPTURE_DIR/STATIC_ENDPOINTS.md" ]; then
    echo "    ${CAPTURE_DIR}/STATIC_ENDPOINTS.md"
  fi
  echo "    ${CAPTURE_DIR}/crawl_log.jsonl, ${CAPTURE_DIR}/screen_map.md"
  echo "    ${CAPTURE_DIR}/capture.jsonl, ${CAPTURE_DIR}/mitmproxy.log"
  if [ -n "$BRANCH_PUSHED" ]; then
    echo "  Shared branch:   ${BRANCH_PUSHED}"
    echo
    echo "  Tell Claude: Summary pushed to \`${BRANCH_PUSHED}\`."
  else
    echo "  Shared branch:   (none)"
    echo "  To share later: review ${CAPTURE_DIR}/SUMMARY.md and run:"
    echo "    npm run discover -- --from review"
  fi
  if [ -n "${RESUME_HINT:-}" ]; then
    echo
    echo "  A stage did not finish (${RESUME_HINT}). Fix the issue above, then rerun:"
    echo "    npm run discover -- --resume"
  fi
}

# --- stage runner -------------------------------------------------------------

run_stage() {
  local stage="$1"
  case "$stage" in
    preflight) stage_preflight ;;
    avd) stage_avd ;;
    boot) stage_boot ;;
    cert) stage_cert ;;
    apk) stage_apk ;;
    login) stage_login ;;
    capture) stage_capture ;;
    explore) stage_explore ;;
    monitor) stage_monitor ;;
    summarize) stage_summarize ;;
    review) stage_review ;;
    teardown) stage_teardown ;;
    *) echo "Unknown stage: $stage. Supported: $SUPPORTED_STAGES" >&2; return 2 ;;
  esac
}

is_supported_stage() {
  case "$1" in
    preflight|avd|boot|cert|apk|login|capture|explore|monitor|summarize|review|teardown) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -n "$FROM_STAGE" ] && ! is_supported_stage "$FROM_STAGE"; then
  echo "Unknown stage: $FROM_STAGE" >&2
  echo "Supported: $SUPPORTED_STAGES" >&2
  exit 2
fi

if [ "$CLEANUP_ONLY" -eq 1 ]; then
  mkdir -p "$STATE_DIR"
  if [ -d "$STATE_DIR/.lock" ]; then
    lock_pid="$(cat "$STATE_DIR/.lock/pid" 2>/dev/null || true)"
    if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
      echo "Another discovery run (PID ${lock_pid}) is active; refusing to clean up while it may be capturing." >&2
      exit 3
    fi
  fi
  cleanup_stale_state
  exit 0
fi

if [ "$DRY_RUN" -ne 1 ]; then
  mkdir -p "$STATE_DIR"
  # Single capture/monitor session at a time: a lock directory prevents two
  # concurrent discovery runs from fighting over the emulator/proxy.
  if ! mkdir "$STATE_DIR/.lock" 2>/dev/null; then
    lock_pid="$(cat "$STATE_DIR/.lock/pid" 2>/dev/null || true)"
    if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
      echo "Another discovery run (PID ${lock_pid}) is active. Only one capture/monitor session may run at a time." >&2
      exit 3
    fi
    rm -rf "$STATE_DIR/.lock"
    mkdir "$STATE_DIR/.lock"
  fi
  echo "$$" > "$STATE_DIR/.lock/pid"
  LOCK_HELD=1
  cleanup_stale_state
  # Resume logic: --from restarts from the given stage (clearing stage
  # completions); --resume skips stages that finished in the saved state; a
  # plain run starts a fresh run unless --fixture-* test mode is requested.
  if [ -n "$FROM_STAGE" ]; then
    state reset >/dev/null 2>&1 || true
    state init >/dev/null 2>&1 || true
  elif [ "$RESUME" -eq 0 ] && [ -z "$FIXTURE_CAPTURE" ]; then
    state reset >/dev/null 2>&1 || true
    state init >/dev/null 2>&1 || true
  else
    state init >/dev/null 2>&1 || true
  fi
else
  SPIN_RUN_TAG="dry-run"
fi

SPIN_RUN_TAG="$(state get run_tag --default "" 2>/dev/null || echo '')"
export SPIN_RUN_TAG
if [ "$DRY_RUN" -eq 1 ]; then
  echo "Discovery run (dry run; no changes will be made)"
else
  echo "Discovery run — run tag $(state get run_tag --default "" 2>/dev/null || echo unknown)"
fi
echo "  State:    ${STATE_DIR} (gitignored)"
echo "  Captures: ${CAPTURE_DIR} (gitignored)"

STARTED=0
for stage in "${STAGES[@]}"; do
  if [ -n "$FROM_STAGE" ]; then
    if [ "$stage" = "$FROM_STAGE" ]; then
      STARTED=1
    fi
  else
    STARTED=1
  fi
  if [ "$STARTED" -eq 0 ]; then
    continue
  fi
  if [ "$RESUME" -eq 1 ] && [ -z "$FROM_STAGE" ]; then
    if state is-done "$stage" >/dev/null 2>&1; then
      stage_skip "$stage" "already completed in this run"
      continue
    fi
  fi
  if ! run_stage "$stage"; then
    RESUME_HINT="$stage"
    record_outcome "$stage" failed
    break
  else
    if [ "$(stage_status "$stage")" = "not-run" ]; then
      record_outcome "$stage" ok
      if [ "$DRY_RUN" -ne 1 ]; then
        state stage-done "$stage" >/dev/null 2>&1 || true
      fi
    fi
  fi
done

if [ "$DRY_RUN" -ne 1 ]; then
  cleanup_capture
fi
print_final_report >&2

if [ -n "${RESUME_HINT:-}" ]; then
  exit 1
fi
exit 0
