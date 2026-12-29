"""Production is fail-closed. Only the explicit testing profile permits sharing."""
import json
import os
from pathlib import Path


def testing() -> bool:
    mode = os.environ.get("FAMILY_PROFILE", "production")
    if mode not in ("production", "testing"):
        raise ValueError("invalid FAMILY_PROFILE")
    return mode == "testing"


PRODUCTION_CAPACITIES = ("5", "6", "7", "8")


def capacity() -> int:
    if testing():
        return 10
    raw = os.environ.get("FAMILY_CAPACITY", "5")
    if raw not in PRODUCTION_CAPACITIES:
        raise ValueError("invalid FAMILY_CAPACITY")
    return int(raw)


def member_names() -> dict[str, str]:
    filename = os.environ.get("FAMILY_MEMBER_NAMES")
    if not filename:
        return {}
    names = json.loads(Path(filename).read_text(encoding="utf-8"))
    if not isinstance(names, dict) or not all(
        k.isdecimal() and isinstance(v, str) and 0 < len(v.strip()) <= 64
        for k, v in names.items()
    ):
        raise ValueError("invalid member display names")
    return names
