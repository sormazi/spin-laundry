from __future__ import annotations

import json
import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import summarize as sm  # noqa: E402

FIXTURES = TOOLS_DIR / "fixtures"
MULTIPASS = FIXTURES / "fake_capture_multipass.jsonl"
META = FIXTURES / "fake_capture_multipass.meta.json"


def test_monitor_passes_header_and_changed_fields_section() -> None:
    records, malformed = sm.load_records(MULTIPASS)
    meta = sm.load_meta(META)
    summary = sm.render_summary(
        records,
        capture_label=MULTIPASS.name,
        meta=meta,
        malformed=malformed,
    )
    assert "**Run mode:** live capture" in summary
    assert "**Pinning verdict:** no pinning detected" in summary
    assert "**Monitor passes:** 3" in summary
    assert "**Interactive screens visited:** Home, Room view, Machine sheet" in summary
    assert "## Fields that changed between monitor passes" in summary
    section = summary.split("## Fields that changed between monitor passes", 1)[1]
    section = section.split("## Unique endpoints", 1)[0]
    assert "`machines[].status`" in section
    assert "`machines[].estimatedEndAt`" in section
    assert "`statusUpdatedAt`" in section
    assert "`machineId`" not in section
    assert "`priceCents`" not in section
    assert "likely status/time field" in section
    # Value types, never raw values.
    assert "in_use" not in section
    assert "available" not in section
    assert "2025-09-14T18:42" not in section
    assert "types: `string`" in section
    # change counts
    assert "changed 1 of 2 pass transition(s)" in section
    assert "across 3 passes" in section


def test_changed_fields_analysis_counts_and_types() -> None:
    records, _ = sm.load_records(MULTIPASS)
    meta = sm.load_meta(META)
    analysis = sm.analyze_changed_fields(records, meta)
    assert analysis["enough_passes"] is True
    room_key = "GET https://api.laundryvendor.example/v2/rooms/{id}/machines"
    status_key = "GET https://api.laundryvendor.example/v2/machines/{id}/status"
    assert room_key in analysis["endpoints"]
    assert status_key in analysis["endpoints"]
    fields = {item["path"]: item for item in analysis["endpoints"][room_key]["fields"]}
    assert fields["machines[].status"]["changes"] == 1
    assert fields["machines[].status"]["likely_status_time"] is True
    assert fields["machines[].status"]["types"] == ["string"]
    assert fields["machines[].estimatedEndAt"]["types"] == ["null", "string"]
    assert fields["machines[].estimatedEndAt"]["changes"] == 2
    assert "serverTime" in fields
    assert "machines[].label" not in fields
    assert "machines[].priceCents" not in fields
    status_fields = {
        item["path"]: item for item in analysis["endpoints"][status_key]["fields"]
    }
    assert status_fields["status"]["changes"] == 1
    assert status_fields["statusUpdatedAt"]["changes"] == 2
    assert status_fields["estimatedEndAt"]["changes"] == 2
    assert "cycleMinutes" not in status_fields


def test_single_pass_capture_reports_not_enough_passes() -> None:
    records, _ = sm.load_records(FIXTURES / "fake_capture.jsonl")
    summary = sm.render_summary(
        records, capture_label="fake_capture.jsonl", screens="Home, Room view"
    )
    assert "**Monitor passes:** 0" in summary
    section = summary.split("## Fields that changed between monitor passes", 1)[1]
    section = section.split("## Unique endpoints", 1)[0]
    assert "Not enough monitor passes" in section
    assert "**Pinning verdict:** not checked" in summary


def test_two_passes_detect_changed_field(tmp_path: Path) -> None:
    capture = tmp_path / "cap.jsonl"
    lines = [
        {
            "timestamp": "2025-01-01T10:00:00Z",
            "method": "GET",
            "host": "api.example.test",
            "path": "/rooms/r1/machines",
            "status": 200,
            "body": json.dumps({"machine": {"id": "m1", "status": "in_use", "minutesLeft": 22}}),
        },
        {
            "timestamp": "2025-01-01T10:06:00Z",
            "method": "GET",
            "host": "api.example.test",
            "path": "/rooms/r1/machines",
            "status": 200,
            "body": json.dumps({"machine": {"id": "m1", "status": "available", "minutesLeft": None}}),
        },
    ]
    capture.write_text("\n".join(json.dumps(item) for item in lines) + "\n")
    meta = tmp_path / "meta.json"
    meta.write_text(
        json.dumps(
            {
                "run_mode": "live",
                "pinning_verdict": "no pinning detected",
                "screens": "Room view",
                "passes": [
                    {"name": "Explore", "startedAt": "2025-01-01T09:59:00Z", "endedAt": "2025-01-01T10:01:00Z"},
                    {"name": "Monitor pass 1", "startedAt": "2025-01-01T10:05:00Z", "endedAt": "2025-01-01T10:07:00Z"},
                ],
            }
        )
    )
    out = tmp_path / "SUMMARY.md"
    code, written, message = sm.summarize_capture(
        capture, out_path=out, meta_path=meta
    )
    assert code == 0, message
    text = out.read_text()
    section = text.split("## Fields that changed between monitor passes", 1)[1].split("## Unique endpoints", 1)[0]
    assert "`machine.status`" in section
    assert "changed 1 of 1 pass transition(s)" in section
    assert "`machine.minutesLeft`" in section
    assert "types: `null | number`" in section
    assert "`machine.id`" not in section
    assert "in_use" not in section
    assert "available" not in section


def test_static_mode_allows_empty_capture_and_records_header(tmp_path: Path) -> None:
    capture = tmp_path / "empty.jsonl"
    capture.write_text("")
    meta = tmp_path / "meta.json"
    meta.write_text(
        json.dumps({"run_mode": "static", "pinning_verdict": "pinning likely", "screens": "static"})
    )
    out = tmp_path / "SUMMARY.md"
    code, written, message = sm.summarize_capture(
        capture, out_path=out, meta_path=meta, allow_empty=True
    )
    assert code == 0, message
    text = out.read_text()
    assert "**Run mode:** static analysis fallback (`static`)" in text
    assert "**Pinning verdict:** pinning likely" in text
    assert "STATIC_ENDPOINTS.md" in text


def test_cli_meta_and_check_only(tmp_path: Path) -> None:
    out = tmp_path / "SUMMARY.md"
    code = sm.main(
        [
            str(MULTIPASS),
            "--meta",
            str(META),
            "--out",
            str(out),
        ]
    )
    assert code == 0
    text = out.read_text()
    assert "## Fields that changed between monitor passes" in text
    assert "`status`" in text.split("## Fields that changed between monitor passes", 1)[1]
    assert sm.main(["--check-only", "--out", str(out)]) == 0
    dirty = tmp_path / "dirty.md"
    dirty.write_text("API key: sk_live_abcdefghijklmno\n")
    assert sm.main(["--check-only", "--out", str(dirty)]) == 1
