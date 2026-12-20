#!/usr/bin/env python3
"""
Responsibility: mitmproxy addon (run via capture.sh / `mitmdump -s`) that logs
non-payment laundry-app HTTP(S) traffic to a JSONL capture file with secrets
redacted. Pure helper functions are importable for unit tests without
mitmproxy installed.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import parse_qsl, quote, urlencode

REDACTED = "[REDACTED]"
MAX_BODY_BYTES = 20 * 1024
MAX_PROCESS_BYTES = 512 * 1024
SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_CAPTURE_DIR = SCRIPT_DIR / "captures"

# --- Sensitive key detection -------------------------------------------------

SENSITIVE_WORDS = {
    "authorization",
    "auth",
    "cookie",
    "cookies",
    "token",
    "tokens",
    "secret",
    "secrets",
    "password",
    "passwd",
    "pwd",
    "session",
    "sess",
    "apikey",
    "credential",
    "credentials",
    "signature",
    "sig",
    "jwt",
    "bearer",
}

SENSITIVE_JOINED = (
    "token",
    "secret",
    "password",
    "apikey",
    "authorization",
    "credential",
    "cookie",
)


def _key_tokens(key: str) -> List[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(key))
    return [part for part in re.split(r"[^a-z0-9]+", spaced.lower()) if part]


def is_sensitive_key(key: str) -> bool:
    """True when a header/query/JSON/form field name looks secret-bearing."""
    tokens = _key_tokens(key)
    if not tokens:
        return False
    if len(tokens) == 1 and tokens[0] == "key":
        return True
    if any(token in SENSITIVE_WORDS for token in tokens):
        return True
    joined = "".join(tokens)
    return any(word in joined for word in SENSITIVE_JOINED)


# --- Secret-shaped value scrubbing ------------------------------------------

JWT_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b"
)
EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
BEARER_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}", re.I)
CARD_CANDIDATE_RE = re.compile(r"(?<![\dA-Za-z])(?:\d[ -]?){12,19}\d(?![\dA-Za-z])")
PHONE_RE = re.compile(
    r"(?<![\dA-Za-z])(?:\+?\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]\d{3,4}(?![\dA-Za-z])"
)
INTL_PHONE_RE = re.compile(r"(?<![\dA-Za-z])\+\d{10,15}(?![\dA-Za-z])")
KEY_VALUE_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?P<key>[A-Za-z0-9_.-]{1,64})(?P<keyquote>[\"']?)(?P<sep>\s*[=:]\s*)"
    r"(?P<quote>[\"']?)(?P<val>[^&\"'\s,;}]+)"
)


def luhn_valid(digits: str) -> bool:
    total = 0
    reverse = digits[::-1]
    for index, char in enumerate(reverse):
        value = ord(char) - ord("0")
        if index % 2 == 1:
            value *= 2
            if value > 9:
                value -= 9
        total += value
    return total % 10 == 0


def _redact_cards(text: str) -> str:
    def replace(match: "re.Match[str]") -> str:
        candidate = match.group(0)
        digits = re.sub(r"\D", "", candidate)
        if not (13 <= len(digits) <= 19):
            return candidate
        grouped = any(sep in candidate for sep in (" ", "-"))
        if grouped or luhn_valid(digits):
            return REDACTED
        return candidate

    return CARD_CANDIDATE_RE.sub(replace, text)


def _redact_key_values(text: str) -> str:
    def replace(match: "re.Match[str]") -> str:
        if not is_sensitive_key(match.group("key")):
            return match.group(0)
        quote_char = match.group("quote")
        return (
            f"{match.group('key')}{match.group('keyquote')}{match.group('sep')}"
            f"{quote_char}{REDACTED}{quote_char}"
        )

    return KEY_VALUE_RE.sub(replace, text)


def redact_text(text: str) -> str:
    """Scrub secret-shaped substrings from arbitrary text (JWTs, emails,
    bearer tokens, card-like numbers, phone numbers, and key=value secrets)."""
    if not text:
        return text
    result = JWT_RE.sub(REDACTED, text)
    result = BEARER_RE.sub(lambda m: f"{m.group(1)} {REDACTED}", result)
    result = _redact_cards(result)
    result = EMAIL_RE.sub(REDACTED, result)
    result = PHONE_RE.sub(REDACTED, result)
    result = INTL_PHONE_RE.sub(REDACTED, result)
    result = _redact_key_values(result)
    return result


# --- Structured redaction ---------------------------------------------------


def redact_json(value: Any) -> Any:
    """Recursively redact sensitive JSON keys and secret-shaped string values."""
    if isinstance(value, dict):
        cleaned: Dict[str, Any] = {}
        for key, item in value.items():
            if is_sensitive_key(str(key)):
                cleaned[key] = REDACTED
            else:
                cleaned[key] = redact_json(item)
        return cleaned
    if isinstance(value, list):
        return [redact_json(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value


def redact_headers(headers: Any) -> Dict[str, str]:
    """Redact sensitive header values. Accepts a mapping or (name, value) list."""
    items: Iterable[Tuple[str, str]]
    if hasattr(headers, "items"):
        items = [(str(k), str(v)) for k, v in headers.items()]
    else:
        items = [(str(k), str(v)) for k, v in headers]
    cleaned: Dict[str, str] = {}
    for name, value in items:
        if is_sensitive_key(name):
            cleaned[name] = REDACTED
        else:
            cleaned[name] = redact_text(value)
    return cleaned


def redact_query(query: str) -> str:
    """Redact sensitive query-string parameters while keeping benign ones."""
    if not query:
        return ""
    pairs = parse_qsl(query, keep_blank_values=True)
    if not pairs:
        return redact_text(query)
    cleaned: List[Tuple[str, str]] = []
    for key, value in pairs:
        if is_sensitive_key(key):
            cleaned.append((key, REDACTED))
        else:
            cleaned.append((key, redact_text(value)))
    return urlencode(cleaned, doseq=True, safe="[]", quote_via=quote)


def is_textual(content_type: str) -> bool:
    ct = (content_type or "").split(";", 1)[0].strip().lower()
    if not ct:
        return True
    if ct.startswith("text/"):
        return True
    if any(token in ct for token in ("json", "xml", "javascript", "x-www-form-urlencoded")):
        return True
    return False


def truncate_utf8(text: str, limit: int = MAX_BODY_BYTES) -> Tuple[str, bool]:
    """Truncate to at most `limit` UTF-8 bytes, appending a small marker."""
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text, False
    marker = "...[truncated]"
    marker_bytes = marker.encode("utf-8")
    keep = max(0, limit - len(marker_bytes))
    truncated = data[:keep].decode("utf-8", errors="ignore") + marker
    return truncated, True


def process_body(raw: bytes, content_type: str = "") -> Tuple[str, bool]:
    """Decode, redact and cap a response body at 20 KB. Returns (body, truncated)."""
    if not raw:
        return "", False
    if not is_textual(content_type):
        return f"[binary content omitted: {len(raw)} bytes]", len(raw) > MAX_BODY_BYTES

    clipped = len(raw) > MAX_PROCESS_BYTES
    if clipped:
        raw = raw[:MAX_PROCESS_BYTES]
    text = raw.decode("utf-8", errors="replace")
    ct = (content_type or "").lower()

    redacted_text: Optional[str] = None
    stripped = text.lstrip()
    if "json" in ct or stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed = json.loads(text)
        except (ValueError, TypeError):
            parsed = None
        if parsed is not None:
            redacted_text = json.dumps(
                redact_json(parsed), ensure_ascii=False, separators=(",", ":")
            )
    if redacted_text is None:
        redacted_text = redact_text(text)

    out, too_long = truncate_utf8(redacted_text, MAX_BODY_BYTES)
    return out, bool(too_long or clipped)


# --- Payment-route skipping -------------------------------------------------

PAYMENT_BRANDS = (
    "stripe",
    "braintree",
    "paypal",
    "adyen",
    "square",
    "worldpay",
    "authorize.net",
)
PAYMENT_RE = re.compile(
    r"(^|[^a-z])(pay|payment|payments|purchase|checkout|billing|wallet|funds|"
    r"addfunds|add[_-]funds|add-funds|creditcard|credit[_-]card|card)([^a-z]|$)",
    re.I,
)


def is_payment_like(host: str, path: str) -> bool:
    """Conservatively flag payment/add-funds traffic so it is never logged."""
    target = f"{host or ''} {path or ''}".lower()
    if any(brand in target for brand in PAYMENT_BRANDS):
        return True
    return bool(PAYMENT_RE.search(target))


# --- Record building --------------------------------------------------------


def utc_now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def build_record(
    *,
    method: str,
    host: str,
    path: str,
    query: str = "",
    status: Optional[int] = None,
    body: bytes = b"",
    content_type: str = "",
    timestamp: Optional[str] = None,
) -> Dict[str, Any]:
    """Build one redacted JSONL record. Headers are intentionally never stored."""
    safe_path = redact_text(path or "/")
    safe_query = redact_query(query or "")
    redacted_body, truncated = process_body(body or b"", content_type or "")
    return {
        "timestamp": timestamp or utc_now_iso(),
        "method": (method or "GET").upper(),
        "host": (host or "").lower(),
        "path": safe_path,
        "query": safe_query,
        "status": status,
        "contentType": (content_type or "").split(";", 1)[0].strip().lower(),
        "truncated": truncated,
        "body": redacted_body,
    }


def resolve_capture_file() -> Path:
    env_path = os.environ.get("CAPTURE_FILE")
    if env_path:
        return Path(env_path).expanduser()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return DEFAULT_CAPTURE_DIR / f"capture-{stamp}.jsonl"


def resolve_tls_failures_file(capture_file: Optional[Path] = None) -> Path:
    """Where client-side TLS handshake failures are recorded (separate from the
    HTTP capture, so summaries never accidentally include raw failure details)."""
    env_path = os.environ.get("TLS_FAILURES_FILE")
    if env_path:
        return Path(env_path).expanduser()
    if capture_file is not None:
        name = capture_file.name
        if name.endswith(".jsonl"):
            name = name[: -len(".jsonl")]
        return capture_file.with_name(f"{name}.tls.jsonl")
    return DEFAULT_CAPTURE_DIR / "tls_failures.jsonl"


def _safe_string(value: Any, limit: int = 300) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        value = value.decode("utf-8", errors="replace")
    return redact_text(str(value))[:limit]


def extract_tls_failure(data: Any, *, timestamp: Optional[str] = None) -> Dict[str, Any]:
    """Pull a sanitized {timestamp, host, error} summary from a mitmproxy
    `tls_failed_client` data object without assuming a specific mitmproxy version."""
    host = ""
    candidates = [
        data,
        getattr(data, "conn", None),
        getattr(data, "context", None),
        getattr(getattr(data, "context", None), "client_hello", None),
        getattr(getattr(data, "context", None), "server", None),
    ]
    for source in candidates:
        if source is None:
            continue
        for attr in ("sni", "server_name", "host", "servername"):
            value = getattr(source, attr, None)
            if isinstance(value, str) and value.strip():
                host = value.strip().lower()
                break
        if host:
            break
    if not host:
        # Some versions expose the target as a (host, port) tuple or address.
        server = getattr(getattr(data, "context", None), "server", None)
        address = getattr(server, "address", None)
        if isinstance(address, (tuple, list)) and address:
            host = str(address[0]).lower()
        elif isinstance(address, str):
            host = address.lower()
    error = ""
    for attr in ("error", "message", "reason"):
        value = getattr(data, attr, None)
        if value:
            error = _safe_string(value)
            break
    if not error:
        error = _safe_string(data)
    return {
        "timestamp": timestamp or utc_now_iso(),
        "host": _safe_string(host, 200),
        "error": error,
    }


class EndpointLogger:
    """mitmproxy addon: appends one redacted JSONL record per HTTP response and
    records client-side TLS handshake failures (for the pinning check)."""

    def __init__(self) -> None:
        self.capture_file: Optional[Path] = None
        self.tls_file: Optional[Path] = None
        self._saw_payment_notice = False

    def _path(self) -> Path:
        if self.capture_file is None:
            self.capture_file = resolve_capture_file()
            self.capture_file.parent.mkdir(parents=True, exist_ok=True)
        return self.capture_file

    def _tls_path(self) -> Path:
        if self.tls_file is None:
            self.tls_file = resolve_tls_failures_file(self.capture_file)
            self.tls_file.parent.mkdir(parents=True, exist_ok=True)
        return self.tls_file

    def response(self, flow: Any) -> None:
        try:
            request = flow.request
            response = flow.response
            if request is None or response is None:
                return
            from urllib.parse import urlsplit

            parts = urlsplit(request.url)
            host = request.pretty_host or parts.hostname or ""
            path = parts.path or "/"
            query = parts.query or ""
            if is_payment_like(host, path):
                if not self._saw_payment_notice:
                    self._saw_payment_notice = True
                    print(
                        "[capture] Skipping payment/add-funds requests (never logged).",
                        file=sys.stderr,
                    )
                return
            raw = response.get_content() or b""
            content_type = response.headers.get("content-type", "")
            record = build_record(
                method=request.method,
                host=host,
                path=path,
                query=query,
                status=response.status_code,
                body=raw,
                content_type=content_type,
                timestamp=utc_now_iso(),
            )
            record_path = self._path()
            with record_path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
                handle.flush()
            print(
                f"[capture] {record['method']} {record['host']}{record['path']} -> {record['status']}",
                file=sys.stderr,
            )
        except Exception as error:  # never break the proxy on logging errors
            print(f"[capture] failed to log flow: {error}", file=sys.stderr)

    def tls_failed_client(self, data: Any) -> None:
        """mitmproxy hook for client-side TLS handshake failures (e.g. pinning)."""
        try:
            # Make sure a capture file exists so the TLS file sits next to it.
            if self.capture_file is None and not os.environ.get("TLS_FAILURES_FILE"):
                self.capture_file = resolve_capture_file()
            record = extract_tls_failure(data)
            tls_path = self._tls_path()
            with tls_path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
                handle.flush()
            print(
                f"[capture] TLS handshake failed for {record['host'] or 'unknown host'} "
                "(recorded for pinning check)",
                file=sys.stderr,
            )
        except Exception as error:  # never break the proxy on logging errors
            print(f"[capture] failed to log TLS failure: {error}", file=sys.stderr)


addons = [EndpointLogger()]
