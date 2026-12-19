#!/usr/bin/env python3
"""Share only the reviewed, secret-scanned SUMMARY.md (and STATIC_ENDPOINTS.md if
produced) on a dedicated branch -- never raw captures, APKs, screenshots or
decompiled source.

Flow:
  1. re-run the secret scan on each file (refuses on any hit)
  2. copy the files to docs/discovery/<YYYY-MM-DD>/
  3. create branch discovery/summary-<YYYY-MM-DD-HHMM> via git plumbing, adding
     ONLY those files to the commit (the working tree's other changes are not
     staged)
  4. push the branch to origin

Usage:
  share_summary.py --summary captures/SUMMARY.md [--static captures/STATIC_ENDPOINTS.md]
                   [--root <repo>] [--date YYYY-MM-DD] [--no-push]
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import summarize as sm  # noqa: E402


class ShareError(RuntimeError):
    pass


def run_git(root: Path, args: Sequence[str], *, env: Optional[Dict[str, str]] = None, input_text: Optional[str] = None) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(root),
        capture_output=True,
        text=True,
        env=env,
        input=input_text,
    )
    if proc.returncode != 0:
        raise ShareError(f"git {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc


def current_branch(root: Path) -> str:
    return run_git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()


def rev_parse(root: Path, ref: str) -> str:
    return run_git(root, ["rev-parse", "--verify", ref]).stdout.strip()


def unique_branch_name(root: Path, base: str) -> str:
    name = base
    suffix = 2
    while True:
        proc = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{name}"],
            cwd=str(root),
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            return name
        name = f"{base}-{suffix}"
        suffix += 1


def share(
    summary_path: Path,
    static_path: Optional[Path] = None,
    *,
    root: Optional[Path] = None,
    date: Optional[str] = None,
    push: bool = True,
) -> Dict[str, object]:
    root = root or Path.cwd()
    files: List[Path] = [summary_path]
    if static_path is not None:
        files.append(static_path)
    for path in files:
        if not path.exists():
            raise ShareError(f"File not found: {path}")
        findings = sm.scan_for_secrets(path.read_text(encoding="utf-8", errors="replace"))
        if findings:
            details = ", ".join(f"{item['kind']}@line {item['line']}" for item in findings)
            raise ShareError(f"Secret self-scan FAILED for {path.name}: {details}")

    now = datetime.now()
    if date:
        # YYYY-MM-DD: accept and parse the date for the max limit, use midnight? Keep as-is.
        day = date
        stamp = date
    else:
        day = now.strftime("%Y-%m-%d")
        stamp = now.strftime("%Y-%m-%d-%H%M")
    target_dir = root / "docs" / "discovery" / day
    target_dir.mkdir(parents=True, exist_ok=True)
    dest_paths: List[Path] = []
    for path in files:
        dest = target_dir / path.name
        if path.resolve() != dest.resolve():
            shutil.copy2(path, dest)
        dest_paths.append(dest)

    base_branch = f"discovery/summary-{stamp}"
    branch = unique_branch_name(root, base_branch)
    parent = rev_parse(root, "HEAD")
    rel_paths = [str(path.relative_to(root)) for path in dest_paths]

    with tempfile.NamedTemporaryFile(prefix="spin-share-index-", delete=False) as handle:
        index_file = handle.name
    index_env = {"GIT_INDEX_FILE": index_file, "GIT_AUTHOR_DATE": now.isoformat(), "GIT_COMMITTER_DATE": now.isoformat()}
    env = {**os.environ, **index_env}
    try:
        run_git(root, ["read-tree", parent], env=env)
        for rel in rel_paths:
            blob = run_git(root, ["hash-object", "-w", rel]).stdout.strip()
            # 100644 regular file
            run_git(root, ["update-index", "--add", "--cacheinfo", f"100644,{blob},{rel}"], env=env)
        tree = run_git(root, ["write-tree"], env=env).stdout.strip()
        message = (
            f"docs(discovery): add reviewed discovery summary ({day})\n\n"
            "Shared after explicit user approval; secret self-scan passed.\n"
        )
        commit = run_git(root, ["commit-tree", tree, "-p", parent, "-m", message], env=env).stdout.strip()
        run_git(root, ["update-ref", f"refs/heads/{branch}", commit])
    finally:
        try:
            os.unlink(index_file)
        except OSError:
            pass

    pushed = False
    push_error = ""
    if push:
        try:
            run_git(root, ["push", "-u", "origin", branch])
            pushed = True
        except ShareError as error:
            push_error = str(error)

    committed = run_git(root, ["ls-tree", "-r", "--name-only", commit]).stdout.splitlines()
    return {
        "branch": branch,
        "commit": commit,
        "files": rel_paths,
        "committed_files": committed,
        "pushed": pushed,
        "push_error": push_error,
        "dest_dir": str(target_dir),
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Share reviewed discovery summary files")
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--static", type=Path, default=None)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--date", default=None, help="YYYY-MM-DD (for tests)")
    parser.add_argument("--no-push", action="store_true")
    args = parser.parse_args(argv)
    try:
        result = share(
            args.summary,
            args.static,
            root=args.root,
            date=args.date,
            push=not args.no_push,
        )
    except ShareError as error:
        print(f"Share FAILED: {error}", file=sys.stderr)
        return 1
    print(f"Committed {', '.join(result['files'])} on branch {result['branch']}")
    if result["pushed"]:
        print(f"Summary pushed to `{result['branch']}`.")
        return 0
    print(f"Branch {result['branch']} created locally (not pushed).")
    if result.get("push_error"):
        print(f"Push error: {result['push_error']}", file=sys.stderr)
    return 3


if __name__ == "__main__":
    raise SystemExit(main())
