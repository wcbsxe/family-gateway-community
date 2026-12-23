"""Compatibility entry point for staged content checks."""

import subprocess
import sys
from pathlib import Path

if __name__ == "__main__":
    raise SystemExit(
        subprocess.call(
            [
                sys.executable,
                str(Path(__file__).with_name("check_release.py")),
                "--index-only",
            ]
        )
    )
