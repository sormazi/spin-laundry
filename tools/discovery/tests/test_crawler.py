from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import List

import pytest

TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import crawl  # noqa: E402

FIXTURES = TOOLS_DIR / "fixtures" / "ui"


def fixture(name: str) -> crawl.Node:
    return crawl.parse_hierarchy((FIXTURES / name).read_text(encoding="utf-8"))


# --- Denylist / allowlist ---------------------------------------------------


@pytest.mark.parametrize(
    "label",
    [
        "Pay $2.25",
        "Start machine",
        "Add funds",
        "Add money",
        "Top up",
        "Checkout",
        "Confirm",
        "Log out",
        "Sign out",
        "Delete machine",
        "Account settings",
        "Share",
        "Rate this app",
        "Buy a cycle",
        "Reload wallet",
        "Activate card",
        "Refund",
        "Subscribe",
    ],
)
def test_denylist_blocks_dangerous_labels(label: str) -> None:
    assert crawl.matches_deny(label) is True
    assert crawl.allowed_by_deny_first(label) is False


@pytest.mark.parametrize(
    "label",
    [
        "Washer 1",
        "Room 204",
        "Machine details",
        "Status",
        "History",
        "Availability",
        "Laundry room",
        "Dryer 3 - Available",
    ],
)
def test_allowlist_matches_safe_labels(label: str) -> None:
    assert crawl.allowed_by_deny_first(label) is True


def test_pay_button_is_never_a_candidate() -> None:
    root = fixture("machine.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "ok"
    assert blocking is None
    labels = [node.label for node in candidates]
    assert "Pay $2.25" not in labels
    assert "Machine details" in labels


def test_start_machine_button_never_tapped_on_room_screen() -> None:
    root = fixture("room.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "ok"
    labels = [node.label for node in candidates]
    assert "Start machine" not in labels
    assert "Washer 1 - Available" in labels
    assert "Dryer 1 - In use" in labels
    assert "Machine history" in labels


def test_deny_dialog_blocks_screen() -> None:
    for name in ("dialog_pay.xml", "dialog_pay_title.xml", "room_dialog.xml"):
        root = fixture(name)
        status, blocking, candidates = crawl.evaluate_screen(root)
        assert status == "blocked", name
        assert blocking is not None
        assert candidates == []


def test_clickable_container_with_child_pay_is_blocked() -> None:
    root = fixture("container_pay.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "blocked"
    assert blocking is not None
    assert "Pay $2.25" in blocking["text"]
    assert candidates == []
    denied = crawl.denied_controls(root)
    assert len(denied) == 1
    assert denied[0].subtree_label() == "Pay $2.25"


def test_clickable_container_with_child_start_cycle_is_blocked() -> None:
    root = fixture("container_start_cycle.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "blocked"
    assert blocking is not None
    assert "Start Cycle" in blocking["text"]
    assert candidates == []


def test_content_desc_only_child_add_funds_is_blocked() -> None:
    root = fixture("container_add_funds_desc.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "blocked"
    assert blocking is not None
    assert "Add funds" in blocking["text"]
    assert candidates == []


def test_resource_id_only_pay_child_is_blocked() -> None:
    root = fixture("container_pay_rid.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "blocked"
    assert blocking is not None
    assert candidates == []
    assert crawl.denied_controls(root)


def test_positive_control_washer_available_child_stays_candidate() -> None:
    root = fixture("container_washer_available.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "ok"
    assert blocking is None
    assert [node.subtree_label() for node in candidates] == ["Washer 3 · Available"]
    assert crawl.denied_controls(root) == []


def test_list_screen_with_deny_row_still_browses_safe_rows() -> None:
    """A list on screen must not disable the per-element deny check."""
    root = fixture("room_mixed_rows.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "ok"
    assert blocking is None
    labels = [node.subtree_label() for node in candidates]
    assert labels == ["Washer 3 · Available"]
    assert "Pay $2.25" not in labels
    denied_labels = [node.subtree_label() for node in crawl.denied_controls(root)]
    assert denied_labels == ["Pay $2.25"]


def test_bottom_sheet_with_deny_phrase_blocks_screen() -> None:
    root = fixture("sheet_pay.xml")
    status, blocking, candidates = crawl.evaluate_screen(root)
    assert status == "blocked"
    assert blocking is not None
    assert "Pay $2.25" in blocking["text"]
    assert "dialog/bottom sheet" in blocking["reason"]
    assert candidates == []


def test_blocked_bottom_sheet_presses_back(tmp_path: Path) -> None:
    root = fixture("sheet_pay.xml")

    class OneScreenBackend(crawl.Backend):
        def __init__(self) -> None:
            self.back_calls = 0
            self.tap_calls = 0

        def current(self) -> crawl.Node:
            return root

        def tap(self, node: crawl.Node) -> None:
            self.tap_calls += 1

        def back(self) -> None:
            self.back_calls += 1

        def scroll(self, node: crawl.Node) -> bool:
            return False

    backend = OneScreenBackend()
    crawler = crawl.Crawler(
        backend,
        out_dir=tmp_path,
        sleep=lambda _seconds: None,
        verbose=False,
    )
    crawler.run()
    assert backend.back_calls >= 1
    assert backend.tap_calls == 0


def test_text_fields_are_never_candidates() -> None:
    xml = """<?xml version="1.0"?>
    <hierarchy><node class="android.widget.EditText" package="com.example.laundry"
      text="Machine room" resource-id="com.example.laundry:id/search" clickable="true"
      enabled="true" bounds="[0,0][100,50]"/></hierarchy>"""
    root = crawl.parse_hierarchy(xml)
    _status, _blocking, candidates = crawl.evaluate_screen(root)
    assert candidates == []


# --- Screen identity / loop detection ---------------------------------------


def test_screen_signature_is_stable_and_text_sensitive() -> None:
    a = fixture("room.xml")
    b = fixture("room.xml")
    c = fixture("machine.xml")
    assert crawl.screen_signature(a) == crawl.screen_signature(b)
    assert crawl.screen_signature(a) != crawl.screen_signature(c)


def test_fixture_crawl_visits_all_reachable_screens_and_avoids_loops(tmp_path: Path) -> None:
    backend = crawl.FixtureBackend(FIXTURES)
    crawler = crawl.Crawler(
        backend,
        max_taps=40,
        max_depth=4,
        timeout_seconds=30,
        out_dir=tmp_path,
        sleep=lambda _seconds: None,
        verbose=False,
    )
    result = crawler.run()
    first = result["passes"][0]
    assert first["screens_visited"] >= 4
    log_lines = [
        json.loads(line)
        for line in (tmp_path / "crawl_log.jsonl").read_text().splitlines()
        if line.strip()
    ]
    screen_sigs = [e["signature"] for e in log_lines if e.get("event") == "screen"]
    assert len(screen_sigs) == len(set(screen_sigs)), "each screen logged once per pass"
    # Never tap a deny label.
    for entry in log_lines:
        if entry.get("event") == "tap" and entry.get("action") in ("tap", "would-tap"):
            assert not crawl.matches_deny(entry["selector"]), entry
    screen_map = (tmp_path / "screen_map.md").read_text()
    assert "Laundry" in screen_map
    assert "Lower Level Laundry" in screen_map


def test_loop_detection_skips_already_visited_target() -> None:
    class LoopBackend(crawl.Backend):
        def __init__(self) -> None:
            self.root = fixture("home.xml")
            self.state = "a"

        def current(self) -> crawl.Node:
            return self.root

        def tap(self, node: crawl.Node) -> None:
            self.state = "b"

        def back(self) -> None:
            self.state = "a"

        def scroll(self, node: crawl.Node) -> bool:
            return False

    backend = LoopBackend()
    original_tap = backend.tap
    calls: List[str] = []

    def tap(node: crawl.Node) -> None:
        calls.append(node.label)
        original_tap(node)
        if len(calls) >= 2:
            backend.state = "b"

    backend.tap = tap  # type: ignore[method-assign]
    crawler = crawl.Crawler(backend, max_taps=10, out_dir=Path("/tmp/crawl-loop-test"), verbose=False, sleep=lambda s: None)
    result = crawler.run()
    assert result["passes"][0]["taps"] <= 10
    # repeated taps of the same selector on a screen are skipped
    assert len(calls) <= 2


# --- Dry-run ----------------------------------------------------------------


def test_dry_run_makes_no_taps_and_reports_each(tmp_path: Path) -> None:
    backend = crawl.FixtureBackend(FIXTURES)
    crawler = crawl.Crawler(
        backend,
        max_taps=40,
        out_dir=tmp_path,
        dry_run=True,
        sleep=lambda _seconds: None,
        verbose=False,
    )
    result = crawler.run()
    assert backend.tap_history == []
    entries = [
        json.loads(line)
        for line in (tmp_path / "crawl_log.jsonl").read_text().splitlines()
        if line.strip()
    ]
    would_taps = [e for e in entries if e.get("action") == "would-tap"]
    assert would_taps, "dry run should report would-tap entries"
    real_taps = [e for e in entries if e.get("action") == "tap"]
    assert real_taps == []
    assert result["taps"] >= len(would_taps)
    assert result["taps"] == len(
        [
            e
            for e in entries
            if e.get("event") == "tap" and e.get("action") != "skip"
        ]
    )


def test_dry_run_with_mocked_uiautomator_device(tmp_path: Path) -> None:
    import types

    taps: List[str] = []
    xml = (FIXTURES / "home.xml").read_text(encoding="utf-8")

    class FakeDevice:
        def dump_hierarchy(self) -> str:
            return xml

        def click(self, x: int, y: int) -> None:
            taps.append(f"click:{x},{y}")

        def press(self, key: str) -> None:
            taps.append(f"press:{key}")

        def swipe(self, *args, **kwargs) -> None:
            taps.append("swipe")

        def app_start(self, package: str) -> None:
            taps.append(f"app_start:{package}")

    class FakeU2(types.ModuleType):
        def connect(self, serial=None):
            return FakeDevice()

    fake_module = FakeU2("uiautomator2")
    sys.modules["uiautomator2"] = fake_module
    try:
        backend = crawl.DeviceBackend(package="com.example.laundry")
        crawler = crawl.Crawler(
            backend,
            package="com.example.laundry",
            dry_run=True,
            max_taps=10,
            out_dir=tmp_path,
            verbose=False,
            sleep=lambda _seconds: None,
        )
        crawler.run()
        assert taps == [], "dry run must not click/swipe/press on the device"
    finally:
        sys.modules.pop("uiautomator2", None)


# --- Monitor interval -------------------------------------------------------


def test_monitor_interval_is_at_least_five_minutes(tmp_path: Path) -> None:
    backend = crawl.FixtureBackend(FIXTURES)
    sleeps: List[float] = []
    crawler = crawl.Crawler(
        backend,
        max_taps=2,
        out_dir=tmp_path,
        monitor_passes=3,
        monitor_interval=5,
        sleep=lambda seconds: sleeps.append(seconds),
        verbose=False,
    )
    assert crawler.monitor_interval >= crawl.MIN_MONITOR_INTERVAL
    crawler.run()
    assert sleeps == [300.0, 300.0]
