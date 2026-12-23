"""Interactive root-only SSH helper. Never pass the pairing code as an argument."""
import hashlib
import json
import os
import secrets
import sys
import time
from pathlib import Path

state = Path("/var/lib/family-device")
if os.getuid() != 0 or not sys.stdout.isatty():
    raise SystemExit("Run in an interactive root SSH terminal")
device = state / "device.json"
permit = state / "permit.json"
if sys.argv[1:] == ["revoke"]:
    if input("Type REVOKE to remove the current device: ") == "REVOKE":
        permit.unlink(missing_ok=True)
        device.unlink(missing_ok=True)
        print("Revoked")
elif not sys.argv[1:] and not device.exists():
    code = secrets.token_urlsafe(24)
    tmp = state / secrets.token_hex(12)
    os.umask(0o077)
    with tmp.open("x") as stream:
        json.dump({"hash": hashlib.sha256(code.encode()).hexdigest(),
                   "until": int(time.time()*1000)+300000}, stream)
        os.fchown(stream.fileno(), state.stat().st_uid, state.stat().st_gid)
    tmp.replace(permit)
    print("Single-use pairing code (5 minutes):", code)
else:
    raise SystemExit("Already paired or invalid command")
