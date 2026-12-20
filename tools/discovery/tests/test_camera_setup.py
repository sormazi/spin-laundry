from __future__ import annotations

import os
import subprocess
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parents[1]
SCRIPT = TOOLS_DIR / "camera_setup.sh"


def _run(avd_home: Path, *args: str, extra_env: dict | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "SPIN_AVD_HOME": str(avd_home), "CAMERA_GREP": "true"}
    env.pop("SPIN_AVD_NAME", None)
    env.pop("SPIN_CAMERA_BACK", None)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        ["bash", str(SCRIPT), *args],
        capture_output=True,
        text=True,
        env=env,
    )


def _avd(avd_home: Path, name: str = "spin-discovery", config: str | None = None) -> Path:
    config_path = avd_home / f"{name}.avd" / "config.ini"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(config if config is not None else "hw.ramSize = 1536M\nhw.camera.back = emulated\n")
    return config_path


def test_sets_camera_back_and_is_idempotent(tmp_path: Path) -> None:
    config = _avd(tmp_path)
    first = _run(tmp_path)
    assert first.returncode == 0, first.stderr
    assert "hw.camera.back = webcam0" in config.read_text()
    assert "hw.camera.back = emulated" not in config.read_text()
    assert "hw.ramSize = 1536M" in config.read_text()
    after_first = config.read_text()
    second = _run(tmp_path)
    assert second.returncode == 0, second.stderr
    assert "no change" in second.stdout
    assert config.read_text() == after_first
    assert "hw.camera.back = webcam0" in config.read_text()
    assert config.read_text().count("hw.camera.back") == 1


def test_dry_run_changes_nothing(tmp_path: Path) -> None:
    config = _avd(tmp_path)
    before = config.read_text()
    proc = _run(tmp_path, "--dry-run")
    assert proc.returncode == 0, proc.stderr
    assert "[dry-run]" in proc.stdout
    assert config.read_text() == before


def test_refuses_other_avd(tmp_path: Path) -> None:
    config = _avd(tmp_path, name="other-avd", config="hw.camera.back = emulated\n")
    before = config.read_text()
    proc = _run(tmp_path, extra_env={"SPIN_AVD_NAME": "other-avd"})
    assert proc.returncode == 1
    assert "Refusing" in proc.stderr
    assert config.read_text() == before


def test_missing_config_fails_clearly(tmp_path: Path) -> None:
    proc = _run(tmp_path)
    assert proc.returncode == 1
    assert "config not found" in proc.stderr


def test_appends_when_camera_key_absent_and_deduplicates(tmp_path: Path) -> None:
    config = _avd(tmp_path, config="hw.ramSize = 1536M\n")
    proc = _run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    text = config.read_text()
    assert "hw.camera.back = webcam0" in text
    assert "hw.ramSize = 1536M" in text

    config.write_text("hw.camera.back = emulated\nhw.camera.back = webcam1\nhw.ramSize = 1536M\n")
    proc = _run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    lines = [line for line in config.read_text().splitlines() if line.startswith("hw.camera.back")]
    assert lines == ["hw.camera.back = webcam0"]
