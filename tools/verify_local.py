"""Unified zero-dependency local verification entry point for Family Gateway Community Edition.

Uses Python 3.11+ standard library only. Runs release index check, tool unit tests,
and Relay tests (when Node.js and dependencies are available), with optional
--build-dir integration for assembled backend pytest, ruff, and bun checks.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@dataclass
class StageResult:
    name: str
    status: str  # PASS | FAIL | SKIP
    detail: str


def _run_cmd(
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
) -> int:
    print(f"$ {' '.join(cmd)}", flush=True)
    proc = subprocess.run(cmd, cwd=cwd, env=env)
    return int(proc.returncode)


def _find_venv_bin(build_dir: Path, name: str) -> str | None:
    candidates = [
        build_dir / ".venv" / "bin" / name,
        build_dir / ".venv" / "Scripts" / f"{name}.exe",
        build_dir / ".venv" / "Scripts" / name,
    ]
    for path in candidates:
        if path.is_file():
            return str(path)
    return None


def _run_stage(
    name: str,
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
) -> StageResult:
    print(f"\n--- [{name}] ---", flush=True)
    rc = _run_cmd(cmd, cwd=cwd, env=env)
    if rc == 0:
        return StageResult(name, "PASS", "通过")
    return StageResult(name, "FAIL", f"退出码 {rc}")


def run_default_checks(root: Path = ROOT) -> list[StageResult]:
    results: list[StageResult] = []

    results.append(
        _run_stage(
            "check_index",
            [sys.executable, str(root / "tools" / "check_index.py")],
            cwd=root,
        )
    )

    results.append(
        _run_stage(
            "tools_unittest",
            [sys.executable, "-m", "unittest", "tools/test_check_release.py"],
            cwd=root,
        )
    )

    node = shutil.which("node")
    if not node:
        results.append(StageResult("relay_tests", "SKIP", "未检测到 node，已跳过 Relay 测试"))
    else:
        relay_tests = sorted((root / "relay" / "tests").glob("*.test.js"))
        node_modules = root / "relay" / "family-device" / "node_modules"
        if not relay_tests:
            results.append(StageResult("relay_tests", "SKIP", "未找到 relay/tests/*.test.js"))
        elif not node_modules.is_dir():
            results.append(
                StageResult(
                    "relay_tests",
                    "SKIP",
                    "缺少 relay/family-device/node_modules，请先运行 npm ci --prefix relay/family-device",
                )
            )
        else:
            results.append(
                _run_stage(
                    "relay_tests",
                    [node, "--test", *(str(p) for p in relay_tests)],
                    cwd=root,
                )
            )

    return results


def run_build_dir_checks(build_dir: Path, root: Path = ROOT) -> list[StageResult]:
    resolved = build_dir if build_dir.is_absolute() else (root / build_dir)
    if not resolved.is_dir():
        return [StageResult("build_dir", "FAIL", f"指定的组装目录不存在: {resolved}")]

    results: list[StageResult] = []
    py = _find_venv_bin(resolved, "python") or sys.executable

    # 1. pytest
    has_pytest = (
        subprocess.run(
            [py, "-c", "import pytest"],
            cwd=resolved,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )
    if not has_pytest:
        results.append(StageResult("build_pytest", "SKIP", f"环境中未安装 pytest ({py})，已跳过"))
    else:
        env = dict(os.environ)
        src_path = str(resolved / "src")
        env["PYTHONPATH"] = (
            f"{src_path}{os.pathsep}{env['PYTHONPATH']}" if env.get("PYTHONPATH") else src_path
        )
        results.append(
            _run_stage(
                "build_pytest",
                [py, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--tb=no"],
                cwd=resolved,
                env=env,
            )
        )

    # 2. ruff
    ruff = _find_venv_bin(resolved, "ruff") or shutil.which("ruff")
    if not ruff:
        results.append(StageResult("build_ruff", "SKIP", "未检测到 ruff，已跳过代码风格检查"))
    else:
        targets = [
            "src/aistudio_api/family",
            "src/aistudio_api/api/routes_family_admin.py",
            "tests/unit/test_production_profile.py",
            "tests/unit/conftest.py",
            str(root / "tools"),
        ]
        results.append(
            _run_stage(
                "build_ruff",
                [ruff, "check", *targets],
                cwd=resolved,
            )
        )

    # 3. bun (lint, type-check, build)
    web_dir = resolved / "web"
    bun = shutil.which("bun")
    if not web_dir.is_dir():
        results.append(StageResult("build_bun", "SKIP", "组装目录缺少 web 子目录，已跳过前端检查"))
    elif not bun:
        results.append(StageResult("build_bun", "SKIP", "未检测到 bun，已跳过前端 lint/type-check/build"))
    elif not (web_dir / "node_modules").is_dir():
        results.append(
            StageResult(
                "build_bun",
                "SKIP",
                "缺少 web/node_modules，请先在 web 目录运行 bun install --frozen-lockfile",
            )
        )
    else:
        for script in ("lint", "type-check", "build"):
            res = _run_stage(f"build_bun_{script}", [bun, "run", script], cwd=web_dir)
            results.append(res)

    return results


def print_summary(results: list[StageResult]) -> int:
    passed = sum(1 for r in results if r.status == "PASS")
    failed = sum(1 for r in results if r.status == "FAIL")
    skipped = sum(1 for r in results if r.status == "SKIP")

    print("\n=== 本地校验汇总 ===", flush=True)
    for item in results:
        print(f"[{item.status}] {item.name}: {item.detail}", flush=True)
    print(f"总计: {passed} 通过, {failed} 失败, {skipped} 跳过", flush=True)
    return 1 if failed else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Family Gateway 社区版统一本地校验入口（仅依赖 Python 标准库）"
    )
    parser.add_argument(
        "--build-dir",
        type=Path,
        default=None,
        help="可选：指定组装目录（如 .build/build1），追加执行 pytest、ruff 与 bun 检查",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    results = run_default_checks(ROOT)
    if args.build_dir is not None:
        results.extend(run_build_dir_checks(args.build_dir, ROOT))
    return print_summary(results)


if __name__ == "__main__":
    raise SystemExit(main())
