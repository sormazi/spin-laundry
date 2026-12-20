#!/usr/bin/env python3
"""Decide whether live TLS capture was likely blocked by certificate pinning.

Inputs are local, gitignored files only:
  * the redacted HTTP capture JSONL (responses that were decrypted)
  * the TLS failure JSONL written by log_endpoints.py
  * optionally the mitmdump log

No bypass is attempted. A `pinning_likely` verdict tells discover.sh to fall
back to static analysis (jadx + grep_endpoints.sh).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

HOST_RE = re.compile(r"https?://([A-Za-z0-9._-]+)")
GENERIC_HOST_RE = re.compile(r"\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b", re.I)
TLS_ERROR_HINTS = (
    "tls handshake failed",
    "tlsv1 alert",
    "certificate verify failed",
    "certificate_verify_failed",
    "unknown ca",
    "handshake failure",
    "bad certificate",
    "sslv3 alert",
    "client hello",
    "tls failed",
)


def load_capture_hosts(capture_path: Optional[Path]) -> Tuple[int, Counter]:
    """Return (record count, Counter of decrypted hosts)."""
    count = 0
    hosts: Counter = Counter()
    if capture_path is None or not capture_path.exists():
        return count, hosts
    with capture_path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(record, dict):
                continue
            # Payment-like endpoints are skipped by log_endpoints.py.
            host = str(record.get("host") or "").strip().lower()
            count += 1
            if host:
                hosts[host] += 1
    return count, hosts


def load_tls_failures(tls_path: Optional[Path]) -> List[Dict[str, str]]:
    failures: List[Dict[str, str]] = []
    if tls_path is None or not tls_path.exists():
        return failures
    with tls_path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(record, dict):
                continue
            host = str(record.get("host") or "").strip().lower()
            error = str(record.get("error") or "TLS handshake failed")
            failures.append({"host": host, "error": error})
    return failures


def parse_mitm_log_failures(mitm_log: Optional[Path]) -> List[Dict[str, str]]:
    """Best-effort parsing of mitmdump log lines mentioning TLS failures."""
    failures: List[Dict[str, str]] = []
    if mitm_log is None or not mitm_log.exists():
        return failures
    with mitm_log.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            lowered = line.lower()
            if not any(hint in lowered for hint in TLS_ERROR_HINTS):
                continue
            host = ""
            url_match = HOST_RE.search(line)
            if url_match:
                host = url_match.group(1).lower()
            else:
                for candidate in GENERIC_HOST_RE.findall(line):
                    lowered_candidate = candidate.lower()
                    if lowered_candidate not in ("tls", "ssl"):
                        host = lowered_candidate
                        break
            failures.append({"host": host, "error": line.strip()[:300]})
    return failures


def analyze_pinning(
    capture_path: Optional[Path] = None,
    tls_path: Optional[Path] = None,
    mitm_log: Optional[Path] = None,
    *,
    decrypted_count: Optional[int] = None,
    decrypted_hosts: Optional[Counter] = None,
    tls_failures: Optional[Sequence[Dict[str, str]]] = None,
) -> Dict[str, Any]:
    """Analyze capture + TLS failures and return a JSON-serializable verdict."""
    if decrypted_count is None or decrypted_hosts is None:
        decrypted_count, decrypted_hosts = load_capture_hosts(capture_path)
    failures: List[Dict[str, str]] = []
    if tls_failures is not None:
        failures.extend(tls_failures)
    else:
        failures.extend(load_tls_failures(tls_path))
    log_failures = parse_mitm_log_failures(mitm_log)
    # Keep log failures that aren't already represented by the addon's records.
    known = {(item.get("host", ""), item.get("error", "")[:80]) for item in failures}
    for item in log_failures:
        key = (item.get("host", ""), item.get("error", "")[:80])
        if key not in known:
            failures.append(item)
            known.add(key)

    failed_hosts: Counter = Counter()
    for item in failures:
        failed_hosts[item.get("host", "")] += 1

    decrypted_set = {host for host, count in decrypted_hosts.items() if count > 0}
    failed_named = {host for host in failed_hosts if host}
    failed_only = sorted(failed_named - decrypted_set)
    failed_unknown = failed_hosts.get("", 0)
    reasons: List[str] = []

    if decrypted_count == 0 and len(failures) > 0:
        verdict = "pinning_likely"
        reasons.append(
            f"{len(failures)} TLS handshake failure(s) and zero decrypted HTTP responses"
        )
        if failed_named:
            reasons.append("failed hosts: " + ", ".join(sorted(failed_named)))
    elif decrypted_count == 0 and len(failures) == 0:
        verdict = "no_traffic"
        reasons.append("no decrypted HTTP responses and no TLS failures recorded")
    elif failed_only:
        verdict = "pinning_likely"
        reasons.append(
            "TLS failures on host(s) with no decrypted responses: "
            + ", ".join(failed_only)
        )
    elif failed_unknown > 0:
        verdict = "inconclusive"
        reasons.append(
            f"{failed_unknown} TLS failure(s) without a host name; some traffic did decrypt"
        )
    elif failures:
        verdict = "no_pinning"
        reasons.append(
            "TLS failures were seen on hosts that also produced decrypted responses"
        )
    else:
        verdict = "no_pinning"
        reasons.append("decrypted responses captured with no TLS handshake failures")

    labels = {
        "pinning_likely": "pinning likely",
        "no_pinning": "no pinning detected",
        "no_traffic": "no traffic captured",
        "inconclusive": "inconclusive",
    }
    return {
        "verdict": verdict,
        "verdict_label": labels[verdict],
        "reasons": reasons,
        "decrypted_records": decrypted_count,
        "decrypted_hosts": dict(sorted(decrypted_hosts.items())),
        "tls_failures": len(failures),
        "failed_hosts": dict(sorted(failed_hosts.items())),
        "failed_hosts_without_decryption": failed_only,
        "mitm_log_failures": len(log_failures),
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check whether TLS handshake failures suggest certificate pinning."
    )
    parser.add_argument("--capture", type=Path, default=None, help="HTTP capture JSONL")
    parser.add_argument("--tls", type=Path, default=None, help="TLS failure JSONL")
    parser.add_argument("--mitm-log", type=Path, default=None, help="mitmdump log")
    parser.add_argument("--out", type=Path, default=None, help="write JSON verdict here")
    args = parser.parse_args(argv)

    result = analyze_pinning(
        capture_path=args.capture,
        tls_path=args.tls,
        mitm_log=args.mitm_log,
    )
    text = json.dumps(result, indent=2, sort_keys=True)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text + "\n", encoding="utf-8")
    print(f"Pinning verdict: {result['verdict_label']}")
    for reason in result["reasons"]:
        print(f"  - {reason}")
    print(f"  Decrypted responses: {result['decrypted_records']}")
    print(f"  TLS failures: {result['tls_failures']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
