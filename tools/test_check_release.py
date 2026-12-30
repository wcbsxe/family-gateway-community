"""Synthetic tests for the public source boundary."""

import sys
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

TOOLS_DIR = str(Path(__file__).resolve().parent)
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

from check_release import check_text, detect, permitted, verify_zip  # noqa: E402


class ReleaseTests(unittest.TestCase):
    def test_paths(self):
        for name in (
            "CONTRIBUTING.md",
            "SECURITY.md",
            ".github/PULL_REQUEST_TEMPLATE.md",
            ".github/ISSUE_TEMPLATE/bug_report.yml",
            ".github/ISSUE_TEMPLATE/feature_request.yml",
            ".github/ISSUE_TEMPLATE/config.yml",
            ".github/workflows/ci.yml",
            ".github/workflows/release.yaml",
            "docs/test.md",
            "docs/升级指南.md",
            "config/testing.env.example",
            "tools/check_release.py",
            "tools/verify_local.py",
        ):
            self.assertTrue(permitted(name), name)
        for name in (
            "docs/../test.md",
            ".local/test.py",
            ".env",
            "relay/.env",
            "relay/config.json",
            "backend/accounts/test.py",
            "docs/screenshot.png",
            "docs/private/key.md",
            ".github/workflows/.hidden.yml",
            ".github/workflows/sub/ci.yml",
            ".github/workflows/ci.sh",
            ".github/workflows/ci.yml.bak",
            ".github/secret.txt",
            ".github/ISSUE_TEMPLATE/other.yml",
            ".github/.env",
        ):
            self.assertFalse(permitted(name), name)

    def test_patterns(self):
        for value in (
            "sk-" + "a" * 26,
            "SECRET=" + "b" * 24,
            "SID=" + "c" * 14,
            "person@" + "mail.test",
            "person@" + "github.com",
            "8.8." + "8.8",
            "Bearer " + "x" * 22,
        ):
            self.assertIsNotNone(detect(value))
        self.assertIsNone(detect("127.0.0.1 admin@example.org"))
        self.assertIsNone(detect("committer GitHub <noreply@github.com>"))
        self.assertIsNotNone(detect("LOCAL-ONLY", ["local-only"]))

    def test_private_configuration(self):
        self.assertEqual(detect("IdentityFile " + "demo-path"), "SSH host config")
        bundle = '{"cookies":[{"name":"test","value":"' + "a" * 30 + '"}]}'
        self.assertEqual(detect(bundle), "login bundle")

    def test_binary(self):
        with self.assertRaises(ValueError):
            check_text("docs/doc.md", b"test\x00", [])
        with self.assertRaises(ValueError):
            check_text("docs/testers/tester-1.png", b"new", [])

    def test_zip(self):
        data = BytesIO()
        with zipfile.ZipFile(data, "w") as z:
            z.writestr("family-gateway-community/LICENSE", b"example")
        verify_zip(data, {"LICENSE": b"example"})
        with self.assertRaises(ValueError):
            verify_zip(data, {"LICENSE": b"changed"})
        with self.assertRaises(ValueError):
            verify_zip(data, {})


if __name__ == "__main__":
    unittest.main()
