"""Offline source distribution checks. No application or user data is opened."""
import io
import runpy
import tempfile
import unittest
import zipfile
from pathlib import Path

export = runpy.run_path(str(Path(__file__).with_name("export-source.py")))


class SourceRelease(unittest.TestCase):
    def test_public_host_but_no_bundled_plugins_or_state(self):
        for path in ("app/lib/extensions-host.js", "v05/js/extensions-ui.js",
                     "tools/extension-shortcuts.test.cjs", "mobile/flutter/mh_remote/pubspec.lock",
                     ".github/workflows/tests.yml", "v05/fonts/Geist-OFL.txt", "打开彗心.cmd",
                     "tools/build-macos.py", "tools/huixin-installer.nsi", ".github/workflows/desktop-macos.yml",
                     "COMMERCIAL_LICENSE.md", "PRIVACY.md", "docs/images/hero-workbench.png"):
            self.assertTrue(export["eligible"](path), path)
        for path in (
            "extensions/user/sidecars/demo/server.mjs", "extensions/.huixin-menu.json",
            "app/lib/extensions/plugin.js", "app/lib/plugins/user.js", "tools/plugins/demo.cjs",
            ".mh-local-app/data/state.json", "deliverables/demo.png", "PROJECT_MEMORY.md",
            "remote/data/registry.json", "remote/deploy/example.sh", "docs/internal/notes.md",
            "tools/local-installer.nsi", "tools/private.py", "dist/Huixin.app/Contents/MacOS/Huixin",
            "docs/design/assets/sample.png", "docs/images/nested/foo.png", "docs/images/script.svg",
            ".git/config", ".env", "tools/node_modules/a/b.cjs",
            "mobile/flutter/mh_remote/android/local.properties", "tools/credentials.json",
            "app/lib/../lib/example.js", "app/lib/example.js.bak", "app/lib/secret.local.json",
        ):
            self.assertFalse(export["eligible"](path), path)

    def test_source_scan_rejects_secret_shapes_without_echoing_contents(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "sample.js"
            for value in (
                "ghp_" + "a" * 36,
                "https://" + "person:dummy@host.invalid",
                "GOCSPX-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4",
                "1//" + "04_dummy_refresh_token_1234567890",
            ):
                path.write_text(value, encoding="utf8")
                with self.assertRaises(ValueError) as error:
                    export["read_source"](Path(root), path.name)
                self.assertNotIn(value, str(error.exception))

    def test_source_scan_does_not_false_positive_on_loopback_double_slash(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "clean.js"
            path.write_text('const u = "http://127.0.0.1//some-long-loopback-path-segment";\n', encoding="utf8")
            self.assertIn(b"127.0.0.1//some-long-loopback-path-segment", export["read_source"](Path(root), path.name))

    def test_symlink_escape(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)
            (path / "other").mkdir()
            try:
                (path / "link").symlink_to(path / "other", target_is_directory=True)
            except OSError as error:
                self.skipTest(str(error))
            with self.assertRaisesRegex(ValueError, "Link in source path"):
                export["read_source"](path, "link/sample.js")

    def test_png_readme_showcase_passes_binary_read_source(self):
        with tempfile.TemporaryDirectory() as root:
            img = Path(root) / "docs/images/hero-workbench.png"
            img.parent.mkdir(parents=True, exist_ok=True)
            # Includes NUL bytes to prove PNG assets bypass text-only checks.
            payload = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
            img.write_bytes(payload)
            self.assertEqual(export["read_source"](Path(root), "docs/images/hero-workbench.png"), payload)

    def test_deterministic_archive_includes_hidden_metadata_and_utf8_filenames(self):
        entries = {"打开彗心.cmd": b"echo test\r\n", ".gitignore": b"dist/\n"}
        content = export["pack"](entries)
        self.assertEqual(content, export["pack"](dict(reversed(list(entries.items())))))
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.namelist(), ["Huixin/.gitignore", "Huixin/打开彗心.cmd"])
            for name, data in entries.items():
                self.assertEqual(archive.read("Huixin/" + name), data)


if __name__ == "__main__":
    unittest.main()
