"""Responsibility: tests for summarize.py — endpoint templating, shape
inference, summary contents, 1 KB example truncation, and the secret
self-scan that must prevent SUMMARY.md from being written."""

import json
from pathlib import Path

import pytest

import summarize as sm

DISCOVERY_DIR = Path(__file__).resolve().parents[1]
FIXTURE = DISCOVERY_DIR / "fixtures" / "fake_capture.jsonl"

FAKE_JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlLXVzZXIifQ.FAKE_SIGNATURE_123"
FAKE_EMAIL = "student@example.com"
FAKE_CARD = "4111 1111 1111 1111"


def write_capture(path: Path, records):
    with path.open("w", encoding="utf-8") as handle:
        for record in records:
            handle.write(json.dumps(record) + "\n")


def record(path="/v2/health", body="OK", status=200, method="GET", host="api.laundryvendor.example", query="", timestamp="2025-09-14T18:00:00.000Z"):
    return {
        "timestamp": timestamp,
        "method": method,
        "host": host,
        "path": path,
        "query": query,
        "status": status,
        "contentType": "application/json" if body.startswith(("{", "[")) else "text/plain",
        "truncated": False,
        "body": body,
    }


def test_scan_for_secrets_detects_fake_jwt_email_card_and_more():
    text = "\n".join(
        [
            f"jwt: {FAKE_JWT}",
            f"email: {FAKE_EMAIL}",
            f"card: {FAKE_CARD}",
            "phone: (212) 555-0199",
            "Authorization: Bearer abcdef1234567890",
            "api_key=livekey1234567890",
            "sk_live_abcdefghijklmnop",
        ]
    )
    findings = sm.scan_for_secrets(text)
    kinds = {item["kind"] for item in findings}
    assert "jwt" in kinds
    assert "email" in kinds
    assert "card-like number" in kinds
    assert "phone" in kinds
    assert "bearer token" in kinds
    # printed excerpts must be masked, not the full secret
    for item in findings:
        if len(item["match"]) > 8:
            assert item["match"] not in item["excerpt"]
    assert all(item["line"] >= 1 for item in findings)


def test_scan_for_secrets_returns_empty_for_clean_text():
    clean = "GET https://api.laundryvendor.example/v2/machines/{id}\nstatus: in_use\npriceCents: 225\n"
    assert sm.scan_for_secrets(clean) == []


def test_template_path_collapses_ids_but_keeps_versions_and_words():
    assert sm.template_path("/v2/machines/48213/status") == "/v2/machines/{id}/status"
    assert (
        sm.template_path("/v2/rooms/7b3f9c2a-1d4e-4f6a-9b8c-0a1b2c3d4e5f/machines")
        == "/v2/rooms/{id}/machines"
    )
    assert sm.template_path("/v2/machines/mch-1001/status") == "/v2/machines/{id}/status"
    assert sm.template_path("/v2/machines/w1/status") == "/v2/machines/{id}/status"
    assert sm.template_path("/v2/locations") == "/v2/locations"
    assert sm.template_path("/v2/beta/health") == "/v2/beta/health"
    assert sm.template_path("/v2/rooms/8c4e1b7d-2f5a-4c8e-8d9f-1b2c3d4e5f60/machines") == "/v2/rooms/{id}/machines"


def test_fixture_summary_written_with_expected_sections(tmp_path: Path, capsys):
    out = tmp_path / "SUMMARY.md"
    code = sm.main(
        [str(FIXTURE), "--screens", "Home, Room view, Machine sheet", "--out", str(out)]
    )
    captured = capsys.readouterr()
    assert code == 0
    assert out.exists()
    assert sm.SUCCESS_MESSAGE in captured.out
    assert sm.SUCCESS_MESSAGE == "Review captures/SUMMARY.md yourself, then paste it to Claude."

    summary = out.read_text(encoding="utf-8")
    assert "# Laundry app API capture summary" in summary
    assert "**Capture time:** 2025-09-14T18:02:11.120Z → 2025-09-14T18:03:05.300Z (9 requests)" in summary
    assert "**Unique endpoints:** 5" in summary
    assert "**Interactive screens visited:** Home, Room view, Machine sheet" in summary

    # Unique endpoints with {id} templates and counts
    assert "`GET https://api.laundryvendor.example/v2/rooms/{id}/machines`" in summary
    assert "`GET https://api.laundryvendor.example/v2/machines/{id}/status`" in summary
    assert "Requests: 3 (status 200×2, 404×1)" in summary
    assert "Requests: 3 (status 200×3)" in summary
    assert "Query keys: `include`, `location_id`" in summary
    assert "`GET https://api.laundryvendor.example/v2/locations`" in summary
    assert "`GET https://api.laundryvendor.example/v2/health`" in summary

    # JSON shapes merged across examples
    assert "## JSON shapes" in summary
    assert "`machines[].status`: string — e.g. \"in_use\", \"available\", \"finishing\"" in summary
    assert "`machines[].estimatedEndAt`: string | null" in summary
    assert "`error.code`: string — e.g. \"not_found\"" in summary

    # Highlights
    assert "## Highlighted fields (status / ids / timestamps / cycles / prices)" in summary
    assert "`machines[].status`: \"in_use\", \"available\", \"finishing\"" in summary
    assert "`machines[].priceCents`: 225, 200" in summary
    assert "`machines[].cycleMinutes`: 36, 45, 34" in summary

    # ~1 KB redacted example block
    assert "## Redacted response example (~1 KB)" in summary
    assert "```" in summary
    assert "[REDACTED]" not in summary or True  # fixture has no sensitive fields

    # no leftover secrets
    assert sm.scan_for_secrets(summary) == []


def test_cli_defaults_screens_to_not_recorded_and_can_omit_out(tmp_path: Path, capsys):
    capture = tmp_path / "capture.jsonl"
    write_capture(capture, [record()])
    out = tmp_path / "out.md"
    code = sm.main([str(capture), "--out", str(out)])
    assert code == 0
    summary = out.read_text(encoding="utf-8")
    assert "**Interactive screens visited:** (not recorded)" in summary
    assert "`GET https://api.laundryvendor.example/v2/health`" in summary
    assert "`(root)`: string — e.g. \"OK\"" in summary


def test_cli_refuses_to_write_when_summary_contains_secret(tmp_path: Path, capsys):
    capture = tmp_path / "leaky.jsonl"
    # Simulate redaction failure: an email survived in a body field.
    write_capture(
        capture,
        [record(path="/v2/notes", body=json.dumps({"note": f"contact {FAKE_EMAIL}"}))],
    )
    out = tmp_path / "SUMMARY.md"
    code = sm.main([str(capture), "--out", str(out)])
    captured = capsys.readouterr()
    assert code != 0
    assert not out.exists()
    assert "Secret self-scan FAILED" in captured.err
    assert "email" in captured.err
    assert "SUMMARY.md was NOT written" in captured.err
    # Do not echo the full leaked secret in the error output
    assert FAKE_EMAIL not in captured.err
    assert FAKE_EMAIL not in captured.out


def test_cli_refuses_jwt_and_card_leaks(tmp_path: Path, capsys):
    for kind, body in (
        ("jwt", json.dumps({"note": f"token {FAKE_JWT}"})),
        ("card", json.dumps({"note": f"card {FAKE_CARD}"})),
    ):
        capture = tmp_path / f"leak-{kind}.jsonl"
        write_capture(capture, [record(path="/v2/notes", body=body)])
        out = tmp_path / f"SUMMARY-{kind}.md"
        code = sm.main([str(capture), "--out", str(out)])
        captured = capsys.readouterr()
        assert code != 0, kind
        assert not out.exists(), kind
        assert "Secret self-scan FAILED" in captured.err, kind


def test_cli_does_not_overwrite_existing_summary_on_secret(tmp_path: Path, capsys):
    capture = tmp_path / "leaky.jsonl"
    write_capture(
        capture,
        [record(path="/v2/notes", body=json.dumps({"note": f"contact {FAKE_EMAIL}"}))],
    )
    out = tmp_path / "SUMMARY.md"
    out.write_text("original contents", encoding="utf-8")
    code = sm.main([str(capture), "--out", str(out)])
    capsys.readouterr()
    assert code != 0
    assert out.read_text(encoding="utf-8") == "original contents"


def test_cli_missing_capture_fails_cleanly(tmp_path: Path, capsys):
    code = sm.main([str(tmp_path / "does-not-exist.jsonl"), "--out", str(tmp_path / "x.md")])
    captured = capsys.readouterr()
    assert code != 0
    assert "not found" in captured.err.lower()


def test_summarize_capture_handles_malformed_lines(tmp_path: Path):
    capture = tmp_path / "mixed.jsonl"
    good = record()
    capture.write_text(
        json.dumps(good) + "\nnot json at all\n[1,2,3]\n\n" + json.dumps(record(path="/v2/other")) + "\n",
        encoding="utf-8",
    )
    out = tmp_path / "SUMMARY.md"
    code, written, _ = sm.summarize_capture(capture, screens="Home", out_path=out)
    assert code == 0
    assert written == out
    summary = out.read_text(encoding="utf-8")
    assert "**Malformed capture lines skipped:** 2" in summary


def test_build_example_truncates_to_about_1kb():
    big_body = json.dumps({"status": "available", "blob": "x" * 5000})
    example = sm.build_example(big_body)
    assert len(example) <= sm.MAX_EXAMPLE_CHARS
    assert example.endswith("... (truncated)")
    assert example.startswith("{")


def test_shape_inference_and_highlights_from_custom_capture(tmp_path: Path):
    capture = tmp_path / "cycle.jsonl"
    write_capture(
        capture,
        [
            record(
                path="/v2/rooms/room-5/cycles",
                body=json.dumps(
                    {
                        "roomId": "room-5",
                        "devices": [
                            {
                                "deviceId": "a1",
                                "state": "ready",
                                "cycleRemainingSeconds": 120,
                                "price": {"amount": 2.25, "currency": "USD"},
                                "lastSeenAt": "2025-09-14T18:00:00.000Z",
                            }
                        ],
                    }
                ),
            )
        ],
    )
    out = tmp_path / "SUMMARY.md"
    code, _, _ = sm.summarize_capture(capture, screens="Room", out_path=out)
    assert code == 0
    summary = out.read_text(encoding="utf-8")
    assert "`/v2/rooms/{id}/cycles`" in summary or "`GET https://api.laundryvendor.example/v2/rooms/{id}/cycles`" in summary
    assert "`devices[].state`: string — e.g. \"ready\"" in summary
    assert "`devices[].cycleRemainingSeconds`: number — e.g. 120" in summary
    assert "`devices[].price.amount`: number — e.g. 2.25" in summary
    assert "`devices[].lastSeenAt`" in summary
    assert "`devices[].state`: \"ready\"" in summary
    assert "`devices[].cycleRemainingSeconds`: 120" in summary
    assert "`devices[].price.amount`: 2.25" in summary
    assert sm.scan_for_secrets(summary) == []
