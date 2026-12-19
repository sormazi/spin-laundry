"""Responsibility: make the tools/discovery modules importable for pytest."""

import sys
from pathlib import Path

DISCOVERY_DIR = Path(__file__).resolve().parents[1]
if str(DISCOVERY_DIR) not in sys.path:
    sys.path.insert(0, str(DISCOVERY_DIR))
