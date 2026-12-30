"""Static drift gates for runtime environment template coverage and version consistency."""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# System-managed runtime variables (e.g., injected by systemd or OS) that are not
# user-configured in config/production.env.example.
SYSTEM_ENV_VARS = frozenset(
    {
        "CREDENTIALS_DIRECTORY",
        "STATE_DIRECTORY",
        "PATH",
        "HOME",
        "NODE_ENV",
        "TZ",
        "TMPDIR",
        "TEMP",
        "TMP",
    }
)

_PY_ENV_PATTERNS = (
    re.compile(
        r"""(?:os\.environ(?:\.get)?|os\.getenv)\s*[\(\[]\s*["']([A-Z][A-Z0-9_]+)["']"""
    ),
    re.compile(
        r"""\b_env_(?:int|float|str|bool)\s*\(\s*["']([A-Z][A-Z0-9_]+)["']"""
    ),
)
_JS_ENV_PATTERN = re.compile(
    r"""process\.env(?:\.([A-Z][A-Z0-9_]+)|\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\])"""
)
_ENV_NAME_RE = re.compile(r"\b([A-Z][A-Z0-9_]{2,})\b")
_SEMVER_RE = re.compile(r"\b(\d+\.\d+\.\d+)\b")
_CHANGELOG_HEADING_RE = re.compile(r"^##\s+(\d+\.\d+\.\d+)\b")


def scan_runtime_env_vars(root: Path = ROOT) -> dict[str, list[str]]:
    """Return mapping of runtime env var name -> sorted relative source paths."""
    found: dict[str, set[str]] = {}

    backend_src = root / "backend" / "src"
    if backend_src.is_dir():
        for path in sorted(backend_src.rglob("*.py")):
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(root).as_posix()
            for pattern in _PY_ENV_PATTERNS:
                for match in pattern.finditer(text):
                    var = match.group(1)
                    if var not in SYSTEM_ENV_VARS:
                        found.setdefault(var, set()).add(rel)

    relay_dir = root / "relay"
    if relay_dir.is_dir():
        for path in sorted(relay_dir.rglob("*.js")):
            if "tests" in path.parts or "node_modules" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(root).as_posix()
            for match in _JS_ENV_PATTERN.finditer(text):
                var = match.group(1) or match.group(2)
                if var and var not in SYSTEM_ENV_VARS:
                    found.setdefault(var, set()).add(rel)
        for path in sorted(relay_dir.rglob("*.py")):
            if "tests" in path.parts or "node_modules" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(root).as_posix()
            for pattern in _PY_ENV_PATTERNS:
                for match in pattern.finditer(text):
                    var = match.group(1)
                    if var not in SYSTEM_ENV_VARS:
                        found.setdefault(var, set()).add(rel)

    return {k: sorted(v) for k, v in sorted(found.items())}


def parse_env_example(path: Path) -> set[str]:
    """Extract documented environment variable names from an env example file."""
    if not path.is_file():
        raise ValueError(f"missing env template: {path.name}")
    text = path.read_text(encoding="utf-8")
    return set(_ENV_NAME_RE.findall(text))


def check_env_coverage(root: Path = ROOT) -> int:
    """Verify every runtime env var referenced in backend/ and relay/ appears in config/production.env.example."""
    runtime_vars = scan_runtime_env_vars(root)
    env_example = root / "config" / "production.env.example"
    documented = parse_env_example(env_example)
    missing = {
        var: paths for var, paths in runtime_vars.items() if var not in documented
    }
    if missing:
        details = "; ".join(
            f"{var} ({', '.join(paths)})" for var, paths in sorted(missing.items())
        )
        raise ValueError(
            f"config/production.env.example missing {len(missing)} runtime env var(s): {details}"
        )
    return len(runtime_vars)


def check_version_consistency(root: Path = ROOT) -> str:
    """Verify VERSION, README.md:L3, and CHANGELOG.md:L3 declare the exact same version."""
    version_path = root / "VERSION"
    readme_path = root / "README.md"
    changelog_path = root / "CHANGELOG.md"

    for p in (version_path, readme_path, changelog_path):
        if not p.is_file():
            raise ValueError(f"missing versioned file: {p.name}")

    version = version_path.read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError(f"VERSION has invalid semver: {version!r}")

    readme_lines = readme_path.read_text(encoding="utf-8").splitlines()
    if len(readme_lines) < 3:
        raise ValueError("README.md has fewer than 3 lines")
    readme_match = _SEMVER_RE.search(readme_lines[2])
    if not readme_match:
        raise ValueError("README.md:L3 does not contain a semantic version")
    readme_version = readme_match.group(1)

    changelog_lines = changelog_path.read_text(encoding="utf-8").splitlines()
    if len(changelog_lines) < 3:
        raise ValueError("CHANGELOG.md has fewer than 3 lines")
    changelog_match = _CHANGELOG_HEADING_RE.match(changelog_lines[2].strip())
    if not changelog_match:
        raise ValueError("CHANGELOG.md:L3 must start with '## X.Y.Z'")
    changelog_version = changelog_match.group(1)

    mismatches = []
    if readme_version != version:
        mismatches.append(f"README.md:L3={readme_version}")
    if changelog_version != version:
        mismatches.append(f"CHANGELOG.md:L3={changelog_version}")
    if mismatches:
        raise ValueError(
            f"version mismatch against VERSION={version}: {', '.join(mismatches)}"
        )
    return version


def check_all(root: Path = ROOT) -> tuple[int, str]:
    """Run all static drift checks and return (env_var_count, version)."""
    env_count = check_env_coverage(root)
    version = check_version_consistency(root)
    return env_count, version


def main() -> int:
    try:
        env_count, version = check_all(ROOT)
    except ValueError as exc:
        print(f"Drift check failed: {exc}", file=sys.stderr)
        return 1
    print(f"Drift OK: {env_count} runtime env vars covered, version {version} aligned")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
