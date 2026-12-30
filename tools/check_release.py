"""Check the index, local commit history and an optional exact source ZIP."""

import argparse
import hashlib
import io
import ipaddress
import re
import subprocess
import sys
import zipfile
from pathlib import Path, PurePosixPath

from check_config_version import check_repo as check_config_version_repo

ROOT = Path(__file__).resolve().parents[1]
IMAGES = {
    "relay/panel/logo.svg": "e32a3b1eef0aa28c2eb9a616a662fdeef95b45c7ca1b3d37fdad0bd22befadb6",
    "docs/testers/tester-1.png": "a961d2d83c021fd0d1bee46ddd3cbbc8c757422533789eb327d6cfbdeb772932",
    "docs/testers/tester-2.png": "659e91508471a04781c3501e5f09331027560d35e8f3a8f3a7a9d94c3590ae82",
    "docs/testers/tester-3.png": "dff979db96e9f774ef80651822b71ef62633ea7fd4c7c54928c8183dc9646746",
    "docs/testers/tester-4.png": "29a56591a7dd09ed33377640f93606d66127c599a2f33226b516a0231275ba4d",
}
TOP = {
    ".gitignore",
    ".gitattributes",
    "README.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "LICENSE",
    "VERSION",
    "CHANGELOG.md",
    "THIRD_PARTY_NOTICES.md",
    "backend.lock",
}
TYPES = {
    "backend": {".py", ".ts", ".vue", ".toml"},
    "relay": {".py", ".js", ".html"},
    "tools": {".py"},
    "docs": {".md"},
    "patches": {".patch"},
}
EXACT = {
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/ISSUE_TEMPLATE/bug_report.yml",
    ".github/ISSUE_TEMPLATE/feature_request.yml",
    ".github/ISSUE_TEMPLATE/config.yml",
    "relay/panel/styles.css",
    "config/production.env.example",
    "config/testing.env.example",
    "relay/family-device/package.json",
    "relay/family-device/package-lock.json",
    "new-api/version.lock",
}
BLOCKED = {"accounts", "credentials", "data", "node_modules", "runtime", "private"}
RULES = {
    "private key": r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
    "service token": r"\b(?:sk-|gh[pousr]_|github_pat_|AIza|xox[baprs]-|AKIA)[\w-]{16,}",
    "session": r"\b(?:SAPISID|__Secure-[13]PSID|SID|HSID)\s*=\s*[^;\s]{10,}",
    "login bundle": r"""["'](?:cookies|storage_state)["']\s*:\s*\[\s*\{[^}]{0,500}["']value["']\s*:\s*["'][^"'\s]{20,}["']""",
    "SSH host config": r"(?im)^\s*(?:HostName|IdentityFile|ProxyJump)\s+[^\s]+",
    "JWT": r"\beyJ[\w-]{10,}\.[\w-]{8,}\.[\w-]{8,}",
    "authorization": r"\b(?:Bearer|Basic)\s+[a-z0-9_./+=-]{18,}",
    "assignment": r"""(?im)^\s*(?:export\s+)?[\w-]*(?:password|secret|api_key|channel_key|token)["']?\s*[:=]\s*["']?[\w./+~-]{12,}\s*["']?,?\s*$""",
    "user path": r"(?:[a-z]:[\\/]+(?:users|documents and settings)[\\/]|/(?:home|Users)/[^/\s]+/)",
    "remote URL": r"(?:https?|ssh|postgres(?:ql)?|redis|mysql)://[^/\s]+@",
    "email": r"(?<![\w.+-])(?!noreply@github\.com(?![\w.-]))[\w.+-]+@(?!users\.noreply\.github\.com\b|(?:[\w-]+\.)*example\.(?:com|org|net)\b|[\w.-]+\.invalid\b)[\w.-]+\.[a-z]{2,}",
}
IP = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])")


def git(*args, data=None):
    return subprocess.run(
        ["git", *args], cwd=ROOT, input=data, check=True, stdout=subprocess.PIPE
    ).stdout


def permitted(name):
    p = PurePosixPath(name)
    if p.is_absolute() or "\\" in name or ":" in name or p.as_posix() != name:
        return False
    if name in TOP or name in EXACT or name in IMAGES:
        return True
    if (
        len(p.parts) == 3
        and p.parts[0] == ".github"
        and p.parts[1] == "workflows"
        and not p.parts[2].startswith(".")
        and p.suffix in {".yml", ".yaml"}
    ):
        return True
    if not p.parts or any(x.startswith(".") or x.lower() in BLOCKED for x in p.parts):
        return False
    return p.suffix in TYPES.get(p.parts[0], set())


def detect(text, deny=()):
    for rule, pattern in RULES.items():
        if re.search(pattern, text, re.I):
            return rule
    for value in IP.findall(text):
        try:
            ip = ipaddress.ip_address(value)
        except ValueError:
            continue
        if ip.is_global:
            return "public IPv4"
    if any(word in text.casefold() for word in deny):
        return "local exclusion"
    return None


def check_text(label, data, deny):
    if label in IMAGES:
        if hashlib.sha256(data).hexdigest() != IMAGES[label]:
            raise ValueError("unapproved image")
        return
    text = data.decode("utf-8")
    if "\0" in text:
        raise ValueError("binary data")
    rule = detect(text, deny)
    if rule:
        raise ValueError(f"{label} ({rule})")


def snapshot(tree, deny, cache):
    raw = git("ls-tree", "-rz", tree) if tree else git("ls-files", "-sz")
    files = {}
    for entry in raw.split(b"\0"):
        if not entry:
            continue
        meta, path = entry.split(b"\t", 1)
        mode, mid, last = meta.decode().split()
        name = path.decode()
        if (
            not permitted(name)
            or detect(name, deny)
            or mode not in {"100644", "100755"}
        ):
            raise ValueError("unexpected path or mode (review git ls-files)")
        if not tree and last != "0":
            raise ValueError("unmerged files")
        oid = last if tree else mid
        if oid in cache and (name in IMAGES or b"\0" in cache[oid]):
            check_text(name, cache[oid], deny)
        files[name] = oid
    missing = set(files.values()) - cache.keys()
    if missing:
        result = io.BytesIO(
            git("cat-file", "--batch", data="".join(i + "\n" for i in missing).encode())
        )
        for oid in missing:
            key, kind, size = result.readline().split()
            if key.decode() != oid or kind != b"blob":
                raise ValueError("unexpected object")
            data = result.read(int(size))
            if result.read(1) != b"\n":
                raise ValueError("object size mismatch")
            for label, value in files.items():
                if value == oid:
                    check_text(label, data, deny)
            cache[oid] = data
    return files


def verify_zip(path, files):
    with zipfile.ZipFile(path) as z:
        expected = {"family-gateway-community/" + n: b for n, b in files.items()}
        if z.comment or sorted(z.namelist()) != sorted(expected):
            raise ValueError("ZIP file list or comment")
        for item in z.infolist():
            if (
                item.comment
                or item.extra
                or item.external_attr >> 28 == 10
                or item.file_size != len(expected[item.filename])
                or z.read(item) != expected[item.filename]
            ):
                raise ValueError("ZIP content or metadata")


def history_revisions(head_only=False):
    args = ("rev-list", "HEAD") if head_only else ("rev-list", "--all", "HEAD")
    return git(*args).decode().splitlines()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index-only", action="store_true")
    parser.add_argument(
        "--head-only",
        action="store_true",
        help="Only check commit history reachable from HEAD",
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--pack", type=Path)
    group.add_argument("--verify", type=Path)
    args = parser.parse_args()
    path = ROOT / ".local" / "exclude.txt"
    deny = (
        [
            v.strip().casefold()
            for v in path.read_text(encoding="utf-8-sig").splitlines()
            if v.strip()
        ]
        if path.exists()
        else []
    )
    cache = {}
    index = snapshot(None, deny, cache)
    if not TOP.issubset(index):
        raise ValueError("required release files missing")
    drift_errors = check_config_version_repo(ROOT)
    if drift_errors:
        raise ValueError("config/version drift: " + "; ".join(drift_errors))
    print(f"Index OK: {len(index)} files, {len(deny)} local exclusions")
    if args.index_only:
        if args.pack or args.verify:
            parser.error("packaging requires history checks")
        return
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        raise ValueError("full history required")
    revisions = history_revisions(head_only=args.head_only)
    for rev in revisions:
        check_text(rev[:10], git("cat-file", "commit", rev), deny)
        snapshot(rev, deny, cache)
    print(f"History OK: {len(revisions)} commits")
    if args.pack or args.verify:
        if index != snapshot("HEAD", deny, cache) or git("status", "--porcelain"):
            raise ValueError("commit changes and clean working tree first")
        files = {name: cache[key] for name, key in index.items()}
        if args.pack:
            args.pack.parent.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(args.pack, "x") as z:
                for name, data in sorted(files.items()):
                    z.writestr(
                        zipfile.ZipInfo("family-gateway-community/" + name),
                        data,
                        compress_type=zipfile.ZIP_DEFLATED,
                    )
        verify_zip(args.pack or args.verify, files)
        print("ZIP matches HEAD")


if __name__ == "__main__":
    try:
        main()
    except (UnicodeError, OSError, subprocess.CalledProcessError, zipfile.BadZipFile):
        sys.exit("Release check failed: file, encoding, archive or Git error")
    except ValueError as exc:
        sys.exit(f"Release check failed: {exc}")
