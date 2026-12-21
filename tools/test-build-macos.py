"""Offline checks for Finder metadata, multi-res icons, entitlements, signing/DMG plans, and symlinks."""
import io
import plistlib
import runpy
import stat
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

mac = runpy.run_path(str(Path(__file__).with_name("build-macos.py")))


class BundleTests(unittest.TestCase):
    def test_helpers_follow_their_binaries(self):
        ids = set()
        for suffix in ("", " (GPU)", " (Plugin)", " (Renderer)"):
            p = plistlib.dumps({"CFBundleName": "Electron Helper" + suffix})
            info = plistlib.loads(mac["brand_plist"](p, "0.5.0", helper=True))
            self.assertEqual(info["CFBundleExecutable"], "Huixin Helper" + suffix)
            ids.add(info["CFBundleIdentifier"])
        self.assertEqual(len(ids), 4)

    def test_application_multires_icon_and_version(self):
        demo = plistlib.dumps({"ElectronAsarIntegrity": {"dummy": {}}, "LSMinimumSystemVersion": "13.0"})
        p = plistlib.loads(mac["brand_plist"](demo, "0.5.0"))
        self.assertEqual(p["CFBundleDisplayName"], "彗心")
        self.assertEqual(p["CFBundleShortVersionString"], "0.5.0")
        self.assertEqual(p["LSMinimumSystemVersion"], "13.0")
        self.assertNotIn("ElectronAsarIntegrity", p)

        png = (mac["ROOT"] / "desktop/icon.png").read_bytes()
        data = mac["icon"](png)
        entries = mac["parse_icns"](data)
        slot_map = dict(entries)
        self.assertEqual(len(entries), len(mac["ICNS_SLOTS"]))
        for ostype, expected_size in mac["ICNS_SLOTS"]:
            self.assertIn(ostype, slot_map)
            w, h, _, _ = mac["png_info"](slot_map[ostype])
            self.assertEqual((w, h), (expected_size, expected_size), ostype)
        # Native 256px slot preserves the source PNG verbatim.
        self.assertEqual(slot_map[b"ic08"], png)
        # Pure-stdlib PNG resizer also works cleanly without Pillow.
        for size in (16, 64, 512):
            scaled = mac["_resize_png_stdlib"](png, size)
            w, h, _, _ = mac["png_info"](scaled)
            self.assertEqual((w, h), (size, size))

    def test_hardened_runtime_entitlements_plist(self):
        main_plist = plistlib.loads(mac["entitlements_plist"]("main"))
        helper_plist = plistlib.loads(mac["entitlements_plist"]("helper"))
        for key in (
            "com.apple.security.cs.allow-jit",
            "com.apple.security.cs.allow-unsigned-executable-memory",
            "com.apple.security.cs.disable-library-validation",
        ):
            self.assertTrue(main_plist[key], key)
            self.assertTrue(helper_plist[key], key)
        self.assertFalse(main_plist["com.apple.security.cs.allow-dyld-environment-variables"])
        self.assertFalse(helper_plist["com.apple.security.cs.allow-dyld-environment-variables"])
        self.assertTrue(main_plist["com.apple.security.device.audio-input"])
        self.assertNotIn("com.apple.security.device.audio-input", helper_plist)
        with tempfile.TemporaryDirectory(prefix="huixin-ent-") as tmp:
            emitted = mac["emit_entitlements"](Path(tmp))
            self.assertTrue(emitted["main"].is_file())
            self.assertTrue(emitted["helper"].is_file())
            self.assertEqual(plistlib.loads(emitted["main"].read_bytes()), main_plist)

    def test_codesign_notarize_and_dmg_command_plans_offline(self):
        with tempfile.TemporaryDirectory(prefix="huixin-sign-") as tmp:
            root = Path(tmp)
            app = root / "Huixin.app"
            node_bin = app / "Contents/Resources/app/runtime/node"
            native_addon = app / "Contents/Resources/app/runtime/pi/prebuild.node"
            fw_dylib = app / "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib"
            helper_app = app / "Contents/Frameworks/Huixin Helper.app"
            for fpath in (node_bin, native_addon, fw_dylib):
                fpath.parent.mkdir(parents=True, exist_ok=True)
                fpath.write_bytes(b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01")
            (helper_app / "Contents").mkdir(parents=True, exist_ok=True)

            emitted = mac["emit_entitlements"](root / "out")
            identity = "Developer ID Application: Huixin Test (TEAM123456)"
            cmds = mac["plan_codesign_commands"](app, identity, emitted["main"], emitted["helper"])
            # Inner runtime binaries & helpers must be signed before outer .app, and --deep is only for --verify.
            targets = [c[-1] for c in cmds[:-1]]
            self.assertIn(str(node_bin), targets)
            self.assertIn(str(native_addon), targets)
            self.assertIn(str(fw_dylib), targets)
            self.assertIn(str(helper_app), targets)
            self.assertEqual(targets[-1], str(app))
            for sign_cmd in cmds[:-1]:
                self.assertEqual(sign_cmd[0], "codesign")
                self.assertIn("--options", sign_cmd)
                self.assertIn("runtime", sign_cmd)
                self.assertIn("--timestamp", sign_cmd)
                self.assertNotIn("--deep", sign_cmd)
            self.assertEqual(cmds[-1][:4], ["codesign", "--verify", "--deep", "--strict"])

            # DMG creation & signing plan
            dmg_path = root / "out/Huixin-0.5.1-mac-arm64.dmg"
            dmg_cmds = mac["plan_dmg_commands"](root / "stage", dmg_path, sign_identity=identity)
            self.assertEqual(dmg_cmds[0][:3], ["hdiutil", "create", "-volname"])
            self.assertIn("UDZO", dmg_cmds[0])
            self.assertEqual(dmg_cmds[1][:2], ["codesign", "--force"])
            self.assertEqual(dmg_cmds[1][-1], str(dmg_path))

            # Notarization plans (disabled, keychain profile, API key, Apple ID, incomplete error)
            self.assertEqual(mac["plan_notarize_commands"](dmg_path, mac["resolve_release_options"]({})), [])

            profile_opts = mac["resolve_release_options"]({"HUIXIN_MAC_NOTARY_PROFILE": "huixin-notary"})
            notary_dmg = mac["plan_notarize_commands"](dmg_path, profile_opts, staple=True)
            self.assertEqual(notary_dmg[0][:3], ["xcrun", "notarytool", "submit"])
            self.assertIn("--keychain-profile", notary_dmg[0])
            self.assertEqual(notary_dmg[1], ["xcrun", "stapler", "staple", str(dmg_path)])
            self.assertEqual(notary_dmg[2], ["xcrun", "stapler", "validate", str(dmg_path)])

            # ZIP archives cannot be stapled by Apple stapler.
            zip_path = root / "out/Huixin-0.5.1-mac-arm64.zip"
            notary_zip = mac["plan_notarize_commands"](zip_path, profile_opts, staple=True)
            self.assertEqual(len(notary_zip), 1)

            # Incomplete credentials fail closed.
            bad_opts = mac["resolve_release_options"]({"APPLE_ID": "dev@example.com"})
            with self.assertRaises(ValueError):
                mac["plan_notarize_commands"](dmg_path, bad_opts)

            # Full finalize_macos_artifacts orchestration with injected runner on Windows.
            recorded = []

            def fake_run(cmd):
                recorded.append(cmd)
                if cmd[:2] == ["ditto", "-xk"]:
                    target_dir = Path(cmd[3])
                    (target_dir / "Huixin.app/Contents/Resources/app/runtime").mkdir(parents=True, exist_ok=True)
                    (target_dir / "Huixin.app/Contents/Resources/app/runtime/node").write_bytes(b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01")
                elif cmd[:2] == ["hdiutil", "create"]:
                    Path(cmd[-1]).write_bytes(b"synthetic-dmg")

            zip_path.parent.mkdir(parents=True, exist_ok=True)
            zip_path.write_bytes(b"synthetic-zip")
            opts = mac["resolve_release_options"]({
                "HUIXIN_MAC_SIGN_IDENTITY": identity,
                "HUIXIN_MAC_NOTARY_PROFILE": "huixin-notary",
                "HUIXIN_MAC_BUILD_DMG": "1",
            })
            res = mac["finalize_macos_artifacts"](zip_path, "arm64", "0.5.1", root / "out", opts, run_cmd=fake_run)
            self.assertTrue(res["signed"])
            self.assertTrue(res["notarized"])
            self.assertEqual(res["dmg"], dmg_path)
            self.assertTrue(any(c[0] == "codesign" for c in recorded))
            self.assertTrue(any(c[:2] == ["hdiutil", "create"] for c in recorded))
            self.assertTrue(any(c[:3] == ["xcrun", "notarytool", "submit"] for c in recorded))
            self.assertTrue(any(c[:3] == ["xcrun", "stapler", "staple"] for c in recorded))

    def test_mixed_platforms_refused(self):
        apple = bytes.fromhex("cffaedfe0c000001")
        intel = bytes.fromhex("cffaedfe07000001")
        for arch, correct, incorrect in [("arm64", apple, intel), ("x64", intel, apple)]:
            mac["check_macho"](correct, arch)
            with self.assertRaises(ValueError):
                mac["check_macho"](incorrect, arch)

    def test_preserves_unix_modes_and_refuses_external_links(self):
        out = io.BytesIO()
        folder = mac["APP"] + "Frameworks/Example.framework/Versions/"
        with ZipFile(out, "w") as z:
            mac["add"](z, folder + "Current", b"A", 0o120755)
            mac["add"](z, folder + "A/tool", b"synthetic", 0o100755)
            for name, target in [(folder + "unsafe", b"../../../../escape"), (folder + "unsafe2", b"/tmp/trap"),
                                 (mac["RES"] + "file", b"relative"), ("../tmp", b"file")]:
                with self.assertRaises(ValueError):
                    mac["add"](z, name, target, 0o120755)
        with ZipFile(out) as z:
            self.assertTrue(stat.S_ISLNK(z.getinfo(folder + "Current").external_attr >> 16))
            self.assertEqual(z.getinfo(folder + "A/tool").external_attr >> 16, 0o100755)


if __name__ == "__main__":
    unittest.main()
