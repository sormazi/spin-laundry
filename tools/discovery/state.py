#!/usr/bin/env python3
"""Tiny state/metadata helper for discover.sh.

State lives in tools/discovery/.state/ (gitignored):
  state.json          finished stages, flags, timestamps
  meta.json           run metadata consumed by summarize.py
  capture.jsonl       live capture for the current run (under captures/)
  config.json         persisted environment discoveries (SDK paths, arch)

Usage:
  state.py init [--work-dir DIR] [--capture-dir DIR] [--run-tag TAG]
  state.py stage-done <stage> [--detail TEXT]
  state.py is-done <stage>            -> exit 0 if done
  state.py get <key> [--default VALUE]
  state.py set <key> <value>
  state.py meta-set <key> <value>     (value may be JSON)
  state.py meta-add-pass <name> <startedAt> <endedAt>
  state.py meta-get <key>
  state.py meta-file                  -> prints meta.json path
  state.py reset
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_WORK_DIR = SCRIPT_DIR / ".state"
DEFAULT_CAPTURE_DIR = SCRIPT_DIR / "captures"


def now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def default_state(work_dir: Path, capture_dir: Path, run_tag: str) -> Dict[str, Any]:
    safe_tag = run_tag or datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    capture_file = capture_dir / "capture.jsonl"
    return {
        "version": 1,
        "run_tag": safe_tag,
        "created_at": now_iso(),
        "work_dir": str(work_dir),
        "capture_dir": str(capture_dir),
        "capture_file": str(capture_file),
        "stages": {},
        "completed": [],
        "flags": {},
        "run_mode": "live",
        "pinning_verdict": "",
        "screens": "",
        "monitor_passes": 0,
    }


def default_meta(state: Dict[str, Any]) -> Dict[str, Any]:
    capture_file = Path(state.get("capture_file") or DEFAULT_CAPTURE_DIR / "capture.jsonl")
    return {
        "run_tag": state.get("run_tag", ""),
        "capture_file": capture_file.name,
        "capture_path": str(capture_file),
        "run_mode": "live",
        "pinning_verdict": "",
        "screens": "",
        "static_endpoints_file": "",
        "explore": None,
        "monitor_passes": [],
        "monitor_minutes": 0,
    }


def read_json(path: Path, default: Any) -> Any:
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return default
    try:
        value = json.loads(raw)
    except ValueError:
        return default
    return value if isinstance(value, type(default)) else default


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def parse_value(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return text


def coerce(value: Any, current: Any) -> Any:
    if isinstance(current, bool):
        return str(value).lower() in ("1", "true", "yes", "on")
    if isinstance(current, int) and not isinstance(current, bool):
        try:
            return int(value)
        except (TypeError, ValueError):
            return current
    if isinstance(current, float):
        try:
            return float(value)
        except (TypeError, ValueError):
            return current
    if isinstance(current, (dict, list)):
        return parse_value(str(value))
    return value


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Discovery state helper")
    parser.add_argument("--work-dir", type=Path, default=DEFAULT_WORK_DIR)
    parser.add_argument("--capture-dir", type=Path, default=DEFAULT_CAPTURE_DIR)
    sub = parser.add_subparsers(dest="command", required=True)

    init = sub.add_parser("init")
    init.add_argument("--run-tag", default="")
    init.add_argument("--force", action="store_true")

    done = sub.add_parser("stage-done")
    done.add_argument("stage")
    done.add_argument("--detail", default="")

    is_done = sub.add_parser("is-done")
    is_done.add_argument("stage")

    get = sub.add_parser("get")
    get.add_argument("key")
    get.add_argument("--default", default="")

    setp = sub.add_parser("set")
    setp.add_argument("key")
    setp.add_argument("value")

    meta_set = sub.add_parser("meta-set")
    meta_set.add_argument("key")
    meta_set.add_argument("value")

    meta_add_pass = sub.add_parser("meta-add-pass")
    meta_add_pass.add_argument("name")
    meta_add_pass.add_argument("started_at")
    meta_add_pass.add_argument("ended_at")
    meta_add_pass.add_argument("--kind", choices=["explore", "monitor"], default="monitor")

    meta_get = sub.add_parser("meta-get")
    meta_get.add_argument("key")

    sub.add_parser("meta-file")
    sub.add_parser("reset")

    args = parser.parse_args(argv)
    work_dir: Path = args.work_dir
    capture_dir: Path = args.capture_dir
    state_path = work_dir / "state.json"
    meta_path = work_dir / "meta.json"

    def load_state() -> Dict[str, Any]:
        state = read_json(state_path, {})
        if not state or not state.get("run_tag"):
            state = default_state(work_dir, capture_dir, "")
            write_json(state_path, state)
        return state

    if args.command == "init":
        existing = read_json(state_path, {})
        if existing and existing.get("run_tag") and not args.force:
            meta = read_json(meta_path, {})
            if not meta:
                write_json(meta_path, default_meta(existing))
            print(existing["run_tag"])
            return 0
        state = default_state(work_dir, capture_dir, args.run_tag)
        write_json(state_path, state)
        write_json(meta_path, default_meta(state))
        print(state["run_tag"])
        return 0

    if args.command == "reset":
        for path in (state_path, meta_path):
            try:
                path.unlink()
            except FileNotFoundError:
                pass
        print("state reset")
        return 0

    if args.command == "stage-done":
        state = load_state()
        state["stages"][args.stage] = {
            "done_at": now_iso(),
            "detail": args.detail,
        }
        if args.stage not in state["completed"]:
            state["completed"].append(args.stage)
        write_json(state_path, state)
        return 0

    if args.command == "is-done":
        state = load_state()
        finished = args.stage in state.get("completed", []) or args.stage in state.get("stages", {})
        if args.stage in ("explore", "monitor"):
            meta = read_json(meta_path, {})
            if meta.get("run_mode") == "static":
                finished = True
        return 0 if finished else 1

    if args.command == "get":
        state = load_state()
        value = state.get(args.key, args.default)
        if isinstance(value, (dict, list)):
            print(json.dumps(value))
        elif isinstance(value, bool):
            print("true" if value else "false")
        else:
            print(value)
        return 0

    if args.command == "set":
        state = load_state()
        if args.key in state:
            state[args.key] = coerce(args.value, state[args.key])
        else:
            state[args.key] = parse_value(args.value)
        write_json(state_path, state)
        return 0

    if args.command == "meta-file":
        print(meta_path)
        return 0

    if args.command == "meta-set":
        meta = read_json(meta_path, {})
        if not meta:
            meta = default_meta(load_state())
        meta[args.key] = parse_value(args.value)
        write_json(meta_path, meta)
        return 0

    if args.command == "meta-get":
        meta = read_json(meta_path, {})
        value = meta.get(args.key, "")
        if isinstance(value, (dict, list)):
            print(json.dumps(value))
        else:
            print(value)
        return 0

    if args.command == "meta-add-pass":
        meta = read_json(meta_path, {})
        if not meta:
            meta = default_meta(load_state())
        entry = {
            "name": args.name,
            "startedAt": args.started_at,
            "endedAt": args.ended_at,
        }
        if args.kind == "explore":
            meta["explore"] = entry
        else:
            monitor = meta.setdefault("monitor_passes", [])
            if not isinstance(monitor, list):
                monitor = []
                meta["monitor_passes"] = monitor
            monitor.append(entry)
        write_json(meta_path, meta)
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
