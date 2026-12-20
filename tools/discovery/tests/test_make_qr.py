from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import make_qr  # noqa: E402

SAMPLE_CODE = "1234567890123456"


def _decode_qr(png_path: Path) -> str:
    cv2 = pytest.importorskip("cv2")
    image = cv2.imread(str(png_path))
    assert image is not None, f"could not read {png_path}"
    detector = cv2.QRCodeDetector()
    text, points, _ = detector.detectAndDecode(image)
    assert points is not None, "no QR code found in the generated PNG"
    return text


def test_generated_qr_round_trips_through_opencv(tmp_path: Path) -> None:
    out = make_qr.generate_qr(SAMPLE_CODE, tmp_path / "room_qr.png")
    assert out.is_absolute()
    assert out.exists()
    assert out.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    assert _decode_qr(out) == SAMPLE_CODE


def test_cli_writes_output_and_prints_path_and_value(tmp_path: Path) -> None:
    out = tmp_path / "nested" / "room_qr.png"
    proc = subprocess.run(
        [sys.executable, str(TOOLS_DIR / "make_qr.py"), SAMPLE_CODE, "-o", str(out)],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, proc.stderr
    assert out.exists()
    resolved = str(out.resolve())
    assert f"QR code written: {resolved}" in proc.stdout
    assert f"Encoded value: {SAMPLE_CODE}" in proc.stdout
    assert _decode_qr(out) == SAMPLE_CODE


def test_default_output_is_gitignored_captures_dir() -> None:
    assert make_qr.DEFAULT_OUTPUT.parent == TOOLS_DIR / "captures"
    assert make_qr.DEFAULT_OUTPUT.name == "room_qr.png"


def test_empty_value_is_rejected(tmp_path: Path) -> None:
    proc = subprocess.run(
        [sys.executable, str(TOOLS_DIR / "make_qr.py"), "", "-o", str(tmp_path / "x.png")],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 2
    assert not (tmp_path / "x.png").exists()
