"""Unit tests for config template coverage and version consistency checks."""

import tempfile
import unittest
from pathlib import Path

from check_config_version import (
    ROOT,
    check_env_coverage,
    check_repo,
    check_version_consistency,
    main,
    scan_runtime_env_vars,
)


def _seed_minimal_repo(base: Path, *, version: str = "1.3.0") -> None:
    (base / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    (base / "README.md").write_text(
        f"# Demo\n\n**{version}** · Demo\n", encoding="utf-8"
    )
    (base / "CHANGELOG.md").write_text(
        f"# Changelog\n\n## {version} · Release\n", encoding="utf-8"
    )
    (base / "config").mkdir(parents=True, exist_ok=True)
    (base / "config" / "production.env.example").write_text(
        "FAMILY_PROFILE=production\n# AISTUDIO_FAMILY_NODE=primary\n",
        encoding="utf-8",
    )
    (base / "backend" / "src" / "demo").mkdir(parents=True, exist_ok=True)
    (base / "backend" / "src" / "demo" / "app.py").write_text(
        'import os\nX = os.getenv("AISTUDIO_FAMILY_NODE", "primary")\n',
        encoding="utf-8",
    )
    (base / "relay").mkdir(parents=True, exist_ok=True)
    (base / "relay" / "index.js").write_text(
        "const p = process.env.FAMILY_PROFILE || 'production';\n",
        encoding="utf-8",
    )


class ConfigVersionTests(unittest.TestCase):
    def test_minimal_repo_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed_minimal_repo(root)
            self.assertEqual(check_repo(root), [])
            self.assertEqual(main(["--root", str(root)]), 0)

    def test_missing_env_var_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed_minimal_repo(root)
            (root / "config" / "production.env.example").write_text(
                "FAMILY_PROFILE=production\n", encoding="utf-8"
            )
            errors = check_env_coverage(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("AISTUDIO_FAMILY_NODE", errors[0])
            self.assertEqual(main(["--root", str(root)]), 1)

    def test_readme_version_mismatch_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed_minimal_repo(root, version="1.3.0")
            (root / "README.md").write_text(
                "# Demo\n\n**1.2.2** · Demo\n", encoding="utf-8"
            )
            errors = check_version_consistency(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("README.md:L3", errors[0])
            self.assertEqual(main(["--root", str(root)]), 1)

    def test_changelog_version_mismatch_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed_minimal_repo(root, version="1.3.0")
            (root / "CHANGELOG.md").write_text(
                "# Changelog\n\n## 1.2.2 · Old\n", encoding="utf-8"
            )
            errors = check_version_consistency(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("CHANGELOG.md:L3", errors[0])
            self.assertEqual(main(["--root", str(root)]), 1)

    def test_ignores_tests_and_node_modules(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed_minimal_repo(root)
            (root / "relay" / "tests").mkdir(parents=True, exist_ok=True)
            (root / "relay" / "tests" / "x.test.js").write_text(
                "const u = process.env.FAMILY_TEST_ONLY_UNUSED;\n", encoding="utf-8"
            )
            found = scan_runtime_env_vars(root)
            self.assertNotIn("FAMILY_TEST_ONLY_UNUSED", found)
            self.assertEqual(check_repo(root), [])

    def test_current_repo_passes(self):
        self.assertEqual(check_repo(ROOT), [])


if __name__ == "__main__":
    unittest.main()
