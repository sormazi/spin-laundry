#!/usr/bin/env python3
"""
Responsibility: turn a redacted JSONL capture from log_endpoints.py into a
compact, reviewable captures/SUMMARY.md (unique endpoints with {id} templates,
counts, JSON shapes, highlighted fields, ~1 KB redacted example), refusing to
write if a final secret self-scan finds anything secret-shaped.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qsl

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from log_endpoints import (  # noqa: E402
    BEARER_RE,
    CARD_CANDIDATE_RE,
    EMAIL_RE,
    INTL_PHONE_RE,
    JWT_RE,
    PHONE_RE,
    luhn_valid,
)

DEFAULT_CAPTURE_DIR = SCRIPT_DIR / "captures"
MAX_EXAMPLE_CHARS = 1024
SUCCESS_MESSAGE = "Review captures/SUMMARY.md yourself, then paste it to Claude."


# --- Capture loading --------------------------------------------------------


def load_records(path: Path) -> Tuple[List[Dict[str, Any]], int]:
    """Read JSONL records; returns (records, malformed_line_count)."""
    records: List[Dict[str, Any]] = []
    malformed = 0
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError:
                malformed += 1
                continue
            if isinstance(item, dict):
                records.append(item)
            else:
                malformed += 1
    return records, malformed


def find_latest_capture(directory: Path = DEFAULT_CAPTURE_DIR) -> Optional[Path]:
    candidates = sorted(
        directory.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True
    )
    return candidates[0] if candidates else None


# --- Endpoint templating ----------------------------------------------------

UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
SHORT_ID_RE = re.compile(r"^[A-Za-z]{1,3}[-_]?\d{1,6}$")
VERSION_RE = re.compile(r"^v\d+$", re.I)


def template_segment(segment: str) -> str:
    """Replace id-like path segments (UUIDs, numbers, opaque ids, w1/mch-123)
    with `{id}` so requests to different machines collapse into one endpoint."""
    if not segment:
        return segment
    if UUID_RE.match(segment):
        return "{id}"
    if segment.isdigit():
        return "{id}"
    if VERSION_RE.match(segment):
        return segment
    if re.fullmatch(r"[0-9a-fA-F]{12,}", segment):
        return "{id}"
    if len(segment) >= 16 and (any(ch.isdigit() for ch in segment) or not segment.isalpha()):
        return "{id}"
    if SHORT_ID_RE.match(segment):
        return "{id}"
    if len(segment) >= 4 and any(ch.isdigit() for ch in segment):
        return "{id}"
    return segment


def template_path(path: str) -> str:
    if not path:
        return "/"
    segments = path.split("/")
    return "/".join(template_segment(part) for part in segments) or "/"


# --- JSON shape inference ---------------------------------------------------

HIGHLIGHT_WORDS = {
    "status",
    "state",
    "id",
    "uuid",
    "timestamp",
    "time",
    "date",
    "cycle",
    "minutes",
    "seconds",
    "duration",
    "price",
    "cost",
    "amount",
    "fee",
    "remaining",
    "available",
    "free",
    "busy",
    "occupied",
    "label",
    "type",
}


def _field_tokens(name: str) -> List[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    return [part for part in re.split(r"[^a-z0-9]+", spaced.lower()) if part]


def is_highlight_field(path: str) -> bool:
    cleaned = path.replace("[]", "")
    for part in re.split(r"[.\[\]]+", cleaned):
        for token in _field_tokens(part):
            if token in HIGHLIGHT_WORDS:
                return True
            if len(token) > 2 and (token.endswith("id") or token.endswith("at")):
                return True
    return False


def new_shape() -> Dict[str, Any]:
    return {"types": set(), "fields": {}, "items": None, "examples": []}


def _type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, dict):
        return "object"
    if isinstance(value, list):
        return "array"
    return "unknown"


def _short_example(value: Any) -> str:
    if isinstance(value, str):
        snippet = value if len(value) <= 60 else value[:57] + "..."
        return json.dumps(snippet, ensure_ascii=False)
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def merge_value(shape: Dict[str, Any], value: Any, depth: int = 0) -> None:
    """Merge one example value into an inferred shape (recursive, depth-capped)."""
    if depth > 8:
        return
    kind = _type_name(value)
    shape["types"].add(kind)
    if value is None:
        return
    if isinstance(value, dict):
        for key, item in list(value.items())[:80]:
            child = shape["fields"].setdefault(str(key), new_shape())
            merge_value(child, item, depth + 1)
        return
    if isinstance(value, list):
        if shape["items"] is None:
            shape["items"] = new_shape()
        for item in value[:20]:
            merge_value(shape["items"], item, depth + 1)
        return
    example = _short_example(value)
    if example not in shape["examples"] and len(shape["examples"]) < 4:
        shape["examples"].append(example)


def format_shape_line(path: str, shape: Dict[str, Any]) -> str:
    order = ["object", "array", "string", "number", "boolean", "null", "unknown"]
    types = [item for item in order if item in shape["types"]]
    label = " | ".join(types) if types else "unknown"
    suffix = ""
    if shape["examples"]:
        suffix = " — e.g. " + ", ".join(shape["examples"][:3])
    return f"- `{path}`: {label}{suffix}"


def walk_shape(
    shape: Dict[str, Any],
    path: str,
    lines: List[str],
    highlights: List[Tuple[str, List[str]]],
) -> None:
    if path:
        lines.append(format_shape_line(path, shape))
        if is_highlight_field(path) and shape["examples"]:
            highlights.append((path, list(shape["examples"][:3])))
    for name in sorted(shape["fields"]):
        child = shape["fields"][name]
        child_path = f"{path}.{name}" if path else name
        walk_shape(child, child_path, lines, highlights)
    if shape["items"] is not None:
        item_path = f"{path}[]" if path else "[]"
        walk_shape(shape["items"], item_path, lines, highlights)


def parse_body_json(body: Any) -> Optional[Any]:
    if not isinstance(body, str):
        return None
    text = body.strip()
    if not text or text[0] not in "{[":
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def build_example(body: Any, limit: int = MAX_EXAMPLE_CHARS) -> str:
    if not isinstance(body, str) or not body.strip():
        return "(empty body)"
    text = body.strip()
    parsed = parse_body_json(text)
    if parsed is not None:
        pretty = json.dumps(parsed, indent=2, ensure_ascii=False)
    else:
        pretty = text
    marker = "\n... (truncated)"
    if len(pretty) > limit:
        pretty = pretty[: max(0, limit - len(marker))].rstrip() + marker
    return pretty


def code_fence(body: str) -> str:
    longest = 0
    for match in re.finditer(r"`+", body):
        longest = max(longest, len(match.group(0)))
    return "`" * max(3, longest + 1)


# --- Secret self-scan -------------------------------------------------------

SCAN_PATTERNS: List[Tuple[str, "re.Pattern[str]"]] = [
    ("jwt", JWT_RE),
    ("email", EMAIL_RE),
    ("bearer token", BEARER_RE),
    ("phone", PHONE_RE),
    ("international phone", INTL_PHONE_RE),
    (
        "private key",
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ),
    (
        "api key",
        re.compile(r"\b(?:sk|pk|rk|ak)_(?:live|test|prod)?_?[A-Za-z0-9]{10,}\b"),
    ),
    (
        "secret assignment",
        re.compile(
            r"(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|"
            r"client[_-]?secret|secret|password)\s*[:=]\s*[\"']?(?!\[REDACTED\])"
            r"[A-Za-z0-9._~+/=-]{8,}",
            re.I,
        ),
    ),
    (
        "authorization header",
        re.compile(r"Authorization\s*:\s*(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}", re.I),
    ),
    (
        "cookie header",
        re.compile(r"(?:Set-)?Cookie\s*:\s*(?!\[REDACTED\])[^\s\"']{6,}", re.I),
    ),
]


def scan_for_secrets(text: str) -> List[Dict[str, Any]]:
    """Find secret-shaped content in generated summary text. Conservative: any
    hit blocks writing the summary file."""
    findings: List[Dict[str, Any]] = []

    def add(kind: str, match_text: str, start: int) -> None:
        line_no = text.count("\n", 0, start) + 1
        findings.append(
            {
                "kind": kind,
                "match": match_text,
                "line": line_no,
                "excerpt": mask_secret(match_text),
            }
        )

    for kind, pattern in SCAN_PATTERNS:
        for match in pattern.finditer(text):
            add(kind, match.group(0), match.start())

    for match in CARD_CANDIDATE_RE.finditer(text):
        candidate = match.group(0)
        digits = re.sub(r"\D", "", candidate)
        if not (13 <= len(digits) <= 19):
            continue
        grouped = any(sep in candidate for sep in (" ", "-"))
        if grouped or luhn_valid(digits):
            add("card-like number", candidate, match.start())
    return findings


def mask_secret(value: str) -> str:
    compact = value.replace("\n", " ")
    if len(compact) <= 6:
        return "•" * len(compact)
    return f"{compact[:3]}…{compact[-2:]}"


# --- Summary rendering ------------------------------------------------------


def _clean_screens(screens: str) -> str:
    cleaned = " ".join((screens or "").split())
    return cleaned or "(not recorded)"


def _endpoint_key(record: Dict[str, Any]) -> Tuple[str, str, str]:
    method = str(record.get("method") or "GET").upper()
    host = str(record.get("host") or "").lower()
    template = template_path(str(record.get("path") or "/"))
    return method, host, template


def render_summary(
    records: List[Dict[str, Any]],
    *,
    capture_label: str,
    screens: str = "",
    malformed: int = 0,
) -> str:
    """Render the full SUMMARY.md content (without writing it)."""
    timestamps = sorted(
        str(r.get("timestamp")) for r in records if r.get("timestamp")
    )
    start = timestamps[0] if timestamps else "unknown"
    end = timestamps[-1] if timestamps else "unknown"
    generated = (
        datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    )

    groups: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    for record in records:
        key = _endpoint_key(record)
        group = groups.get(key)
        if group is None:
            group = {
                "records": [],
                "statuses": Counter(),
                "query_keys": set(),
                "paths": [],
                "first_index": len(groups),
            }
            groups[key] = group
        group["records"].append(record)
        status = record.get("status")
        if status is not None:
            group["statuses"][str(status)] += 1
        query = str(record.get("query") or "")
        if query:
            for name, _ in parse_qsl(query, keep_blank_values=True):
                group["query_keys"].add(name)
        path = str(record.get("path") or "/")
        if path not in group["paths"] and len(group["paths"]) < 2:
            group["paths"].append(path)

    ordered = sorted(groups.items(), key=lambda item: item[1]["first_index"])

    lines: List[str] = []
    lines.append("# Laundry app API capture summary")
    lines.append("")
    lines.append(
        "> Auto-generated from a locally redacted capture. Review it yourself before sharing."
    )
    lines.append("")
    lines.append(f"- **Capture file:** `{capture_label}`")
    lines.append(f"- **Capture time:** {start} → {end} ({len(records)} requests)")
    lines.append(f"- **Unique endpoints:** {len(ordered)}")
    lines.append(f"- **Interactive screens visited:** {_clean_screens(screens)}")
    lines.append(f"- **Generated:** {generated}")
    if malformed:
        lines.append(f"- **Malformed capture lines skipped:** {malformed}")
    lines.append("")

    lines.append("## Unique endpoints")
    lines.append("")
    for index, ((method, host, template), group) in enumerate(ordered, start=1):
        base = f"{method} https://{host}{template}" if host else f"{method} {template}"
        count = len(group["records"])
        status_text = ", ".join(
            f"{code}×{n}" for code, n in sorted(group["statuses"].items())
        )
        lines.append(f"### {index}. `{base}`")
        lines.append("")
        lines.append(f"- Requests: {count}" + (f" (status {status_text})" if status_text else ""))
        if group["query_keys"]:
            keys = ", ".join(f"`{name}`" for name in sorted(group["query_keys"]))
            lines.append(f"- Query keys: {keys}")
        else:
            lines.append("- Query keys: _(none)_")
        if group["paths"]:
            examples = ", ".join(f"`{p}`" for p in group["paths"])
            lines.append(f"- Path examples: {examples}")
        lines.append("")

    lines.append("## JSON shapes")
    lines.append("")
    highlight_sections: List[Tuple[str, List[Tuple[str, List[str]]]]] = []
    example_sections: List[Tuple[str, str]] = []

    for (method, host, template), group in ordered:
        base = f"{method} https://{host}{template}" if host else f"{method} {template}"
        lines.append(f"### `{base}`")
        lines.append("")
        shape = new_shape()
        found_json = False
        for record in group["records"][:40]:
            parsed = parse_body_json(record.get("body"))
            if parsed is not None:
                found_json = True
                merge_value(shape, parsed)
            elif isinstance(record.get("body"), str) and record["body"].strip():
                merge_value(shape, record["body"].strip()[:200])
        shape_lines: List[str] = []
        highlights: List[Tuple[str, List[str]]] = []
        if not shape["types"]:
            shape_lines.append("- _(no response body captured)_")
        elif not shape["fields"] and shape["items"] is None:
            lines_for_root = format_shape_line("(root)", shape)
            shape_lines.append(lines_for_root)
            if is_highlight_field("root") and shape["examples"]:
                highlights.append(("(root)", list(shape["examples"][:3])))
        else:
            walk_shape(shape, "", shape_lines, highlights)
        lines.extend(shape_lines or ["- _(no JSON body to describe)_"])
        lines.append("")
        highlight_sections.append((base, highlights))

        example_record = None
        for record in group["records"]:
            body = record.get("body")
            if isinstance(body, str) and body.strip():
                example_record = record
                if parse_body_json(body) is not None:
                    break
        if example_record is None:
            example_sections.append((base, "(no response body captured)"))
        else:
            example_sections.append((base, build_example(example_record.get("body"))))

    lines.append("## Highlighted fields (status / ids / timestamps / cycles / prices)")
    lines.append("")
    any_highlight = False
    for base, highlights in highlight_sections:
        seen = set()
        unique: List[Tuple[str, List[str]]] = []
        for path, examples in highlights:
            if path in seen:
                continue
            seen.add(path)
            unique.append((path, examples))
        if not unique:
            continue
        any_highlight = True
        lines.append(f"### `{base}`")
        lines.append("")
        for path, examples in unique:
            example_text = ", ".join(examples[:3])
            lines.append(f"- `{path}`: {example_text}")
        lines.append("")
    if not any_highlight:
        lines.append("_No status/id/timestamp/cycle/price-like fields found._")
        lines.append("")

    lines.append("## Redacted response example (~1 KB)")
    lines.append("")
    for base, example in example_sections:
        lines.append(f"### `{base}`")
        lines.append("")
        fence = code_fence(example)
        lines.append(f"{fence}text")
        lines.append(example)
        lines.append(fence)
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


# --- CLI --------------------------------------------------------------------


def summarize_capture(
    capture_path: Path, *, screens: str = "", out_path: Optional[Path] = None
) -> Tuple[int, Optional[Path], str]:
    """Summarize a capture with secret self-scan. Returns (exit_code, out_path, message)."""
    if not capture_path.exists():
        return 2, None, f"Capture file not found: {capture_path}"
    records, malformed = load_records(capture_path)
    if not records:
        return 1, None, f"No captured requests found in {capture_path}"
    summary = render_summary(
        records,
        capture_label=capture_path.name,
        screens=screens,
        malformed=malformed,
    )
    findings = scan_for_secrets(summary)
    if findings:
        details = "\n".join(
            f"  - {item['kind']} (line {item['line']}): {item['excerpt']}"
            for item in findings
        )
        message = (
            "Secret self-scan FAILED — SUMMARY.md was NOT written.\n"
            f"{details}\n"
            "Delete the affected capture, fix redaction (or redact manually), and retry."
        )
        return 2, None, message
    target = out_path or (DEFAULT_CAPTURE_DIR / "SUMMARY.md")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(summary, encoding="utf-8")
    return 0, target, f"Wrote {target} ({len(records)} requests)"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Summarize a redacted laundry-app capture into SUMMARY.md"
    )
    parser.add_argument(
        "capture",
        nargs="?",
        help="Path to the JSONL capture (default: newest *.jsonl in tools/discovery/captures/)",
    )
    parser.add_argument(
        "--screens",
        default=os.environ.get("SPIN_SCREENS", ""),
        help='Interactive screens visited, e.g. "Home, Room view, Machine sheet"',
    )
    parser.add_argument(
        "--out",
        default=None,
        help="Output path (default: tools/discovery/captures/SUMMARY.md)",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    capture_path = Path(args.capture) if args.capture else find_latest_capture()
    if capture_path is None:
        print(
            "No capture files found. Run capture.sh first (looked in "
            f"{DEFAULT_CAPTURE_DIR}).",
            file=sys.stderr,
        )
        return 1
    out_path = Path(args.out) if args.out else None
    code, written, message = summarize_capture(
        capture_path, screens=args.screens, out_path=out_path
    )
    if code != 0:
        print(message, file=sys.stderr)
        return code
    print(message)
    print(SUCCESS_MESSAGE)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
