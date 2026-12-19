#!/usr/bin/env bash
# Responsibility: run mitmdump with the redacting log_endpoints.py addon, then
# on Ctrl-C (or normal exit) collect the visited screens and run summarize.py
# on the capture file. Never logs payment/add-funds traffic.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CAPTURE_DIR="${SPIN_CAPTURE_DIR:-$SCRIPT_DIR/captures}"
PROXY_PORT="${SPIN_PROXY_PORT:-8080}"
mkdir -p "$CAPTURE_DIR"
CAPTURE_FILE="${CAPTURE_FILE:-$CAPTURE_DIR/capture-$(date +%Y%m%d-%H%M%S).jsonl}"
export CAPTURE_FILE
MITM_LOG="$CAPTURE_DIR/mitmproxy.log"

usage() {
  cat <<EOF
Usage: tools/discovery/capture.sh

Runs mitmdump with the redacting logger on port ${PROXY_PORT}. Use the laundry
app on your emulator, then press Ctrl-C to stop and generate
${CAPTURE_DIR}/SUMMARY.md.

Environment overrides:
  SPIN_PROXY_PORT   proxy listen port (default 8080)
  SPIN_CAPTURE_DIR  where captures are written (default tools/discovery/captures)
  CAPTURE_FILE      exact JSONL output path
  SPIN_SCREENS      screens visited (skips the interactive prompt)
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

if ! command -v mitmdump >/dev/null 2>&1; then
  echo "mitmdump not found. Install it with 'brew install mitmproxy' or activate" >&2
  echo "the tools/discovery/.venv environment (pip install -r requirements.txt)." >&2
  exit 1
fi

MITM_PID=""
FINISHED=0

finish() {
  if [ "$FINISHED" -eq 1 ]; then
    return 0
  fi
  FINISHED=1
  trap - INT TERM
  echo
  if [ ! -s "$CAPTURE_FILE" ]; then
    echo "No traffic captured in $CAPTURE_FILE."
    echo "Check that the emulator proxy is set (tools/discovery/setup_emulator.sh),"
    echo "that the laundry app is open, and see $MITM_LOG."
    return 0
  fi
  local screens="${SPIN_SCREENS:-}"
  if [ -z "$screens" ] && [ -t 0 ]; then
    printf "Which interactive screens did you visit? (e.g. Home, Room list, Machine sheet): "
    read -r screens || true
  fi
  screens="${screens:-(not recorded)}"
  set +e
  python3 "$SCRIPT_DIR/summarize.py" "$CAPTURE_FILE" --screens "$screens" --out "$CAPTURE_DIR/SUMMARY.md"
  local rc=$?
  set -e
  return "$rc"
}

on_signal() {
  echo
  echo "Stopping capture..."
  if [ -n "$MITM_PID" ] && kill -0 "$MITM_PID" 2>/dev/null; then
    kill -INT "$MITM_PID" 2>/dev/null || true
    wait "$MITM_PID" 2>/dev/null || true
  fi
  MITM_PID=""
  set +e
  finish
  local rc=$?
  set -e
  exit "$rc"
}

trap on_signal INT TERM

echo "Spin discovery capture"
echo "  Proxy:   listening on port ${PROXY_PORT} (emulator proxy -> 10.0.2.2:${PROXY_PORT})"
echo "  Capture: ${CAPTURE_FILE}"
echo "  Log:     ${MITM_LOG}"
echo "Use the laundry app on the emulator (browse lists, rooms, machine details)."
echo "Do NOT open payments / add funds / checkout or enter credentials."
echo "Press Ctrl-C to stop and generate captures/SUMMARY.md."
echo

mitmdump --listen-port "$PROXY_PORT" -s "$SCRIPT_DIR/log_endpoints.py" >"$MITM_LOG" 2>&1 &
MITM_PID=$!
set +e
wait "$MITM_PID"
MITM_STATUS=$?
set -e
MITM_PID=""
echo "mitmdump exited (status ${MITM_STATUS})."
finish
