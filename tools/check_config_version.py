"""Check runtime env-var coverage in config/production.env.example and version consistency."""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_PY_ENV_PATTERNS = (
    re.compile(
        r"""(?:os\.getenv|os\.environ\.get|_env_float|_env_int)\(\s*["']((?:AISTUDIO_FAMILY_|FAMILY_)[A-Z0-9_]+)["']"""
    ),
    re.compile(
        r"""os\.environ\[\s*["']((?:AISTUDIO_FAMILY_|FAMILY_)[A-Z0-9_]+)["']\s*\]"""
    ),
)

_JS_ENV_PATTERNS = (
    re.compile(r"""process\.env\.((?:AISTUDIO_FAMILY_|FAMILY_)[A-Z0-9_]+)\b"""),
    re.compile(
        r"""process\.env\[\s*["']((?:AISTUDIO_FAMILY_|FAMILY_)[A-Z0-9_]+)["']\s*\]"""
    ),
)

_ENV_NAME_RE = re.compile(r"\b((?:AISTUDIO_FAMILY_|FAMILY_)[A-Z0-9_]+)\b")
_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$")


def scan_runtime_env_vars(root: Path) -> dict[str, list[str]]:
    """Scan backend/src and relay/ runtime source files for FAMILY_* and AISTUDIO_FAMILY_* env vars."""
    found: dict[str, list[str]] = {}

    backend_src = root / "backend" / "src"
    if backend_src.is_dir():
        for path in sorted(backend_src.rglob("*.py")):
            if "__pycache__" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(root).as_posix()
            for pat in _PY_ENV_PATTERNS:
                for match in pat.finditer(text):
                    found.setdefault(match.group(1), []).append(rel)

    relay_dir = root / "relay"
    if relay_dir.is_dir():
        for path in sorted(relay_dir.rglob("*.js")):
            if "node_modules" in path.parts or "tests" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(root).as_posix()
            for pat in _JS_ENV_PATTERNS:
                for match in pat.finditer(text):
                    found.setdefault(match.group(1), []).append(rel)

    return {k: sorted(set(v)) for k, v in sorted(found.items())}


def scan_env_template(template_path: Path) -> set[str]:
    """Extract documented FAMILY_* and AISTUDIO_FAMILY_* variable names from production.env.example."""
    text = template_path.read_text(encoding="utf-8")
    return set(_ENV_NAME_RE.findall(text))


def check_env_coverage(root: Path) -> list[str]:
    """Return a list of error strings for any runtime env vars missing from config/production.env.example."""
    template_path = root / "config" / "production.env.example"
    if not template_path.is_file():
        return ["missing config/production.env.example"]
    runtime_vars = scan_runtime_env_vars(root)
    documented = scan_env_template(template_path)
    missing = sorted(set(runtime_vars) - documented)
    errors: list[str] = []
    for var in missing:
        refs = ", ".join(runtime_vars[var])
        errors.append(
            f"missing env var in config/production.env.example: {var} (referenced in {refs})"
        )
    return errors


def check_version_consistency(root: Path) -> list[str]:
    """Verify VERSION, README.md line 3, and CHANGELOG.md line 3 agree on the version."""
    errors: list[str] = []
    version_path = root / "VERSION"
    readme_path = root / "README.md"
    changelog_path = root / "CHANGELOG.md"

    if not version_path.is_file():
        return ["missing VERSION"]
    version = version_path.read_text(encoding="utf-8").strip()
    if not version or not _SEMVER_RE.match(version):
        return [f"invalid VERSION format: {version!r}"]

    if not readme_path.is_file():
        errors.append("missing README.md")
    else:
        readme_lines = readme_path.read_text(encoding="utf-8").splitlines()
        line3 = readme_lines[2] if len(readme_lines) >= 3 else ""
        if not re.search(rf"(?<![0-9.]){re.escape(version)}(?![0-9.])", line3):
            errors.append(
                f"README.md:L3 version mismatch: expected {version!r}, got {line3!r}"
            )

    if not changelog_path.is_file():
        errors.append("missing CHANGELOG.md")
    else:
        changelog_lines = changelog_path.read_text(encoding="utf-8").splitlines()
        line3 = changelog_lines[2] if len(changelog_lines) >= 3 else ""
        if not re.match(rf"^##\s+{re.escape(version)}(?:\b|\s|$)", line3):
            errors.append(
                f"CHANGELOG.md:L3 version mismatch: expected '## {version}...', got {line3!r}"
            )

    return errors


def check_repo(root: Path = ROOT) -> list[str]:
    """Run all config template coverage and version consistency checks."""
    return [*check_env_coverage(root), *check_version_consistency(root)]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=ROOT,
        help="Repository root directory to check",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    errors = check_repo(root)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    runtime_vars = scan_runtime_env_vars(root)
    version = (root / "VERSION").read_text(encoding="utf-8").strip()
    print(
        f"Config & Version OK: version={version}, {len(runtime_vars)}/{len(runtime_vars)} runtime env vars documented"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
