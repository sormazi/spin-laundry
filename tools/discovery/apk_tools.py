#!/usr/bin/env python3
"""APK input handling for the discovery APK stage.

Locations (in preference order):
  1. APK_PATH environment variable (single .apk, split .apk list separated by
     os.pathsep, or a .xapk/.apks/.zip bundle)
  2. files in tools/discovery/apk/ (gitignored)
  3. pulled from the user's own Android phone with pull_apk_from_phone.sh

Supported inputs:
  * single .apk                      -> adb install -r
  * split APKs (base + split_config.*.apk) -> adb install-multiple -r
  * .xapk                            -> unzip (manifest.json or *.apk members)
  * .apks                            -> unzip (apks/*.apk members)

No patching, repackaging or resigning is done here (that is forbidden).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_APK_DIR = SCRIPT_DIR / "apk"

# Every launcher activity of a likely laundry/Hercules vendor app; used for UI
# automation only (app_start) when present. Heuristic and easy to edit.
DEFAULT_LAUNCH_HINTS: Sequence[str] = (
    "hercules",
    "laundry",
    "spin",
    "wash",
    "cleanpay",
    "payrange",
)


@dataclass
class ApkPlan:
    source: str
    apks: List[Path] = field(default_factory=list)
    package_hint: str = ""

    def as_dict(self) -> Dict[str, object]:
        return {
            "source": self.source,
            "apks": [str(path) for path in self.apks],
            "package_hint": self.package_hint,
        }


def run_adb(adb: str, serial: Optional[str], args: Sequence[str], timeout: int = 120) -> subprocess.CompletedProcess:
    cmd = [adb]
    if serial:
        cmd += ["-s", serial]
    cmd += list(args)
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def find_adb(explicit: Optional[str] = None) -> Optional[str]:
    candidates = [explicit or os.environ.get("ADB", "")] + [
        "adb",
        str(Path.home() / "Library/Android/sdk/platform-tools/adb"),
        "/opt/homebrew/bin/adb",
        "/usr/local/bin/adb",
    ]
    for candidate in candidates:
        if not candidate:
            continue
        if os.path.sep in candidate:
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
        else:
            from shutil import which

            found = which(candidate)
            if found:
                return found
    return None


def device_packages(adb: str, serial: Optional[str]) -> List[str]:
    result = run_adb(adb, serial, ["shell", "pm", "list", "packages", "-3"])
    packages: List[str] = []
    for line in result.stdout.splitlines():
        line = line.strip()
        if line.startswith("package:"):
            packages.append(line[len("package:"):].strip())
    if not packages:
        result = run_adb(adb, serial, ["shell", "pm", "list", "packages"])
        for line in result.stdout.splitlines():
            line = line.strip()
            if line.startswith("package:"):
                packages.append(line[len("package:"):].strip())
    return packages


def guess_vendor_packages(packages: Sequence[str]) -> List[str]:
    guesses: List[str] = []
    for package in packages:
        lowered = package.lower()
        if any(hint in lowered for hint in DEFAULT_LAUNCH_HINTS):
            if package not in guesses:
                guesses.append(package)
    return guesses


def detect_installed_vendor_package(adb: str, serial: Optional[str]) -> Optional[str]:
    """Return the vendor package already installed on the emulator, if any."""
    state_file = SCRIPT_DIR / ".state" / "state.json"
    try:
        state = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    explicit = state.get("vendor_package") if isinstance(state, dict) else None
    packages = device_packages(adb, serial)
    if explicit and explicit in packages:
        return str(explicit)
    for package in packages:
        if any(hint in package.lower() for hint in DEFAULT_LAUNCH_HINTS):
            return package
    return None


def _extract_bundle(bundle: Path, dest: Path) -> List[Path]:
    dest.mkdir(parents=True, exist_ok=True)
    apks: List[Path] = []
    with zipfile.ZipFile(bundle) as archive:
        for name in archive.namelist():
            if not name.lower().endswith(".apk"):
                continue
            target = dest / Path(name).name
            with archive.open(name) as source, target.open("wb") as handle:
                handle.write(source.read())
            apks.append(target)
    return apks


def expand_apk_paths(paths: Sequence[Path]) -> List[Path]:
    apks: List[Path] = []
    for path in paths:
        path = path.expanduser()
        if not path.exists():
            raise FileNotFoundError(f"APK not found: {path}")
        if path.is_dir():
            apks.extend(expand_apk_paths(sorted(path.glob("*.apk"))))
            continue
        lower = path.name.lower()
        if lower.endswith(".apk"):
            apks.append(path)
        elif lower.endswith((".xapk", ".apks", ".zip")):
            apks.extend(_extract_bundle(path, DEFAULT_APK_DIR / "extracted" / path.stem))
        else:
            raise ValueError(f"Unsupported APK input: {path}")
    # base.apk should be installed explicitly together with splits.
    unique: List[Path] = []
    seen = set()
    for path in apks:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        unique.append(path)
    unique.sort(key=lambda p: (0 if p.name.lower() == "base.apk" else 1, p.name))
    return unique


def plan_from_env_and_dir(
    apk_dir: Path = DEFAULT_APK_DIR, env_path: Optional[str] = None
) -> Optional[ApkPlan]:
    raw_env = env_path if env_path is not None else os.environ.get("APK_PATH", "")
    if raw_env.strip():
        parts = [part for part in raw_env.split(os.pathsep) if part.strip()]
        return ApkPlan(source="APK_PATH", apks=expand_apk_paths([Path(part) for part in parts]))
    if apk_dir.exists():
        candidates = sorted(
            path
            for path in apk_dir.iterdir()
            if path.is_file()
            and path.suffix.lower() in (".apk", ".xapk", ".apks", ".zip")
        )
        if candidates:
            return ApkPlan(source=str(apk_dir), apks=expand_apk_paths(candidates))
        nested = sorted(apk_dir.glob("**/*.apk"))
        if nested:
            return ApkPlan(source=str(apk_dir), apks=expand_apk_paths(nested))
    return None


def install_plan(adb: str, serial: Optional[str], plan: ApkPlan) -> subprocess.CompletedProcess:
    if len(plan.apks) == 1:
        return run_adb(adb, serial, ["install", "-r", str(plan.apks[0])], timeout=300)
    args = ["install-multiple", "-r"] + [str(path) for path in plan.apks]
    return run_adb(adb, serial, args, timeout=600)


def _cmd_plan(args: argparse.Namespace) -> int:
    adb = find_adb(args.adb)
    if adb and args.check_installed:
        installed = detect_installed_vendor_package(adb, args.serial)
        if installed:
            print(json.dumps({"installed": installed}))
            return 0
    plan = plan_from_env_and_dir(Path(args.apk_dir))
    if plan is None:
        print(json.dumps({"installed": None, "plan": None}))
        return 1
    print(json.dumps({"installed": None, "plan": plan.as_dict()}))
    return 0


def _cmd_install(args: argparse.Namespace) -> int:
    adb = find_adb(args.adb)
    if not adb:
        print("adb not found.", file=sys.stderr)
        return 2
    plan = plan_from_env_and_dir(Path(args.apk_dir))
    if plan is None:
        print("No APK found in APK_PATH or tools/discovery/apk/.")
        return 1
    print(f"Installing from {plan.source}: " + ", ".join(p.name for p in plan.apks))
    result = install_plan(adb, args.serial, plan)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    if result.returncode != 0:
        return result.returncode
    if args.check_installed:
        installed = detect_installed_vendor_package(adb, args.serial)
        if installed:
            print(f"Installed package: {installed}")
    return 0


def _cmd_installed(args: argparse.Namespace) -> int:
    adb = find_adb(args.adb)
    if not adb:
        return 2
    package = detect_installed_vendor_package(adb, args.serial)
    if package:
        print(package)
        return 0
    return 1


def _cmd_guess(args: argparse.Namespace) -> int:
    adb = find_adb(args.adb)
    if not adb:
        return 2
    packages = device_packages(adb, args.serial)
    for package in guess_vendor_packages(packages):
        print(package)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="APK handling helper")
    parser.add_argument("--apk-dir", default=str(DEFAULT_APK_DIR))
    parser.add_argument("--adb", default=None)
    parser.add_argument("--serial", default=None)
    parser.add_argument("--check-installed", action="store_true", default=True)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("plan")
    sub.add_parser("install")
    sub.add_parser("installed")
    sub.add_parser("guess")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "plan":
        return _cmd_plan(args)
    if args.command == "install":
        return _cmd_install(args)
    if args.command == "installed":
        return _cmd_installed(args)
    if args.command == "guess":
        return _cmd_guess(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
