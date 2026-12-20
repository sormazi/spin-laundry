#!/usr/bin/env python3
"""Guided UI crawler for the laundry app on the discovery emulator.

Safety model (deny-before-allow):
  * DENY_PHRASES (case-insensitive) always block a tap/dialog. If the current
    screen shows a deny phrase in a dialog title/button, the crawler presses
    Back and records the screen as "blocked".
  * ALLOW_KEYWORDS are the only texts that make a clickable element tappable.
    List items inside a scrollable container are also allowed when their text
    has no deny phrase.
  * Text fields are never typed into.
  * The crawler never logs personal data: only screen names derived from
    resource-ids/labels and the tap decision metadata.

Modes:
  --dry-run          print every tap the crawler would make; no taps at all.
  --fixture-dir DIR  drive the crawler from saved uiautomator XML dumps
                     (tools/discovery/fixtures/ui/) instead of a device.
  --monitor-passes N re-open the root flow N times, sleeping
                     --monitor-interval seconds (minimum 300) between passes.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
import xml.etree.ElementTree as ET
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_LOG_DIR = Path("captures")
DEFAULT_FIXTURE_DIR = SCRIPT_DIR / "fixtures" / "ui"
MIN_MONITOR_INTERVAL = 300  # never poll more often than every 5 minutes

# --- Easy-to-edit safety lists (keep them at the top) -----------------------

DENY_PHRASES: Tuple[str, ...] = (
    "pay",
    "payment",
    "add funds",
    "add money",
    "reload",
    "top up",
    "wallet",
    "card",
    "checkout",
    "purchase",
    "buy",
    "start",
    "vend",
    "confirm",
    "activate",
    "subscribe",
    "refund",
    "delete",
    "remove",
    "logout",
    "log out",
    "sign out",
    "account",
    "password",
    "settings",
    "promo",
    "share",
    "rate",
)

ALLOW_KEYWORDS: Tuple[str, ...] = (
    "location",
    "room",
    "building",
    "laundry",
    "machine",
    "washer",
    "dryer",
    "status",
    "history",
    "availability",
    "details",
)

DEFAULT_MAX_DEPTH = 4
DEFAULT_MAX_TAPS = 80
DEFAULT_TIMEOUT_SECONDS = 300


def now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def _normalize(text: str) -> str:
    return " ".join((text or "").split()).lower()


def _match_normalize(text: str) -> str:
    """Normalize text for safety matching, including resource-id separators."""
    lowered = _normalize(text)
    if not lowered:
        return ""
    return " ".join(re.sub(r"[_\-./:]+", " ", lowered).split())


def _contains_phrase(text: str, phrase: str) -> bool:
    lowered = _match_normalize(text)
    if not lowered:
        return False
    if " " in phrase:
        return phrase in lowered
    return re.search(rf"\b{re.escape(phrase)}\b", lowered) is not None


def matches_deny(text: str) -> bool:
    return any(_contains_phrase(text, phrase) for phrase in DENY_PHRASES)


def matches_allow(text: str) -> bool:
    lowered = _normalize(text)
    if not lowered:
        return False
    return any(
        re.search(rf"(?<![a-z]){re.escape(keyword)}", lowered) is not None
        for keyword in ALLOW_KEYWORDS
    )


ALLOW_CONTEXT_KEYWORDS: Tuple[str, ...] = (
    "laundry",
    "room",
    "rooms",
    "machine",
    "machines",
    "washer",
    "dryer",
    "location",
    "locations",
    "status",
    "history",
    "availability",
    "details",
)


def _allowed(text: str, context: str = "") -> bool:
    """Allowlist match: explicit keyword in the label, or a plain label on a
    screen whose context (title/allowlisted buttons) mentions a laundry noun."""
    if not text or matches_deny(text):
        return False
    if matches_allow(text):
        return True
    if context and matches_allow(context):
        return True
    return False


def allowed_by_deny_first(text: str) -> bool:
    """Allowlist decision that can never override the denylist."""
    if not text or matches_deny(text):
        return False
    return matches_allow(text)


# --- UI hierarchy parsing ---------------------------------------------------


class Node:
    def __init__(self, attrib: Dict[str, str], parent: Optional["Node"] = None) -> None:
        self.attrib = attrib
        self.parent = parent
        self.children: List["Node"] = []

    @property
    def text(self) -> str:
        return self.attrib.get("text", "") or ""

    @property
    def desc(self) -> str:
        return self.attrib.get("content-desc", "") or ""

    @property
    def rid(self) -> str:
        return self.attrib.get("resource-id", "") or ""

    @property
    def cls(self) -> str:
        return self.attrib.get("class", "") or ""

    @property
    def package(self) -> str:
        return self.attrib.get("package", "") or ""

    @property
    def clickable(self) -> bool:
        return self.attrib.get("clickable", "false").lower() == "true"

    @property
    def scrollable(self) -> bool:
        return self.attrib.get("scrollable", "false").lower() == "true"

    @property
    def checked(self) -> bool:
        return self.attrib.get("checked", "false").lower() == "true"

    @property
    def selected(self) -> bool:
        return self.attrib.get("selected", "false").lower() == "true"

    @property
    def enabled(self) -> bool:
        return self.attrib.get("enabled", "true").lower() != "false"

    def bounds(self) -> Tuple[int, int, int, int]:
        raw = self.attrib.get("bounds", "")
        match = re.match(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", raw)
        if not match:
            return (0, 0, 0, 0)
        return tuple(int(part) for part in match.groups())  # type: ignore[return-value]

    def center(self) -> Tuple[int, int]:
        x1, y1, x2, y2 = self.bounds()
        return (x1 + x2) // 2, (y1 + y2) // 2

    @property
    def label(self) -> str:
        return " ".join(part for part in (self.text, self.desc) if part).strip()

    def label_or_rid(self) -> str:
        return " ".join(part for part in (self.text, self.desc, self.rid) if part).strip()

    def is_editable(self) -> bool:
        if "EditText" in self.cls:
            return True
        if self.attrib.get("password", "false").lower() == "true":
            return True
        if self.attrib.get("editable", "false").lower() == "true":
            return True
        return False

    def descendants(self) -> Iterable["Node"]:
        for child in self.children:
            yield child
            yield from child.descendants()

    def walk(self) -> Iterable["Node"]:
        yield self
        yield from self.descendants()

    def collect_texts(self) -> List[str]:
        return [
            node.label
            for node in self.walk()
            if node.label and not node.is_editable()
        ]

    def subtree_label(self) -> str:
        """Visible text/description of this node and all non-editable descendants."""
        return " ".join(t for t in self.collect_texts() if t).strip()

    def subtree_deny_text(self) -> str:
        """Text, content-descriptions and resource-ids for deny checks.

        Editable text is deliberately excluded so credentials are never read.
        Resource-ids are included so a clickable container whose id says
        ``pay_button`` is blocked even when its label is empty.
        """
        parts = [t for t in self.collect_texts() if t]
        for node in self.walk():
            if node.rid:
                parts.append(node.rid)
        return " ".join(parts).strip()

    def is_denied(self) -> bool:
        return matches_deny(self.subtree_deny_text())


def _build_node(element: ET.Element, parent: Optional[Node]) -> Node:
    node = Node(dict(element.attrib), parent)
    for child in element:
        if child.tag == "node":
            node.children.append(_build_node(child, node))
    return node


def parse_hierarchy(xml_text: str) -> Node:
    try:
        root_element = ET.fromstring(xml_text)
    except ET.ParseError as error:
        raise ValueError(f"Invalid UI hierarchy XML: {error}") from error
    if root_element.tag == "node":
        return _build_node(root_element, None)
    for child in root_element.iter("node"):
        return _build_node(child, None)
    return Node({}, None)


def screen_signature(root: Node) -> str:
    """Identity of a screen: package/activity + hash of visible texts and rids."""
    package = ""
    activity = ""
    texts: List[str] = []
    rids: List[str] = []
    for node in root.walk():
        if node.package and not package:
            package = node.package
        if node.cls:
            activity += node.cls + ";"
        if node.rid:
            rids.append(node.rid)
        if node.label and not node.is_editable():
            texts.append(_normalize(node.label))
    payload = json.dumps(
        {
            "pkg": package,
            "texts": sorted(texts),
            "rids": sorted(rids),
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    digest = hashlib.sha1(payload.encode("utf-8")).hexdigest()[:12]
    return f"{package or 'unknown'}:{digest}"


def _node_identifier(node: Node) -> str:
    for part in (node.rid, node.label):
        if part:
            return part
    return f"{node.cls}@{node.attrib.get('bounds', '')}"


def _candidate_selector(node: Node) -> str:
    if node.rid:
        return f"id:{node.rid}"
    if node.text:
        return f"text:{node.text}"
    if node.desc:
        return f"desc:{node.desc}"
    return f"class:{node.cls}:{node.attrib.get('bounds', '')}"


def find_node_by_selector(root: Node, selector: str) -> Optional[Node]:
    """Find a node matching a selector produced by _candidate_selector."""
    prefix, _, value = selector.partition(":")
    for node in root.walk():
        if prefix == "id" and node.rid == value:
            return node
        if prefix == "text" and node.text == value:
            return node
        if prefix == "desc" and node.desc == value:
            return node
        if prefix == "class" and selector == f"class:{node.cls}:{node.attrib.get('bounds', '')}":
            return node
    return None


def _has_signature(selector: str, signature: str) -> bool:
    if selector.startswith("id:"):
        return selector[len("id:"):] == signature
    if selector.startswith("text:"):
        return selector[len("text:"):] == signature
    if selector.startswith("desc:"):
        return selector[len("desc:"):] == signature
    return selector == signature


def derive_screen_name(root: Node, fallback: str = "Screen") -> str:
    labels: List[str] = []
    for node in root.walk():
        if not node.is_editable() and node.label and not matches_deny(node.label):
            cleaned = " ".join(node.label.split())
            if cleaned and len(cleaned) <= 60 and cleaned not in labels:
                labels.append(cleaned)
        if len(labels) >= 4:
            break
    if not labels:
        return fallback
    return " / ".join(labels)


def _is_dialog_container(node: Node) -> bool:
    cls_l = node.cls.lower()
    if "dialog" in cls_l or "bottomsheet" in cls_l:
        return True
    tokens = re.split(r"[_\-./:]+", node.rid.lower())
    return any(token in ("dialog", "sheet", "modal") for token in tokens if token)


def find_dialog(root: Node) -> Optional[Node]:
    """Return a dialog/bottom-sheet container if one is on screen."""
    title_node: Optional[Node] = None
    dialog_node: Optional[Node] = None
    for node in root.walk():
        if title_node is None and node.rid.endswith(":id/alertTitle"):
            title_node = node
        if dialog_node is None and _is_dialog_container(node):
            dialog_node = node
    if dialog_node is not None:
        # Prefer an ancestor that also carries dialog buttons.
        container = dialog_node
        parent = container.parent
        while parent is not None:
            if any(
                n.rid.endswith(":id/button1") or n.rid.endswith(":id/button2")
                for n in parent.walk()
            ):
                container = parent
                break
            parent = parent.parent
        return container
    if title_node is not None:
        return root
    return None


def detect_blocking_dialog(root: Node) -> Optional[Dict[str, str]]:
    dialog = find_dialog(root)
    if dialog is None:
        return None
    best: Optional[Dict[str, str]] = None
    for node in dialog.walk():
        # Subtree-aware: a dialog/bottom-sheet button label may live in a child.
        # Pick the shortest matching label (the specific button/title) rather
        # than the whole dialog's text, so logs stay concise and non-personal.
        label = " ".join(t for t in node.collect_texts() if t)
        deny_text = node.subtree_deny_text()
        if deny_text and matches_deny(deny_text):
            shown = label or node.rid or node.cls
            if best is None or len(shown) < len(best["text"]):
                best = {"text": shown, "reason": "deny phrase in dialog/bottom sheet"}
    return best


def denied_controls(root: Node) -> List[Node]:
    """Clickable/enabled controls that must never be tapped (subtree-aware)."""
    denied: List[Node] = []
    for node in root.walk():
        if not node.clickable or not node.enabled:
            continue
        if node.is_editable() or any(child.is_editable() for child in node.descendants()):
            continue
        if node.is_denied():
            denied.append(node)
    return denied


def evaluate_screen(
    root: Node,
) -> Tuple[str, Optional[Dict[str, str]], List[Node]]:
    """Return (status, blocking_dialog, candidates) for one screen.

    Deny-before-allow is enforced per candidate on the candidate's whole
    subtree (text, content-desc and resource-ids), with no list/allow bypass.
    Dialogs and bottom sheets containing a deny phrase always block the screen.
    """
    blocking = detect_blocking_dialog(root)
    if blocking is not None:
        return "blocked", blocking, []
    denied = denied_controls(root)
    screen_text = " ".join(root.collect_texts())
    list_items = [
        node
        for node in root.walk()
        if node.clickable
        and node.enabled
        and node.subtree_label()
        and not node.is_editable()
        and any(ancestor.scrollable for ancestor in _ancestors(node))
    ]
    context = " ".join(
        [screen_text]
        + [
            node.subtree_label()
            for node in root.walk()
            if node.clickable and matches_allow(node.subtree_label())
        ]
    )
    candidates: List[Tuple[int, int, Node]] = []
    order = 0
    for node in root.walk():
        if not node.clickable or not node.enabled:
            continue
        if node.is_editable() or any(child.is_editable() for child in node.descendants()):
            continue
        # Prefer tapping specific clickable children over a wrapping container.
        if any(child.clickable for child in node.descendants()):
            continue
        # Subtree-aware label: a clickable container with no own text inherits
        # its child TextView's text so it cannot pose as a safe scroll-list row.
        label = " ".join(t for t in node.collect_texts() if t)
        if not label:
            continue
        # Deny check runs on every candidate; never bypass for lists/allowlist.
        if node.is_denied():
            continue
        in_scroll = any(ancestor.scrollable for ancestor in _ancestors(node))
        if matches_allow(label):
            decision = "allowlist"
        elif in_scroll:
            decision = "scroll-list"
        elif _allowed(label, context):
            decision = "allowlist"
        else:
            continue
        if node.checked:
            continue
        candidates.append((0 if decision == "allowlist" else 1, order, node))
        order += 1
    candidates.sort(key=lambda item: (item[0], item[1]))
    # De-duplicate by label + selector.
    seen = set()
    unique: List[Node] = []
    for _, _, node in candidates:
        key = (node.subtree_label(), node.rid, node.attrib.get("bounds", ""))
        if key in seen:
            continue
        seen.add(key)
        unique.append(node)
    if not unique and denied:
        first = denied[0]
        return (
            "blocked",
            {
                "text": first.subtree_label() or first.rid or first.cls,
                "reason": "deny phrase in interactive element",
            },
            [],
        )
    return "ok", None, unique


def _ancestors(node: Node) -> Iterable[Node]:
    current = node.parent
    while current is not None:
        yield current
        current = current.parent


# --- Backends ---------------------------------------------------------------


class Backend:
    """Interface implemented by the device and fixture backends."""

    def current(self) -> Node:  # pragma: no cover - interface
        raise NotImplementedError

    def tap(self, node: Node) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def back(self) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def scroll(self, node: Node) -> bool:  # pragma: no cover - interface
        raise NotImplementedError

    def launches(self) -> int:  # pragma: no cover - interface
        return 0

    def launch(self, package: str) -> bool:  # pragma: no cover - interface
        return False


class DeviceBackend(Backend):
    """uiautomator2-backed backend for the booted discovery emulator."""

    def __init__(self, package: Optional[str] = None, serial: Optional[str] = None) -> None:
        import uiautomator2 as u2  # imported lazily so fixture mode needs no device

        self._u2 = u2
        self._device = u2.connect(serial) if serial else u2.connect()
        self.package = package
        self._launches = 0
        if not self.package:
            try:
                self.package = self._device.app_current().get("package")
            except Exception:
                self.package = None

    def current(self) -> Node:
        return parse_hierarchy(self._device.dump_hierarchy())

    def tap(self, node: Node) -> None:
        x, y = node.center()
        self._device.click(x, y)

    def back(self) -> None:
        self._device.press("back")

    def scroll(self, node: Node) -> bool:
        x1, y1, x2, y2 = node.bounds()
        if x2 <= x1 or y2 <= y1:
            return False
        cx = (x1 + x2) // 2
        top = y1 + (y2 - y1) // 4
        bottom = y1 + (y2 - y1) * 3 // 4
        self._device.swipe(cx, bottom, cx, top, duration=0.3)
        return True

    def launches(self) -> int:
        return self._launches

    def launch(self, package: str) -> bool:
        try:
            self._device.app_start(package)
            self._launches += 1
            return True
        except Exception:
            return False


def _selector_matches(candidates: Sequence[Node], selector: str) -> Optional[Node]:
    for node in candidates:
        for candidate in (
            f"id:{node.rid}" if node.rid else "",
            f"text:{node.text}" if node.text else "",
            f"desc:{node.desc}" if node.desc else "",
            f"class:{node.cls}:{node.attrib.get('bounds', '')}",
        ):
            if candidate and _has_signature(selector, signature=_strip_prefix(candidate)):
                return node
    return None


def _strip_prefix(candidate: str) -> str:
    for prefix in ("id:", "text:", "desc:"):
        if candidate.startswith(prefix):
            return candidate[len(prefix):]
    return candidate


SCREEN_RESOURCE_RE = re.compile(r"android:id/(content|navigation|title|dialog|root|screen|main|list)\b")


class FixtureBackend(Backend):
    """Drive the crawler from saved uiautomator XML dumps.

    A fixture directory contains XML files plus a `manifest.json` describing
    transitions keyed by the selector of the tapped element (resource-id, text
    or content-desc):

      {
        "start": "home.xml",
        "launch_package": "com.example.laundry",
        "screens": {"home.xml": {"back": "home.xml"}},
        "transitions": {
          "home.xml": {"text:Foo Laundry": "location.xml"}
        },
        "scroll_transitions": {"list.xml": {"after_scroll": "list_end.xml"}}
      }
    """

    def __init__(self, fixture_dir: Path, manifest: Optional[Dict[str, Any]] = None) -> None:
        self.fixture_dir = fixture_dir
        if manifest is None:
            manifest_path = fixture_dir / "manifest.json"
            if manifest_path.exists():
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            else:
                manifest = {}
        self.manifest = manifest or {}
        self.screens = self.manifest.get("screens", {})
        self.transitions = self.manifest.get("transitions", {})
        self.scroll_transitions = self.manifest.get("scroll_transitions", {})
        self.start = self.manifest.get("start")
        if not self.start:
            xml_files = sorted(path.name for path in fixture_dir.glob("*.xml"))
            if not xml_files:
                raise FileNotFoundError(f"No XML fixtures in {fixture_dir}")
            self.start = xml_files[0]
        self.current_file = self.start
        self._launches = 0
        self._cache: Dict[str, Node] = {}
        self.tap_history: List[str] = []
        self.scroll_counts: Dict[str, int] = {}

    def _load(self, name: str) -> Node:
        if name not in self._cache:
            path = self.fixture_dir / name
            self._cache[name] = parse_hierarchy(path.read_text(encoding="utf-8"))
        return self._cache[name]

    def current(self) -> Node:
        return self._load(self.current_file)

    def _match(self, selector: str, root: Node) -> Optional[Node]:
        for node in root.walk():
            if node.is_editable():
                continue
            candidates = [
                f"id:{node.rid}" if node.rid else "",
                f"text:{node.text}" if node.text else "",
                f"desc:{node.desc}" if node.desc else "",
                f"class:{node.cls}:{node.attrib.get('bounds', '')}",
            ]
            if selector in candidates:
                return node
        return None

    def tap(self, node: Node) -> None:
        root = self.current()
        mapping = self.transitions.get(self.current_file, {})
        next_file: Optional[str] = None
        for selector in self._selectors(node):
            if selector in mapping:
                next_file = mapping[selector]
                break
        self.tap_history.append(f"{self.current_file}->{next_file or self.current_file}")
        if next_file:
            self.current_file = next_file

    def _selectors(self, node: Node) -> List[str]:
        selectors = []
        if node.rid:
            selectors.append(f"id:{node.rid}")
        if node.text:
            selectors.append(f"text:{node.text}")
        if node.desc:
            selectors.append(f"desc:{node.desc}")
        return selectors

    def back(self) -> None:
        back_target = self.screens.get(self.current_file, {}).get("back")
        if back_target:
            self.current_file = back_target
            return
        for entry in reversed(self.tap_history):
            source, _, target = entry.partition("->")
            if target == self.current_file and source and source != target:
                self.current_file = source
                return

    def scroll(self, node: Node) -> bool:
        count = self.scroll_counts.get(self.current_file, 0)
        if count >= 1:
            return False
        self.scroll_counts[self.current_file] = count + 1
        mapping = self.scroll_transitions.get(self.current_file, {})
        next_file = mapping.get("after_scroll")
        if next_file:
            self.current_file = next_file
        return True

    def launches(self) -> int:
        return self._launches

    def launch(self, package: str) -> bool:
        self._launches += 1
        self.current_file = self.start
        return True


# --- Crawler ----------------------------------------------------------------


class Crawler:
    def __init__(
        self,
        backend: Backend,
        *,
        package: Optional[str] = None,
        max_depth: int = DEFAULT_MAX_DEPTH,
        max_taps: int = DEFAULT_MAX_TAPS,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        dry_run: bool = False,
        out_dir: Path = DEFAULT_LOG_DIR,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        monitor_passes: int = 1,
        monitor_interval: float = MIN_MONITOR_INTERVAL,
        verbose: bool = True,
    ) -> None:
        self.backend = backend
        self.package = package or getattr(backend, "package", None)
        self.max_depth = max_depth
        self.max_taps = max_taps
        self.timeout_seconds = timeout_seconds
        self.dry_run = dry_run
        self.out_dir = out_dir
        self.clock = clock
        self.sleep = sleep
        self.monitor_passes = max(1, monitor_passes)
        self.monitor_interval = max(MIN_MONITOR_INTERVAL, monitor_interval)
        self.verbose = verbose
        self.started_at = self.clock()
        self.pass_results: List[Dict[str, Any]] = []
        self.tap_count = 0
        self.skipped_count = 0
        self.new_screens = 0
        self.visited_nodes: Dict[str, List[str]] = {}
        self.screen_names: Dict[str, str] = {}
        self.tree_children: Dict[str, List[Tuple[str, str]]] = {}
        self.screens_visited = 0
        self.log_handle = None
        self._paths: Dict[str, List[str]] = {}
        self._root_signature: Optional[str] = None

    # -- logging ---------------------------------------------------------

    def _log(self, entry: Dict[str, Any]) -> None:
        record = {"ts": now_iso(), "pass": self.current_pass_label, **entry}
        self._log_records.append(record)
        if self.log_handle is not None:
            self.log_handle.write(json.dumps(record, ensure_ascii=False) + "\n")
            self.log_handle.flush()
        if self.verbose:
            self._print_entry(record)

    def _print_entry(self, record: Dict[str, Any]) -> None:
        kind = record.get("event")
        if kind == "screen":
            status = record.get("status")
            extra = ""
            if status == "blocked":
                extra = f" ({record.get('reason', 'blocked')})"
            print(
                f"[{record['pass']}] screen `{record['name']}` ({record['signature']}) "
                f"status={status} candidates={len(record.get('candidates', []))}{extra}"
            )
        elif kind == "tap":
            action = record.get("action")
            selector = record.get("selector", "")
            if action == "tap":
                print(
                    f"[{record['pass']}]   tap {selector} ({record.get('decision')})"
                )
            elif action == "would-tap":
                print(
                    f"[{record['pass']}]   would tap {selector} ({record.get('decision')})"
                )
            elif action == "skip":
                print(
                    f"[{record['pass']}]   skip {selector}: {record.get('reason')}"
                )

    # -- navigation helpers ---------------------------------------------

    def _wait_for_change(self, previous_signature: str, timeout: float = 1.5) -> Node:
        deadline = self.clock() + timeout
        root = self.backend.current()
        while screen_signature(root) == previous_signature and self.clock() < deadline:
            time.sleep(0.2)
            root = self.backend.current()
        return root

    def _safe_back(self, previous_signature: Optional[str]) -> None:
        if self.dry_run:
            return
        self.backend.back()
        if previous_signature is not None:
            root = self.backend.current()
            if screen_signature(root) == previous_signature:
                # One more attempt for slow transitions.
                self.backend.back()

    def _launch_root(self) -> Node:
        if self.dry_run:
            return self.backend.current()
        if self.package and hasattr(self.backend, "launch"):
            if self.backend.launches() == 0 or self.current_pass_index > 0:
                self.backend.launch(self.package)
        return self.backend.current()

    # -- exploration -----------------------------------------------------

    def _explore(self) -> Dict[str, Any]:
        queue: deque = deque()
        root = self._launch_root()
        root_sig = screen_signature(root)
        self._root_signature = root_sig
        self._paths[root_sig] = []
        queue.append((root_sig, None, 0, "Root"))
        blocked_screens = 0
        taps_at_start = self.tap_count
        skipped_at_start = self.skipped_count
        self._log(
            {
                "event": "crawl_start",
                "dry_run": self.dry_run,
                "max_depth": self.max_depth,
                "max_taps": self.max_taps,
                "timeout_seconds": self.timeout_seconds,
            }
        )
        while queue:
            if self.clock() - self.started_at > self.timeout_seconds:
                self._log({"event": "timeout", "after_seconds": self.timeout_seconds})
                break
            if self.tap_count >= self.max_taps:
                self._log({"event": "max_taps_reached", "max_taps": self.max_taps})
                break
            signature, parent_sig, depth, _fallback_name = queue.popleft()
            if depth > self.max_depth:
                continue
            root = self.backend.current()
            if not self.dry_run and depth > 0 and screen_signature(root) != signature:
                # The device may be on a child screen; return to the root and
                # re-walk the recorded path of selectors.
                current = self._return_to_root()
                path = self._paths.get(signature, [])
                for selector in path:
                    if screen_signature(current) == signature:
                        break
                    node = find_node_by_selector(current, selector)
                    if node is None:
                        break
                    self.backend.tap(node)
                    current = self._wait_for_change(screen_signature(current))
                root = current
            if self.dry_run and depth > 0 and screen_signature(root) != signature:
                # Dry-run fixture mode: navigate by tapping (fixtures are free).
                current = self._return_to_root()
                path = self._paths.get(signature, [])
                for selector in path:
                    if screen_signature(current) == signature:
                        break
                    node = find_node_by_selector(current, selector)
                    if node is None:
                        break
                    self.backend.tap(node)
                    current = self.backend.current()
                root = current
            if screen_signature(root) != signature:
                self._log(
                    {
                        "event": "navigation_mismatch",
                        "expected": signature,
                        "actual": screen_signature(root),
                        "dry_run": self.dry_run,
                    }
                )
                continue
            status, blocking, candidates = evaluate_screen(root)
            name = self._name_for(signature, root)
            if signature not in self.visited_nodes:
                self.visited_nodes[signature] = []
                self.new_screens += 1
                self.screens_visited += 1
                self.screen_names[signature] = name
                if parent_sig is not None and signature != root_sig:
                    children = self.tree_children.setdefault(parent_sig, [])
                    if not any(child_sig == signature for _, child_sig, _ in children):
                        children.append((name, signature, depth))
                self._log(
                    {
                        "event": "screen",
                        "signature": signature,
                        "name": name,
                        "status": status,
                        "depth": depth,
                        "reason": blocking["text"] if blocking else "",
                        "candidates": [_candidate_selector(node) for node in candidates],
                    }
                )
                for denied_node in denied_controls(root):
                    self.skipped_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "skip",
                            "selector": _candidate_selector(denied_node),
                            "label": denied_node.subtree_label(),
                            "reason": "blocked: deny phrase",
                        }
                    )
            if status == "blocked":
                blocked_screens += 1
                self._log(
                    {
                        "event": "screen_blocked",
                        "signature": signature,
                        "name": name,
                        "reason": blocking["text"] if blocking else "deny phrase",
                    }
                )
                if not self.dry_run:
                    self._safe_back(parent_sig)
                continue
            if depth >= self.max_depth:
                self._log({"event": "skip", "reason": "max depth reached", "depth": depth})
                if not self.dry_run and parent_sig is not None:
                    self._safe_back(parent_sig)
                continue

            # Scroll each scrollable list once.
            scrolled = False
            for node in root.walk():
                if not node.scrollable:
                    continue
                selector = f"scroll:{node.rid or node.cls}"
                if self.dry_run:
                    self._log(
                        {
                            "event": "tap",
                            "action": "would-scroll",
                            "selector": selector,
                            "decision": "scroll",
                        }
                    )
                    self.tap_count += 1
                elif not scrolled and self.backend.scroll(node):
                    scrolled = True
                    self.tap_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "scroll",
                            "selector": selector,
                            "decision": "scroll",
                        }
                    )
                    root = self.backend.current()
                    status, blocking, candidates = evaluate_screen(root)
                    new_sig = self._register_screen(
                        root, parent_sig=signature, depth=depth
                    )
                    if status == "blocked":
                        blocked_screens += 1
                        self._log(
                            {
                                "event": "screen_blocked",
                                "signature": new_sig,
                                "name": self._name_for(new_sig, root),
                                "reason": blocking["text"] if blocking else "deny phrase",
                            }
                        )
                        self._safe_back(parent_sig)
                        continue
                    if self.tap_count < self.max_taps:
                        queue.append((new_sig, signature, depth + 1, selector))
                break  # one scrollable container per screen pass

            for node in candidates:
                if self.tap_count >= self.max_taps:
                    self._log({"event": "max_taps_reached", "max_taps": self.max_taps})
                    break
                selector = _candidate_selector(node)
                label = node.subtree_label()
                decision = "allowlist" if matches_allow(label) else "scroll-list"
                if node.is_denied():
                    self.skipped_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "skip",
                            "selector": selector,
                            "reason": "deny phrase",
                        }
                    )
                    continue
                if selector in self.visited_nodes.get(signature, []):
                    self.skipped_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "skip",
                            "selector": selector,
                            "reason": "already tapped on this screen",
                        }
                    )
                    continue
                if self.dry_run:
                    self.tap_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "would-tap",
                            "selector": selector,
                            "decision": decision,
                        }
                    )
                    continue
                before = screen_signature(self.backend.current())
                self.backend.tap(node)
                self.tap_count += 1
                self.visited_nodes.setdefault(signature, []).append(selector)
                self._log(
                    {
                        "event": "tap",
                        "action": "tap",
                        "selector": selector,
                        "decision": decision,
                    }
                )
                after_root = self._wait_for_change(before)
                after_sig = screen_signature(after_root)
                if after_sig == before:
                    continue
                if after_sig in self.visited_nodes:
                    self.skipped_count += 1
                    self._log(
                        {
                            "event": "tap",
                            "action": "skip",
                            "selector": selector,
                            "reason": "loop detected",
                            "target": after_sig,
                        }
                    )
                else:
                    self._paths[after_sig] = self._paths.get(signature, []) + [selector]
                    queue.append((after_sig, signature, depth + 1, selector))
                # Return to the parent screen so remaining candidates can be tried.
                if not self._return_to(signature):
                    break
            if not self.dry_run and signature != root_sig and depth > 0:
                # Nothing else to do at depth > 0; the next queue item re-navigates.
                pass

        return {
            "screens_visited": len(self.visited_nodes),
            "new_screens": self.new_screens,
            "blocked_screens": blocked_screens,
            "taps": self.tap_count - taps_at_start,
            "skipped": self.skipped_count - skipped_at_start,
        }

    def _return_to_root(self, attempts: int = 8) -> Node:
        root = self.backend.current()
        if not self._root_signature:
            self._root_signature = screen_signature(root)
            return root
        for _ in range(attempts):
            if screen_signature(root) == self._root_signature:
                return root
            self.backend.back()
            root = self.backend.current()
        return root

    def _return_to(self, target_signature: str, taps_used: int = 0, attempts: int = 4) -> bool:
        if self.dry_run:
            return True
        for _ in range(attempts):
            root = self.backend.current()
            if screen_signature(root) == target_signature:
                return True
            self.backend.back()
        return screen_signature(self.backend.current()) == target_signature

    def _register_screen(self, root: Node, *, parent_sig: Optional[str], depth: int) -> str:
        signature = screen_signature(root)
        if signature not in self.visited_nodes:
            self.visited_nodes[signature] = []
            self.new_screens += 1
            self.screens_visited += 1
            name = self._name_for(signature, root)
            self.screen_names[signature] = name
            if parent_sig is not None:
                self.tree_children.setdefault(parent_sig, []).append((name, signature, depth))
            status, blocking, candidates = evaluate_screen(root)
            self._log(
                {
                    "event": "screen",
                    "signature": signature,
                    "name": name,
                    "status": status,
                    "depth": depth,
                    "reason": blocking["text"] if blocking else "",
                    "candidates": [_candidate_selector(node) for node in candidates],
                }
            )
        return signature

    def _name_for(self, signature: str, root: Node) -> str:
        if signature in self.screen_names:
            return self.screen_names[signature]
        return derive_screen_name(root)

    # -- top-level run ---------------------------------------------------

    def run(self) -> Dict[str, Any]:
        self._log_records: List[Dict[str, Any]] = []
        self.current_pass_label = "pass-0"
        self.current_pass_index = -1
        self.out_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.out_dir / "crawl_log.jsonl"
        with log_path.open("w", encoding="utf-8") as handle:
            self.log_handle = handle
            for index in range(self.monitor_passes):
                if index > 0:
                    if self.verbose:
                        print(
                            f"Waiting {int(self.monitor_interval)}s before monitor pass {index + 1}/{self.monitor_passes}..."
                        )
                    self.sleep(self.monitor_interval)
                self.current_pass_index = index
                self.current_pass_label = f"pass-{index}"
                pass_started = now_iso()
                pass_clock = self.clock()
                self.started_at = self.clock()
                self.visited_nodes = {}
                summary = self._explore()
                self.pass_results.append(
                    {
                        "pass": index,
                        "label": "Explore" if index == 0 else f"Monitor pass {index}",
                        "startedAt": pass_started,
                        "endedAt": now_iso(),
                        "duration_seconds": round(self.clock() - pass_clock, 2),
                        **summary,
                    }
                )
                if self.verbose:
                    print(
                        f"Pass {index + 1}/{self.monitor_passes} done: "
                        f"{summary['screens_visited']} screen(s), {summary['taps']} tap(s)"
                    )
            self.log_handle = None
        tree = self.render_tree()
        tree_path = self.out_dir / "screen_map.md"
        tree_path.write_text(tree, encoding="utf-8")
        passes_path = self.out_dir / "crawl_passes.json"
        passes_path.write_text(json.dumps(self.pass_results, indent=2) + "\n", encoding="utf-8")
        result = {
            "dry_run": self.dry_run,
            "passes": self.pass_results,
            "screens_visited": self.screens_visited,
            "taps": self.tap_count,
            "skipped": self.skipped_count,
            "log_path": str(log_path),
            "screen_map_path": str(tree_path),
        }
        return result

    def render_tree(self) -> str:
        roots = [sig for sig in self.screen_names if not any(
            sig in [child_sig for _, child_sig, _ in children]
            for children in self.tree_children.values()
        )]
        ordered_roots = [sig for sig, _ in sorted(
            ((sig, self.screen_names[sig]) for sig in roots),
            key=lambda item: item[1],
        )]
        lines = ["# Screen map", ""]

        def emit(sig: str, depth: int, seen: set) -> None:
            name = self.screen_names.get(sig, sig)
            lines.append("  " * depth + f"- {name}")
            if sig in seen:
                return
            seen.add(sig)
            for child_name, child_sig, _child_depth in self.tree_children.get(sig, []):
                emit(child_sig, depth + 1, seen)

        seen_global: set = set()
        for sig in ordered_roots:
            emit(sig, 0, seen_global)
        if not ordered_roots:
            lines.append("_No screens recorded._")
        lines.append("")
        return "\n".join(lines)


# --- CLI --------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Explore the laundry app UI safely (deny-before-allow) and log taps."
    )
    parser.add_argument("--dry-run", action="store_true", help="print taps; make none")
    parser.add_argument(
        "--fixture-dir",
        type=Path,
        default=None,
        help="Drive the crawler from saved UI XML dumps instead of a device",
    )
    parser.add_argument("--package", default=None, help="Package name (device mode)")
    parser.add_argument("--serial", default=None, help="adb serial (device mode)")
    parser.add_argument("--max-depth", type=int, default=DEFAULT_MAX_DEPTH)
    parser.add_argument("--max-taps", type=int, default=DEFAULT_MAX_TAPS)
    parser.add_argument(
        "--timeout", type=float, default=DEFAULT_TIMEOUT_SECONDS, help="Seconds per pass"
    )
    parser.add_argument(
        "--out-dir", type=Path, default=DEFAULT_LOG_DIR, help="Where logs and screen_map go"
    )
    parser.add_argument(
        "--monitor-passes",
        type=int,
        default=1,
        help="Total passes (1 = explore only; 2+ re-opens the flow with a >=300s wait)",
    )
    parser.add_argument(
        "--monitor-interval",
        type=float,
        default=MIN_MONITOR_INTERVAL,
        help="Seconds between passes (clamped to >= 300)",
    )
    parser.add_argument(
        "--quiet", action="store_true", help="Only write log files, no per-screen output"
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.fixture_dir is not None:
        if not args.fixture_dir.exists():
            print(f"Fixture directory not found: {args.fixture_dir}", file=sys.stderr)
            return 2
        backend: Backend = FixtureBackend(args.fixture_dir)
    else:
        if args.dry_run:
            print(
                "Install the vendor app first; --dry-run needs either a device or --fixture-dir.",
                file=sys.stderr,
            )
            return 2
        backend = DeviceBackend(package=args.package, serial=args.serial)
    crawler = Crawler(
        backend,
        package=args.package,
        max_depth=args.max_depth,
        max_taps=args.max_taps,
        timeout_seconds=args.timeout,
        dry_run=args.dry_run,
        out_dir=args.out_dir,
        monitor_passes=args.monitor_passes,
        monitor_interval=args.monitor_interval,
        verbose=not args.quiet,
    )
    try:
        result = crawler.run()
    except Exception as error:  # pragma: no cover - device errors
        print(f"Crawl failed: {error}", file=sys.stderr)
        return 1
    passes = result["passes"]
    first = passes[0] if passes else {}
    print(
        "Screen map: "
        f"{result['screen_map_path']} — {result['screens_visited']} screen(s), "
        f"{result['taps']} tap(s) in first pass"
        + (" (dry run, no taps made)" if result["dry_run"] else "")
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
