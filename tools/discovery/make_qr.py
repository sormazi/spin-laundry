#!/usr/bin/env python3
"""Generate a QR code PNG for the laundry room's machine QR value.

The value is whatever the room's posted QR code decodes to (for 400 Broome
Street that is a 16-digit number). Display the PNG on your phone and point the
Mac webcam at it so the emulator's back camera (a host webcam, see
camera_setup.sh) can scan it into the vendor app.

That only shows the room status screen; it never pays, adds funds, or starts a
machine. Nothing is sent anywhere by this script — it only writes a local PNG
(default: tools/discovery/captures/room_qr.png, which is gitignored).

Usage:
    python tools/discovery/make_qr.py <code> [-o OUTPUT]

Requires the `qrcode[pil]` package (tools/discovery/requirements-dev.txt).
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Optional, Sequence

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_OUTPUT = SCRIPT_DIR / "captures" / "room_qr.png"


def generate_qr(value: str, output: Path) -> Path:
    """Encode `value` verbatim into a PNG QR code at `output`.

    Returns the absolute path written. Raises ValueError for an empty value.
    """
    if not value:
        raise ValueError("refusing to generate a QR code for an empty value")
    import qrcode  # imported lazily so --help works without the dependency

    output = Path(output).expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=12,
        border=4,
    )
    qr.add_data(value)
    qr.make(fit=True)
    image = qr.make_image(fill_color="black", back_color="white")
    image.save(output)
    return output


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate a QR code PNG for the laundry room's machine QR value"
    )
    parser.add_argument("code", help="the exact string the QR code should encode")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help=f"output PNG path (default: {DEFAULT_OUTPUT})",
    )
    args = parser.parse_args(argv)
    try:
        written = generate_qr(args.code, args.output)
    except ImportError as error:
        print(
            f"Missing dependency: {error}. Install with: "
            "tools/discovery/.venv/bin/python -m pip install -r tools/discovery/requirements-dev.txt",
            file=sys.stderr,
        )
        return 1
    except ValueError as error:
        print(f"make_qr.py: {error}", file=sys.stderr)
        return 2
    except OSError as error:
        print(f"make_qr.py: could not write {args.output}: {error}", file=sys.stderr)
        return 1
    print(f"QR code written: {written}")
    print(f"Encoded value: {args.code}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
