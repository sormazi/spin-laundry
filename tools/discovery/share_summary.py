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
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Sequence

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


def _scan_text(text: str) -> List[Dict[str, object]]:
    return sm.scan_for_secrets(text)


def _decode(data: bytes) -> str:
    return data.decode("utf-8", errors="replace")


def _restore_worktree(
    dest_paths: Sequence[Path],
    originals: Dict[Path, Optional[bytes]],
    dirs_before: Dict[Path, bool],
) -> None:
    """Leave the starting branch's working tree exactly as we found it."""
    for dest in dest_paths:
        original = originals.get(dest)
        try:
            if original is None:
                if dest.exists():
                    dest.unlink()
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                if not dest.exists() or dest.read_bytes() != original:
                    dest.write_bytes(original)
        except OSError:
            pass
    for directory in sorted(dirs_before, key=lambda item: len(item.parts), reverse=True):
        if not dirs_before[directory] and directory.is_dir():
            try:
                directory.rmdir()
            except OSError:
                pass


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
    # Fast pre-check on the source files before touching docs/.
    for path in files:
        if not path.exists():
            raise ShareError(f"File not found: {path}")
        findings = _scan_text(_decode(path.read_bytes()))
        if findings:
            details = ", ".join(f"{item['kind']}@line {item['line']}" for item in findings)
            raise ShareError(f"Secret self-scan FAILED for {path.name}: {details}")

    now = datetime.now()
    if date:
        # YYYY-MM-DD used verbatim; stamp matches it for deterministic tests.
        day = date
        stamp = date
    else:
        day = now.strftime("%Y-%m-%d")
        stamp = now.strftime("%Y-%m-%d-%H%M")
    target_dir = root / "docs" / "discovery" / day
    dirs_before = {
        root / "docs": (root / "docs").exists(),
        root / "docs" / "discovery": (root / "docs" / "discovery").exists(),
        target_dir: target_dir.exists(),
    }
    dest_paths: List[Path] = [target_dir / path.name for path in files]
    originals: Dict[Path, Optional[bytes]] = {
        dest: (dest.read_bytes() if dest.exists() else None) for dest in dest_paths
    }
    branch = ""
    branch_created = False
    keep_branch = False
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
        # Copy bytes once, then scan the exact bytes now living in docs/.
        for path, dest in zip(files, dest_paths):
            data = path.read_bytes()
            if path.resolve() != dest.resolve():
                dest.write_bytes(data)
        for path, dest in zip(files, dest_paths):
            copied_bytes = dest.read_bytes()
            findings = _scan_text(_decode(copied_bytes))
            if findings:
                details = ", ".join(
                    f"{item['kind']}@line {item['line']}" for item in findings
                )
                raise ShareError(
                    f"Secret self-scan FAILED for copied {dest.relative_to(root)}: {details}"
                )

        rel_paths = [str(dest.relative_to(root)) for dest in dest_paths]
        base_branch = f"discovery/summary-{stamp}"
        branch = unique_branch_name(root, base_branch)
        parent = rev_parse(root, "HEAD")
        with tempfile.NamedTemporaryFile(prefix="spin-share-index-", delete=False) as handle:
            index_file = handle.name
        index_env = {
            "GIT_INDEX_FILE": index_file,
            "GIT_AUTHOR_DATE": now.isoformat(),
            "GIT_COMMITTER_DATE": now.isoformat(),
        }
        env = {**os.environ, **index_env}
        try:
            run_git(root, ["read-tree", parent], env=env)
            for rel in rel_paths:
                blob = run_git(root, ["hash-object", "-w", rel]).stdout.strip()
                # Stage ONLY the reviewed summary paths (never git add -A).
                run_git(
                    root,
                    ["update-index", "--add", "--cacheinfo", f"100644,{blob},{rel}"],
                    env=env,
                )
            tree = run_git(root, ["write-tree"], env=env).stdout.strip()
            message = (
                f"docs(discovery): add reviewed discovery summary ({day})\n\n"
                "Shared after explicit user approval; secret self-scan passed.\n"
            )
            commit = run_git(
                root, ["commit-tree", tree, "-p", parent, "-m", message], env=env
            ).stdout.strip()
            run_git(root, ["update-ref", f"refs/heads/{branch}", commit])
            branch_created = True
        finally:
            try:
                os.unlink(index_file)
            except OSError:
                pass

        committed = run_git(root, ["ls-tree", "-r", "--name-only", commit]).stdout.splitlines()
        pushed = False
        if push:
            try:
                # Push ONLY the summary branch by explicit refspec.
                run_git(
                    root,
                    ["push", "origin", f"refs/heads/{branch}:refs/heads/{branch}"],
                )
            except ShareError as error:
                raise ShareError(
                    f"Push failed for {branch}; local branch removed and working tree restored: {error}"
                ) from error
            pushed = True
        keep_branch = True
        return {
            "branch": branch,
            "commit": commit,
            "files": rel_paths,
            "committed_files": committed,
            "pushed": pushed,
            "push_error": "",
            "dest_dir": str(target_dir),
        }
    finally:
        _restore_worktree(dest_paths, originals, dirs_before)
        if branch_created and not keep_branch:
            subprocess.run(
                ["git", "update-ref", "-d", f"refs/heads/{branch}"],
                cwd=str(root),
                capture_output=True,
                text=True,
            )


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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
