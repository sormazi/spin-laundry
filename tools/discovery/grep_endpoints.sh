#!/usr/bin/env bash
# Responsibility: fallback static endpoint discovery — decompile an APK with
# jadx (or scan an existing jadx output directory) and extract URL / path
# string literals into captures/STATIC_ENDPOINTS.md for manual review.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CAPTURE_DIR="${SPIN_CAPTURE_DIR:-$SCRIPT_DIR/captures}"
OUT="${SPIN_STATIC_OUT:-$CAPTURE_DIR/STATIC_ENDPOINTS.md}"

usage() {
  cat <<EOF
Usage: tools/discovery/grep_endpoints.sh <app.apk | jadx-output-dir>

Decompiles the APK with jadx (brew install jadx) or scans an existing jadx
output directory, then writes endpoint-like strings to:
  ${CAPTURE_DIR}/STATIC_ENDPOINTS.md

This is a heuristic fallback for when certificate pinning blocks capture.
The output is noisy and may miss dynamically built URLs. Only inspect APKs
you are authorized to analyze.

Environment overrides: SPIN_CAPTURE_DIR, SPIN_STATIC_OUT.
EOF
}

INPUT="${1:-}"
if [ -z "$INPUT" ] || [ "$INPUT" = "-h" ] || [ "$INPUT" = "--help" ]; then
  usage
  [ -n "$INPUT" ] && exit 0
  exit 1
fi

mkdir -p "$CAPTURE_DIR"
TMP_DIR=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

if [ -d "$INPUT" ]; then
  SOURCE_DIR="$INPUT"
  SOURCE_LABEL="$INPUT"
else
  if [ ! -f "$INPUT" ]; then
    echo "Input not found: $INPUT" >&2
    exit 1
  fi
  if ! command -v jadx >/dev/null 2>&1; then
    echo "jadx not found. Install it with 'brew install jadx', then rerun." >&2
    exit 1
  fi
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/spin-jadx.XXXXXX")"
  echo "Decompiling ${INPUT} with jadx (this can take a minute)..."
  if ! jadx -d "$TMP_DIR" "$INPUT" >/dev/null 2>&1; then
    echo "jadx failed to decompile ${INPUT}. Try extracting the APK and pass the output directory." >&2
    exit 1
  fi
  SOURCE_DIR="$TMP_DIR"
  SOURCE_LABEL="$INPUT"
fi

python3 - "$SOURCE_DIR" "$SOURCE_LABEL" "$OUT" <<'PY'
"""Extract endpoint-like string literals from decompiled app sources."""
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

source_dir = Path(sys.argv[1])
source_label = sys.argv[2]
out_path = Path(sys.argv[3])

EXTS = {
    ".java", ".kt", ".kts", ".xml", ".json", ".txt", ".properties",
    ".smali", ".graphql", ".proto",
}
MAX_BYTES = 5 * 1024 * 1024

NOISE_HOST_PARTS = (
    "schemas.android.com", "www.w3.org", "w3.org", "apache.org/licenses",
    "xmlpull", "java.sun.com", "json-schema.org", "developer.android.com",
    "play.google.com", "android.googlesource.com", "github.com/square",
    "github.com/google", "oss/licenses", "creativecommons.org",
)
NOISE_PATH_PREFIXES = (
    "/system/", "/proc/", "/dev/", "/data/", "/sdcard/", "/mnt/", "/etc/",
    "/vendor/", "/apex/", "/storage/", "/android", "/meta-inf", "/assets/",
    "/res/", "/lib/", "/usr/", "/tmp/", "/var/", "/schemas/",
)
ASSET_SUFFIX_RE = re.compile(
    r"\.(png|jpe?g|gif|svg|webp|css|js|woff2?|ttf|eot|ico|mp4|mp3|html?)$", re.I
)
URL_RE = re.compile(r"https?://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+")
QUOTED_RE = re.compile(r'"([^"\\\n]{2,300})"|\'([^\'\\\n]{2,300})\'')
HOST_LITERAL_RE = re.compile(
    r"^(?:[a-z0-9-]+\.)+(?:com|net|org|io|app|co|us|dev|cloud|ai|edu|example)$", re.I
)


def is_noise_host(host: str) -> bool:
    lowered = host.lower()
    return any(part in lowered for part in NOISE_HOST_PARTS)


def sanitize_url(raw: str) -> str:
    raw = raw.rstrip(".,;:)]}\"'")
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    if not parts.netloc:
        return raw
    query = ""
    if parts.query:
        keys = [name for name, _ in parse_qsl(parts.query, keep_blank_values=True)]
        if keys:
            query = "?" + "&".join(f"{name}=[REDACTED]" for name in keys)
    return f"{parts.scheme}://{parts.netloc}{parts.path}{query}"


def is_path_candidate(value: str) -> bool:
    if not value or len(value) < 3 or len(value) > 200:
        return False
    if any(ch.isspace() for ch in value):
        return False
    if not re.fullmatch(r"[A-Za-z0-9_\-./{}:$~%]+", value):
        return False
    lowered = value.lower()
    if lowered in ("//", "/"):
        return False
    if any(lowered.startswith(prefix) for prefix in NOISE_PATH_PREFIXES):
        return False
    if ASSET_SUFFIX_RE.search(lowered):
        return False
    if lowered.endswith((".class", ".java", ".kt", ".so", ".dex", ".jar", ".apk")):
        return False
    if value.startswith("/"):
        return True
    return bool(re.match(r"^(?:api|v\d+|rest|graphql)(?:/|$)", value))


files_scanned = 0
url_counts = Counter()
url_sources = defaultdict(list)
host_counts = Counter()
host_example = {}
host_literal_counts = Counter()
path_counts = Counter()
path_sources = defaultdict(list)


def remember_source(bucket, key, label):
    entries = bucket[key]
    if label not in entries and len(entries) < 2:
        entries.append(label)


for path in sorted(source_dir.rglob("*")):
    if not path.is_file():
        continue
    if path.suffix.lower() not in EXTS:
        continue
    try:
        if path.stat().st_size > MAX_BYTES:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        continue
    files_scanned += 1
    try:
        relative = str(path.relative_to(source_dir))
    except ValueError:
        relative = path.name
    if len(relative) > 80:
        relative = "..." + relative[-77:]
    text = text.replace("\\/", "/")

    for match in URL_RE.finditer(text):
        clean = sanitize_url(match.group(0))
        try:
            host = urlsplit(clean).hostname or ""
        except ValueError:
            continue
        if not host or is_noise_host(host):
            continue
        url_counts[clean] += 1
        remember_source(url_sources, clean, relative)
        host_counts[host] += 1
        host_example.setdefault(host, clean)

    for match in QUOTED_RE.finditer(text):
        value = match.group(1) if match.group(1) is not None else match.group(2)
        if not value:
            continue
        if value.startswith(("http://", "https://")):
            continue
        if value.startswith("/") or re.match(r"^(?:api|v\d+|rest|graphql)/", value):
            if is_path_candidate(value):
                normalized = value
                path_counts[normalized] += 1
                remember_source(path_sources, normalized, relative)
        elif HOST_LITERAL_RE.match(value) and not is_noise_host(value):
            host_literal_counts[value.lower()] += 1


def render_list(title, counts, sources, limit=150):
    lines = [f"## {title} ({len(counts)})", ""]
    if not counts:
        lines.append("_(none found)_")
        lines.append("")
        return lines
    for index, (value, count) in enumerate(counts.most_common()):
        if index >= limit:
            remaining = len(counts) - limit
            lines.append(f"- _...and {remaining} more_")
            break
        source_text = ""
        if value in sources and sources[value]:
            source_text = " — " + ", ".join(f"`{s}`" for s in sources[value])
        lines.append(f"- `{value}` (×{count}){source_text}")
    lines.append("")
    return lines


lines = [
    "# Static endpoint candidates (from decompiled app)",
    "",
    "> Heuristic scan of string literals in decompiled sources. Useful when",
    "> certificate pinning blocks capture, but noisy and possibly incomplete",
    "> (URLs built at runtime or obfuscated are missed). Review manually.",
    "",
    f"- **Source:** `{source_label}`",
    f"- **Files scanned:** {files_scanned}",
    f"- **Generated:** {datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')}",
    f"- **Counts:** {len(host_counts)} hosts, {len(url_counts)} URLs, {len(path_counts)} path literals",
    "",
    "Query-string values are replaced with `[REDACTED]` in this report.",
    "",
]

lines.extend(render_list("Full URLs", url_counts, url_sources))

lines.append(f"## Hosts ({len(host_counts)})")
lines.append("")
if host_counts:
    lines.append("| Host | Occurrences | Example |")
    lines.append("| --- | ---: | --- |")
    for host, count in host_counts.most_common(150):
        lines.append(f"| `{host}` | {count} | `{host_example.get(host, '')}` |")
else:
    lines.append("_(none found)_")
lines.append("")

if host_literal_counts:
    lines.append(f"## Host-like string literals ({len(host_literal_counts)})")
    lines.append("")
    for host, count in host_literal_counts.most_common(100):
        lines.append(f"- `{host}` (×{count})")
    lines.append("")

lines.extend(render_list("Path-like literals", path_counts, path_sources))

out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
print(f"Wrote {out_path}")
print(
    f"Found {len(url_counts)} URLs, {len(host_counts)} hosts, "
    f"{len(path_counts)} path literals across {files_scanned} files."
)
print("Review captures/STATIC_ENDPOINTS.md yourself before sharing.")
PY
