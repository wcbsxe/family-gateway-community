"""Unit tests for tools/verify_local.py."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOLS_DIR = str(Path(__file__).resolve().parent)
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import verify_local  # noqa: E402


class VerifyLocalTests(unittest.TestCase):
    def test_print_summary_exit_code(self):
        ok_results = [
            verify_local.StageResult("a", "PASS", "通过"),
            verify_local.StageResult("b", "SKIP", "未安装工具"),
        ]
        self.assertEqual(verify_local.print_summary(ok_results), 0)

        fail_results = [
            verify_local.StageResult("a", "PASS", "通过"),
            verify_local.StageResult("b", "FAIL", "退出码 1"),
        ]
        self.assertEqual(verify_local.print_summary(fail_results), 1)

    def test_missing_build_dir_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "does-not-exist"
            results = verify_local.run_build_dir_checks(missing, Path(tmp))
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0].status, "FAIL")

    def test_skips_when_optional_tools_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            build_dir = Path(tmp) / "build1"
            (build_dir / "web").mkdir(parents=True)
            fake_proc = mock.Mock(returncode=1)
            with (
                mock.patch("verify_local.shutil.which", return_value=None),
                mock.patch("verify_local.subprocess.run", return_value=fake_proc),
            ):
                results = verify_local.run_build_dir_checks(build_dir, Path(tmp))
            statuses = {r.name: r.status for r in results}
            self.assertEqual(statuses["build_pytest"], "SKIP")
            self.assertEqual(statuses["build_ruff"], "SKIP")
            self.assertEqual(statuses["build_bun"], "SKIP")


if __name__ == "__main__":
    unittest.main()
