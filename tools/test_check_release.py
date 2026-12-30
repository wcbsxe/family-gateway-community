"""Synthetic tests for the public source boundary."""

import unittest
import zipfile
from io import BytesIO
from unittest import mock

import check_release
from check_release import check_text, detect, history_revisions, permitted, verify_zip


class ReleaseTests(unittest.TestCase):
    def test_paths(self):
        for name in (
            "docs/test.md",
            "config/testing.env.example",
            "tools/check_release.py",
            ".github/workflows/ci.yml",
            ".github/workflows/release.yaml",
        ):
            self.assertTrue(permitted(name))
        for name in (
            "docs/../test.md",
            ".local/test.py",
            ".github/secret.txt",
            ".github/CODEOWNERS",
            ".github/workflows/script.sh",
            ".github/workflows/.hidden.yml",
            ".github/workflows/nested/ci.yml",
            "relay/.env",
            "relay/config.json",
            "backend/accounts/test.py",
            "docs/screenshot.png",
            "docs/private/key.md",
        ):
            self.assertFalse(permitted(name))

    def test_patterns(self):
        for value in (
            "sk-" + "a" * 26,
            "SECRET=" + "b" * 24,
            "SID=" + "c" * 14,
            "person@" + "mail.test",
            "8.8." + "8.8",
            "Bearer " + "x" * 22,
        ):
            self.assertIsNotNone(detect(value))
        self.assertIsNone(detect("127.0.0.1 admin@example.org"))
        self.assertIsNone(detect("committer GitHub <noreply@github.com>"))
        self.assertIsNone(detect("12345+bot@users.noreply.github.com"))
        for bad_email in (
            "alice@" + "github.com",
            "foo.noreply@" + "github.com",
            "noreply@" + "github.com.evil.org",
        ):
            self.assertEqual(detect(bad_email), "email")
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

    def test_history_revisions_scope(self):
        with mock.patch.object(check_release, "git", return_value=b"abc123\ndef456\n") as git_mock:
            self.assertEqual(history_revisions(head_only=False), ["abc123", "def456"])
            git_mock.assert_called_once_with("rev-list", "--all", "HEAD")

        with mock.patch.object(check_release, "git", return_value=b"abc123\n") as git_mock:
            self.assertEqual(history_revisions(head_only=True), ["abc123"])
            git_mock.assert_called_once_with("rev-list", "HEAD")


if __name__ == "__main__":
    unittest.main()
