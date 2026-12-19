from __future__ import annotations

import json
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import apk_tools  # noqa: E402
import share_summary  # noqa: E402
import state as state_mod  # noqa: E402


def _state(tmp_path: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            str(TOOLS_DIR / "state.py"),
            "--work-dir",
            str(tmp_path / "state"),
            "--capture-dir",
            str(tmp_path / "captures"),
            *args,
        ],
        capture_output=True,
        text=True,
    )


def test_state_init_stages_and_meta(tmp_path: Path) -> None:
    out = _state(tmp_path, "init", "--run-tag", "tag1")
    assert out.returncode == 0
    assert out.stdout.strip() == "tag1"
    assert _state(tmp_path, "get", "run_tag").stdout.strip() == "tag1"
    assert _state(tmp_path, "is-done", "preflight").returncode == 1
    assert _state(tmp_path, "stage-done", "preflight", "--detail", "ok").returncode == 0
    assert _state(tmp_path, "is-done", "preflight").returncode == 0
    assert _state(tmp_path, "set", "monitor_passes", "3").returncode == 0
    assert _state(tmp_path, "get", "monitor_passes").stdout.strip() == "3"
    assert _state(tmp_path, "meta-set", "run_mode", "static").returncode == 0
    assert _state(tmp_path, "meta-set", "pinning_verdict", '"pinning likely"').returncode == 0
    assert _state(tmp_path, "meta-add-pass", "Explore", "2025-01-01T00:00:00Z", "2025-01-01T00:01:00Z", "--kind", "explore").returncode == 0
    assert _state(tmp_path, "meta-add-pass", "Monitor pass 1", "2025-01-01T00:06:00Z", "2025-01-01T00:07:00Z").returncode == 0
    meta = json.loads((tmp_path / "state" / "meta.json").read_text())
    assert meta["run_mode"] == "static"
    assert meta["pinning_verdict"] == "pinning likely"
    assert meta["explore"]["name"] == "Explore"
    assert meta["monitor_passes"][0]["name"] == "Monitor pass 1"
    # static mode marks explore/monitor as effectively done
    assert _state(tmp_path, "is-done", "explore").returncode == 0
    assert _state(tmp_path, "is-done", "monitor").returncode == 0
    assert _state(tmp_path, "reset").returncode == 0
    assert _state(tmp_path, "is-done", "preflight").returncode == 1


def test_state_init_is_idempotent(tmp_path: Path) -> None:
    first = _state(tmp_path, "init", "--run-tag", "tag1").stdout.strip()
    second = _state(tmp_path, "init", "--run-tag", "tag2").stdout.strip()
    assert first == second == "tag1"
    _ = state_mod


def test_apk_tools_expand_single_split_and_xapk(tmp_path: Path) -> None:
    base = tmp_path / "base.apk"
    split = tmp_path / "split_config.arm64_v8a.apk"
    base.write_bytes(b"PK\x03\x04base")
    split.write_bytes(b"PK\x03\x04split")
    apks = apk_tools.expand_apk_paths([base, split])
    assert [p.name for p in apks] == ["base.apk", "split_config.arm64_v8a.apk"]

    bundle = tmp_path / "app.xapk"
    with zipfile.ZipFile(bundle, "w") as archive:
        archive.writestr("manifest.json", "{}")
        archive.writestr("com.example/base.apk", b"base")
        archive.writestr("com.example/split_config.x86_64.apk", b"split")
    extracted = apk_tools.expand_apk_paths([bundle])
    assert sorted(p.name for p in extracted) == ["base.apk", "split_config.x86_64.apk"]
    assert all(p.exists() for p in extracted)
    # clean up extraction dir under tools/discovery/apk
    extraction_dir = TOOLS_DIR / "apk" / "extracted" / "app"
    if extraction_dir.exists():
        for item in extraction_dir.iterdir():
            item.unlink()
        extraction_dir.rmdir()
        for parent in (extraction_dir.parent, extraction_dir.parent.parent):
            try:
                parent.rmdir()
            except OSError:
                break


def test_apk_tools_plan_prefers_env_then_dir(tmp_path: Path, monkeypatch) -> None:
    apk_dir = tmp_path / "apk"
    apk_dir.mkdir()
    (apk_dir / "app.apk").write_bytes(b"PK")
    monkeypatch.delenv("APK_PATH", raising=False)
    plan = apk_tools.plan_from_env_and_dir(apk_dir)
    assert plan is not None
    assert plan.source == str(apk_dir)
    assert [p.name for p in plan.apks] == ["app.apk"]

    env_apk = tmp_path / "env.apk"
    env_apk.write_bytes(b"PK")
    plan = apk_tools.plan_from_env_and_dir(apk_dir, env_path=str(env_apk))
    assert plan is not None and plan.source == "APK_PATH"
    assert [p.name for p in plan.apks] == ["env.apk"]

    empty = tmp_path / "empty"
    empty.mkdir()
    assert apk_tools.plan_from_env_and_dir(empty, env_path="") is None


def test_apk_tools_guess_vendor_packages() -> None:
    packages = ["com.android.chrome", "com.hercules.laundry", "com.spotify.music", "com.spin.wash.app"]
    guesses = apk_tools.guess_vendor_packages(packages)
    assert guesses == ["com.hercules.laundry", "com.spin.wash.app"]


def _init_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.email", "t@example.test"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True)
    (root / "README.md").write_text("hi\n")
    subprocess.run(["git", "add", "README.md"], cwd=root, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=root, check=True)


def test_share_refuses_secret_and_commits_only_reviewed_files(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    _init_repo(repo)
    captures = repo / "captures"
    captures.mkdir()
    summary = captures / "SUMMARY.md"
    static = captures / "STATIC_ENDPOINTS.md"
    (captures / "raw.jsonl").write_text('{"secret":"x"}\n')
    static.write_text("# Static endpoints\n\n- GET https://api.laundryvendor.example/v2/rooms\n")

    summary.write_text("api key: sk_live_abcdefghijklmno\n")
    with pytest.raises(share_summary.ShareError):
        share_summary.share(summary, static, root=repo, date="2025-09-14", push=False)
    # No branch created on refusal.
    branches = subprocess.run(
        ["git", "branch", "--list", "discovery/*"], cwd=repo, capture_output=True, text=True
    ).stdout.strip()
    assert branches == ""

    summary.write_text("# Summary\n\n- **Unique endpoints:** 2\n")
    result = share_summary.share(summary, static, root=repo, date="2025-09-14", push=False)
    assert result["branch"] == "discovery/summary-2025-09-14"
    assert result["pushed"] is False
    committed = subprocess.run(
        ["git", "ls-tree", "-r", "--name-only", result["branch"]],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    assert "docs/discovery/2025-09-14/SUMMARY.md" in committed
    assert "docs/discovery/2025-09-14/STATIC_ENDPOINTS.md" in committed
    assert all("raw.jsonl" not in name and name.endswith((".md", "README.md")) for name in committed)
    # Working tree is not left staged.
    status = subprocess.run(["git", "status", "--short"], cwd=repo, capture_output=True, text=True).stdout
    assert "docs/" in status  # untracked (not staged)
    # A second share with the same day gets a unique branch.
    second = share_summary.share(summary, static, root=repo, date="2025-09-14", push=False)
    assert second["branch"] == "discovery/summary-2025-09-14-2"


def test_share_pushes_to_remote(tmp_path: Path) -> None:
    remote = tmp_path / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", str(remote)], check=True)
    repo = tmp_path / "repo"
    repo.mkdir()
    _init_repo(repo)
    subprocess.run(["git", "remote", "add", "origin", str(remote)], cwd=repo, check=True)
    summary = tmp_path / "SUMMARY.md"
    summary.write_text("# Summary\n")
    result = share_summary.share(summary, None, root=repo, date="2025-09-14", push=True)
    assert result["pushed"] is True
    refs = subprocess.run(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads/discovery/*"],
        cwd=remote,
        capture_output=True,
        text=True,
    ).stdout.splitlines()
    assert result["branch"] in refs
