from __future__ import annotations

import json
import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import log_endpoints  # noqa: E402
import pinning  # noqa: E402


def _write_jsonl(path: Path, items) -> None:
    path.write_text("\n".join(json.dumps(item) for item in items) + "\n")


def test_tls_failure_extraction_and_addon_logging(tmp_path: Path, monkeypatch) -> None:
    class Conn:
        sni = "api.laundryvendor.example"

    class Data:
        conn = Conn()
        error = "TLS handshake failed: certificate verify failed"

    record = log_endpoints.extract_tls_failure(Data())
    assert record["host"] == "api.laundryvendor.example"
    assert "certificate verify failed" in record["error"]

    capture = tmp_path / "cap.jsonl"
    tls = tmp_path / "tls.jsonl"
    monkeypatch.setenv("CAPTURE_FILE", str(capture))
    monkeypatch.setenv("TLS_FAILURES_FILE", str(tls))
    addon = log_endpoints.EndpointLogger()
    # Make sure capture file exists like in a real run.
    capture.write_text("")
    addon.tls_failed_client(Data())
    lines = [json.loads(line) for line in tls.read_text().splitlines() if line.strip()]
    assert len(lines) == 1
    assert lines[0]["host"] == "api.laundryvendor.example"


def test_pinning_likely_when_tls_failures_and_zero_decrypted(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    capture.write_text("")
    tls = tmp_path / "tls.jsonl"
    _write_jsonl(tls, [{"timestamp": "2025-01-01T00:00:00Z", "host": "api.laundryvendor.example", "error": "tls handshake failed"}])
    verdict = pinning.analyze_pinning(capture_path=capture, tls_path=tls)
    assert verdict["verdict"] == "pinning_likely"
    assert verdict["verdict_label"] == "pinning likely"
    assert verdict["decrypted_records"] == 0
    assert verdict["tls_failures"] == 1
    assert "api.laundryvendor.example" in verdict["failed_hosts"]


def test_pinning_verdict_no_pin_when_decryption_works(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    _write_jsonl(
        capture,
        [
            {"timestamp": "2025-01-01T00:00:00Z", "method": "GET", "host": "api.laundryvendor.example", "path": "/v1/rooms", "status": 200, "body": "{}"}
        ],
    )
    tls = tmp_path / "tls.jsonl"
    tls.write_text("")
    verdict = pinning.analyze_pinning(capture_path=capture, tls_path=tls)
    assert verdict["verdict"] == "no_pinning"
    assert verdict["decrypted_records"] == 1


def test_pinning_likely_when_host_fails_but_other_host_decrypts(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    _write_jsonl(
        capture,
        [{"timestamp": "2025-01-01T00:00:00Z", "method": "GET", "host": "cdn.example", "path": "/x", "status": 200, "body": "{}"}],
    )
    tls = tmp_path / "tls.jsonl"
    _write_jsonl(tls, [{"timestamp": "2025-01-01T00:00:00Z", "host": "api.laundryvendor.example", "error": "handshake failure"}])
    verdict = pinning.analyze_pinning(capture_path=capture, tls_path=tls)
    assert verdict["verdict"] == "pinning_likely"
    assert verdict["failed_hosts_without_decryption"] == ["api.laundryvendor.example"]


def test_no_traffic_verdict(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    capture.write_text("")
    tls = tmp_path / "tls.jsonl"
    tls.write_text("")
    verdict = pinning.analyze_pinning(capture_path=capture, tls_path=tls)
    assert verdict["verdict"] == "no_traffic"


def test_mitm_log_fallback_detects_tls_errors(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    capture.write_text("")
    log = tmp_path / "mitm.log"
    log.write_text("Client TLS handshake failed. The client does not trust the proxy's certificate for api.laundryvendor.example (certificate verify failed)\n")
    verdict = pinning.analyze_pinning(capture_path=capture, tls_path=None, mitm_log=log)
    assert verdict["verdict"] == "pinning_likely"
    assert "api.laundryvendor.example" in verdict["failed_hosts"]
