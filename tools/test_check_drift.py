"""Unit tests for tools/check_drift.py."""

import shutil
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS_DIR = str(Path(__file__).resolve().parent)
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import check_drift  # noqa: E402


class DriftGateTests(unittest.TestCase):
    def test_current_repo_passes(self):
        env_count, version = check_drift.check_all(check_drift.ROOT)
        self.assertGreaterEqual(env_count, 24)
        self.assertRegex(version, r"^\d+\.\d+\.\d+$")

    def test_missing_env_var_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend" / "src" / "aistudio_api" / "family").mkdir(parents=True)
            (root / "relay").mkdir(parents=True)
            (root / "config").mkdir(parents=True)
            (
                root / "backend" / "src" / "aistudio_api" / "family" / "sample.py"
            ).write_text(
                'import os\nNODE = os.getenv("AISTUDIO_FAMILY_NODE", "primary")\n',
                encoding="utf-8",
            )
            (root / "relay" / "sample.js").write_text(
                "const f = process.env.FAMILY_MAINTENANCE_FILE;\n",
                encoding="utf-8",
            )
            (root / "config" / "production.env.example").write_text(
                "# AISTUDIO_FAMILY_NODE=primary\n",
                encoding="utf-8",
            )
            with self.assertRaises(ValueError) as ctx:
                check_drift.check_env_coverage(root)
            self.assertIn("FAMILY_MAINTENANCE_FILE", str(ctx.exception))

    def test_deleting_real_env_var_from_template_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copytree(check_drift.ROOT / "backend" / "src", root / "backend" / "src")
            shutil.copytree(
                check_drift.ROOT / "relay",
                root / "relay",
                ignore=shutil.ignore_patterns("node_modules", "tests"),
            )
            (root / "config").mkdir(parents=True)
            original = (
                check_drift.ROOT / "config" / "production.env.example"
            ).read_text(encoding="utf-8")
            trimmed = "\n".join(
                line
                for line in original.splitlines()
                if "FAMILY_FIRST_TIMEOUT_FAST_S" not in line
            )
            (root / "config" / "production.env.example").write_text(
                trimmed + "\n", encoding="utf-8"
            )
            with self.assertRaises(ValueError) as ctx:
                check_drift.check_env_coverage(root)
            self.assertIn("FAMILY_FIRST_TIMEOUT_FAST_S", str(ctx.exception))

    def test_version_consistency_passes_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "VERSION").write_text("1.3.0\n", encoding="utf-8")
            (root / "README.md").write_text(
                "# Title\n\n**1.3.0** summary\n", encoding="utf-8"
            )
            (root / "CHANGELOG.md").write_text(
                "# Changelog\n\n## 1.3.0 · Release\n", encoding="utf-8"
            )
            self.assertEqual(check_drift.check_version_consistency(root), "1.3.0")

            # Mismatch README.md:L3
            (root / "README.md").write_text(
                "# Title\n\n**1.2.2** summary\n", encoding="utf-8"
            )
            with self.assertRaises(ValueError) as ctx:
                check_drift.check_version_consistency(root)
            self.assertIn("README.md:L3=1.2.2", str(ctx.exception))

            # Restore README, mismatch CHANGELOG.md:L3
            (root / "README.md").write_text(
                "# Title\n\n**1.3.0** summary\n", encoding="utf-8"
            )
            (root / "CHANGELOG.md").write_text(
                "# Changelog\n\n## 1.2.9 · Old\n", encoding="utf-8"
            )
            with self.assertRaises(ValueError) as ctx:
                check_drift.check_version_consistency(root)
            self.assertIn("CHANGELOG.md:L3=1.2.9", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
