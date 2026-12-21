"""Build Huixin.app ZIPs (and optional signed/notarized DMGs) from pinned macOS runtimes."""
import argparse
import hashlib
import io
import json
import os
import plistlib
import posixpath
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import zlib
from pathlib import Path, PurePosixPath
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

try:
    from PIL import Image as _PILImage
except ImportError:
    _PILImage = None

ROOT = Path(__file__).resolve().parents[1]
APP = "Huixin.app/Contents/"
RES = APP + "Resources/"
ID = "com.huixin.desktop"
ELECTRON = "45.7.0"
NODE = "24.22.1"
# Published checksums from Electron's SHASUMS256.txt and nodejs.org/dist.
DIGESTS = {
    "arm64": ("6ccded869a1211225ae94258a0988429fe02aedbdafd979e09fb91c9445a01b3",
              "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7"),
    "x64": ("1c1610dd4f2176690ad8b89a4db62f1beef155c05db372bd5c5c4493f5bc3091",
            "d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035"),
}
CPU = {"arm64": 0x0100000C, "x64": 0x01000007}
MACHO_MAGICS = {
    b"\xcf\xfa\xed\xfe",
    b"\xce\xfa\xed\xfe",
    b"\xfe\xed\xfa\xcf",
    b"\xfe\xed\xfa\xce",
    b"\xca\xfe\xba\xbe",
    b"\xbe\xba\xfe\xca",
}
# Standard macOS PNG-backed ICNS slots (16px..1024px including Retina @2x).
ICNS_SLOTS = (
    (b"icp4", 16),
    (b"ic11", 32),   # 16x16@2x
    (b"icp5", 32),
    (b"ic12", 64),   # 32x32@2x
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic13", 256),  # 128x128@2x
    (b"ic08", 256),
    (b"ic14", 512),  # 256x256@2x
    (b"ic09", 512),
    (b"ic10", 1024),  # 512x512@2x
)


def digest(file):
    sha = hashlib.sha256()
    with file.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def check_macho(header, arch):
    if header[:8] != struct.pack("<II", 0xFEEDFACF, CPU[arch]):
        raise ValueError("Wrong Mach-O architecture: " + arch)


def is_macho_file(path):
    try:
        with Path(path).open("rb") as stream:
            return stream.read(4) in MACHO_MAGICS
    except OSError:
        return False


def png_info(png):
    if not png.startswith(b"\x89PNG\r\n\x1a\n") or len(png) < 33 or png[12:16] != b"IHDR":
        raise ValueError("Expected a valid PNG image")
    width, height, bit_depth, color_type, compression, filter_method, interlace = struct.unpack(">IIBBBBB", png[16:29])
    if compression != 0 or filter_method != 0 or interlace != 0:
        raise ValueError("Unsupported PNG encoding")
    return width, height, bit_depth, color_type


def _png_chunk(chunk_type, payload):
    crc = zlib.crc32(chunk_type)
    crc = zlib.crc32(payload, crc) & 0xFFFFFFFF
    return struct.pack(">I4s", len(payload), chunk_type) + payload + struct.pack(">I", crc)


def _paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_png_rgba(png):
    width, height, bit_depth, color_type = png_info(png)
    if bit_depth != 8 or color_type not in (2, 6):
        raise ValueError("Pure-stdlib PNG fallback supports 8-bit RGB/RGBA PNGs only")
    bpp = 4 if color_type == 6 else 3
    idat = bytearray()
    pos = 8
    while pos + 8 <= len(png):
        length, ctype = struct.unpack(">I4s", png[pos:pos + 8])
        pos += 8
        chunk_data = png[pos:pos + length]
        pos += length + 4  # skip CRC
        if ctype == b"IDAT":
            idat.extend(chunk_data)
        elif ctype == b"IEND":
            break
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    if len(raw) < height * (stride + 1):
        raise ValueError("Truncated PNG image data")
    rows = []
    prev = bytearray(stride)
    idx = 0
    for _ in range(height):
        flt = raw[idx]
        idx += 1
        line = bytearray(raw[idx:idx + stride])
        idx += stride
        if flt == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif flt == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif flt == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif flt == 4:  # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(a, b, c)) & 0xFF
        elif flt != 0:
            raise ValueError(f"Unsupported PNG filter: {flt}")
        prev = line
        if bpp == 4:
            rows.append(line)
        else:
            rgba = bytearray(width * 4)
            for x in range(width):
                rgba[x * 4:x * 4 + 3] = line[x * 3:x * 3 + 3]
                rgba[x * 4 + 3] = 255
            rows.append(rgba)
    return width, height, rows


def _encode_png_rgba(width, height, rows):
    raw = bytearray()
    for row in rows:
        raw.append(0)  # Filter type 0 (None)
        raw.extend(row)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    compressed = zlib.compress(bytes(raw), level=6)
    return b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", compressed) + _png_chunk(b"IEND", b"")


def _resize_png_stdlib(png, target_size):
    src_w, src_h, rows = _decode_png_rgba(png)
    if src_w == target_size and src_h == target_size:
        return png
    # Downsample cleanly by box-averaging in 2x steps before final bilinear pass.
    while src_w >= target_size * 2 and src_h >= target_size * 2 and src_w % 2 == 0 and src_h % 2 == 0:
        nw, nh = src_w // 2, src_h // 2
        next_rows = []
        for y in range(nh):
            r0 = rows[y * 2]
            r1 = rows[y * 2 + 1]
            out = bytearray(nw * 4)
            for x in range(nw):
                o = x * 4
                i0 = x * 8
                i1 = i0 + 4
                for c in range(4):
                    out[o + c] = (r0[i0 + c] + r0[i1 + c] + r1[i0 + c] + r1[i1 + c] + 2) >> 2
            next_rows.append(out)
        rows = next_rows
        src_w, src_h = nw, nh

    if src_w == target_size and src_h == target_size:
        return _encode_png_rgba(target_size, target_size, rows)

    out_rows = []
    scale_x = (src_w - 1) / max(1, target_size - 1)
    scale_y = (src_h - 1) / max(1, target_size - 1)
    for y in range(target_size):
        fy = y * scale_y
        y0 = int(fy)
        y1 = min(y0 + 1, src_h - 1)
        wy = fy - y0
        r0 = rows[y0]
        r1 = rows[y1]
        out = bytearray(target_size * 4)
        for x in range(target_size):
            fx = x * scale_x
            x0 = int(fx)
            x1 = min(x0 + 1, src_w - 1)
            wx = fx - x0
            i00 = x0 * 4
            i10 = x1 * 4
            o = x * 4
            for c in range(4):
                top = r0[i00 + c] * (1.0 - wx) + r0[i10 + c] * wx
                bot = r1[i00 + c] * (1.0 - wx) + r1[i10 + c] * wx
                out[o + c] = max(0, min(255, int(round(top * (1.0 - wy) + bot * wy))))
        out_rows.append(out)
    return _encode_png_rgba(target_size, target_size, out_rows)


def resize_png(png, target_size):
    width, height, _, _ = png_info(png)
    if width == target_size and height == target_size:
        return png
    if _PILImage is not None:
        resampling = getattr(getattr(_PILImage, "Resampling", _PILImage), "LANCZOS")
        with _PILImage.open(io.BytesIO(png)) as img:
            converted = img.convert("RGBA").resize((target_size, target_size), resampling)
            buf = io.BytesIO()
            converted.save(buf, format="PNG", optimize=True)
            return buf.getvalue()
    return _resize_png_stdlib(png, target_size)


def parse_icns(data):
    if len(data) < 8 or data[:4] != b"icns":
        raise ValueError("Invalid ICNS header")
    total_len = struct.unpack(">I", data[4:8])[0]
    if total_len != len(data):
        raise ValueError("Corrupted ICNS length")
    entries = []
    pos = 8
    while pos < total_len:
        if pos + 8 > total_len:
            raise ValueError("Truncated ICNS entry")
        ostype, entry_len = struct.unpack(">4sI", data[pos:pos + 8])
        if entry_len < 8 or pos + entry_len > total_len:
            raise ValueError("Invalid ICNS entry length")
        entries.append((ostype, data[pos + 8:pos + entry_len]))
        pos += entry_len
    return entries


def icon(png):
    width, height, _, _ = png_info(png)
    if width != height or width < 256:
        raise ValueError("Expected a square desktop icon >= 256px")
    rendered = {}
    chunks = bytearray()
    for ostype, size in ICNS_SLOTS:
        if size not in rendered:
            rendered[size] = png if size == width else resize_png(png, size)
        blob = rendered[size]
        chunks.extend(struct.pack(">4sI", ostype, len(blob) + 8))
        chunks.extend(blob)
    return struct.pack(">4sI", b"icns", len(chunks) + 8) + bytes(chunks)


def entitlements_plist(kind="main"):
    """Emit Apple Hardened Runtime entitlements XML plist for Electron & Node child processes."""
    if kind not in ("main", "helper"):
        raise ValueError("Unsupported entitlements kind: " + str(kind))
    payload = {
        "com.apple.security.cs.allow-jit": True,
        "com.apple.security.cs.allow-unsigned-executable-memory": True,
        "com.apple.security.cs.disable-library-validation": True,
        "com.apple.security.cs.allow-dyld-environment-variables": False,
    }
    if kind == "main":
        payload["com.apple.security.device.audio-input"] = True
        payload["com.apple.security.automation.apple-events"] = True
    return plistlib.dumps(payload, fmt=plistlib.FMT_XML, sort_keys=True)


def emit_entitlements(dest_dir):
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    main_path = dest_dir / "entitlements.plist"
    helper_path = dest_dir / "entitlements-helper.plist"
    main_path.write_bytes(entitlements_plist("main"))
    helper_path.write_bytes(entitlements_plist("helper"))
    return {"main": main_path, "helper": helper_path}


def resolve_release_options(env=None, dmg=False, sign_identity=None):
    source = os.environ if env is None else env
    identity = (sign_identity or source.get("HUIXIN_MAC_SIGN_IDENTITY") or source.get("APPLE_SIGN_IDENTITY") or "").strip()
    notary_profile = (source.get("HUIXIN_MAC_NOTARY_PROFILE") or "").strip()
    apple_id = (source.get("APPLE_ID") or "").strip()
    apple_team_id = (source.get("APPLE_TEAM_ID") or "").strip()
    apple_password = (source.get("APPLE_APP_SPECIFIC_PASSWORD") or "").strip()
    api_key = (source.get("APPLE_API_KEY") or "").strip()
    api_key_id = (source.get("APPLE_API_KEY_ID") or "").strip()
    api_issuer = (source.get("APPLE_API_ISSUER") or "").strip()
    build_dmg = bool(dmg) or (source.get("HUIXIN_MAC_BUILD_DMG", "").strip() == "1")
    return {
        "sign_identity": identity,
        "notary_profile": notary_profile,
        "apple_id": apple_id,
        "apple_team_id": apple_team_id,
        "apple_password": apple_password,
        "api_key": api_key,
        "api_key_id": api_key_id,
        "api_issuer": api_issuer,
        "build_dmg": build_dmg,
    }


def plan_codesign_commands(app_dir, identity, main_entitlements, helper_entitlements=None):
    if not identity:
        raise ValueError("Missing macOS signing identity")
    app_path = Path(app_dir)
    main_ent = str(main_entitlements)
    helper_ent = str(helper_entitlements or main_entitlements)

    def sign_cmd(target, ent=None):
        cmd = ["codesign", "--force", "--options", "runtime", "--timestamp"]
        if ent:
            cmd.extend(["--entitlements", ent])
        cmd.extend(["--sign", identity, str(target)])
        return cmd

    commands = []
    seen = set()

    def push_unique(target, ent=None):
        key = str(target)
        if key in seen:
            return
        seen.add(key)
        commands.append(sign_cmd(target, ent))

    # 1. Sign bundled Node runtime binaries and native addons inside Resources/app/runtime.
    runtime_dir = app_path / "Contents" / "Resources" / "app" / "runtime"
    if runtime_dir.is_dir():
        runtime_targets = []
        for dirpath, _, filenames in os.walk(runtime_dir, followlinks=False):
            for fname in filenames:
                fpath = Path(dirpath) / fname
                if fpath.is_symlink():
                    continue
                if fpath.suffix.lower() in {".dylib", ".so", ".node"} or fname == "node" or is_macho_file(fpath):
                    runtime_targets.append(fpath)
        for target in sorted(runtime_targets, key=lambda p: (-len(p.parts), str(p))):
            push_unique(target, helper_ent)

    # 2. Sign libraries, helpers, and frameworks inside Contents/Frameworks from deepest outward.
    frameworks_dir = app_path / "Contents" / "Frameworks"
    if frameworks_dir.is_dir():
        inner_bins = []
        nested_bundles = []
        for dirpath, dirnames, filenames in os.walk(frameworks_dir, followlinks=False):
            current = Path(dirpath)
            for dname in list(dirnames):
                dpath = current / dname
                if dpath.is_symlink():
                    dirnames.remove(dname)
                    continue
                if dname.endswith(".app") or dname.endswith(".framework"):
                    nested_bundles.append(dpath)
            for fname in filenames:
                fpath = current / fname
                if fpath.is_symlink():
                    continue
                if fpath.suffix.lower() in {".dylib", ".so", ".node"}:
                    inner_bins.append(fpath)
        for target in sorted(inner_bins, key=lambda p: (-len(p.parts), str(p))):
            push_unique(target)
        for bundle in sorted(nested_bundles, key=lambda p: (-len(p.parts), str(p))):
            if bundle.name.endswith(".app"):
                push_unique(bundle, helper_ent)
            else:
                push_unique(bundle)

    # 3. Sign the outer Huixin.app bundle last and verify strictly.
    push_unique(app_path, main_ent)
    commands.append(["codesign", "--verify", "--deep", "--strict", "--verbose=2", str(app_path)])
    return commands


def plan_dmg_commands(stage_dir, dmg_path, volume_name="彗心", sign_identity=""):
    commands = [[
        "hdiutil", "create",
        "-volname", volume_name,
        "-srcfolder", str(stage_dir),
        "-ov",
        "-format", "UDZO",
        str(dmg_path),
    ]]
    if sign_identity:
        commands.append(["codesign", "--force", "--timestamp", "--sign", sign_identity, str(dmg_path)])
    return commands


def plan_notarize_commands(artifact_path, release_opts, staple=True):
    artifact = Path(artifact_path)
    profile = release_opts.get("notary_profile") or ""
    api_key = release_opts.get("api_key") or ""
    api_key_id = release_opts.get("api_key_id") or ""
    api_issuer = release_opts.get("api_issuer") or ""
    apple_id = release_opts.get("apple_id") or ""
    apple_team_id = release_opts.get("apple_team_id") or ""
    apple_password = release_opts.get("apple_password") or ""

    has_any = any([profile, api_key, api_key_id, api_issuer, apple_id, apple_team_id, apple_password])
    if not has_any:
        return []

    submit = ["xcrun", "notarytool", "submit", str(artifact)]
    if profile:
        submit.extend(["--keychain-profile", profile])
    elif api_key or api_key_id or api_issuer:
        if not (api_key and api_key_id and api_issuer):
            raise ValueError("Incomplete App Store Connect API notarization credentials")
        submit.extend(["--key", api_key, "--key-id", api_key_id, "--issuer", api_issuer])
    else:
        if not (apple_id and apple_team_id and apple_password):
            raise ValueError("Incomplete Apple ID notarization credentials")
        submit.extend(["--apple-id", apple_id, "--team-id", apple_team_id, "--password", apple_password])
    submit.append("--wait")

    commands = [submit]
    if staple and artifact.suffix.lower() in {".dmg", ".app", ".pkg"}:
        commands.append(["xcrun", "stapler", "staple", str(artifact)])
        commands.append(["xcrun", "stapler", "validate", str(artifact)])
    return commands


def finalize_macos_artifacts(archive_path, arch, version, dest, release_opts, run_cmd=subprocess.check_call):
    dest = Path(dest)
    entitlements = emit_entitlements(dest)
    result = {"zip": Path(archive_path), "entitlements": entitlements, "signed": False, "notarized": False, "dmg": None}
    sign_identity = release_opts.get("sign_identity") or ""
    build_dmg = bool(release_opts.get("build_dmg"))
    if not sign_identity and not build_dmg:
        return result

    if sys.platform != "darwin" and run_cmd is subprocess.check_call:
        raise RuntimeError("macOS codesign/notarytool/hdiutil packaging requires running on macOS (darwin)")

    stage_root = Path(tempfile.mkdtemp(prefix=f"huixin-mac-{arch}-"))
    try:
        app_dir = stage_root / "Huixin.app"
        run_cmd(["ditto", "-xk", str(archive_path), str(stage_root)])
        if sign_identity:
            for cmd in plan_codesign_commands(app_dir, sign_identity, entitlements["main"], entitlements["helper"]):
                run_cmd(cmd)
            result["signed"] = True
            signed_zip = stage_root / Path(archive_path).name
            run_cmd(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", str(app_dir), str(signed_zip)])
            if signed_zip.exists():
                shutil.move(str(signed_zip), str(archive_path))
            zip_notary = plan_notarize_commands(archive_path, release_opts, staple=False)
            for cmd in zip_notary:
                run_cmd(cmd)
            if zip_notary:
                result["notarized"] = True

        if build_dmg:
            dmg_stage = stage_root / "dmg-stage"
            dmg_stage.mkdir(parents=True, exist_ok=True)
            dmg_app = dmg_stage / "Huixin.app"
            if app_dir.exists():
                run_cmd(["ditto", str(app_dir), str(dmg_app)])
            applications_link = dmg_stage / "Applications"
            if not applications_link.exists() and not applications_link.is_symlink():
                try:
                    os.symlink("/Applications", applications_link)
                except OSError:
                    # Windows non-elevated mock tests cannot create symlinks; macOS always supports it.
                    pass
            dmg_path = dest / f"Huixin-{version}-mac-{arch}.dmg"
            for cmd in plan_dmg_commands(dmg_stage, dmg_path, volume_name="彗心", sign_identity=sign_identity):
                run_cmd(cmd)
            dmg_notary = plan_notarize_commands(dmg_path, release_opts, staple=True)
            for cmd in dmg_notary:
                run_cmd(cmd)
            if dmg_notary:
                result["notarized"] = True
            result["dmg"] = dmg_path
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    return result


def brand_plist(data, version, helper=False):
    info = plistlib.loads(data)
    if helper:
        name = info["CFBundleName"].replace("Electron Helper", "Huixin Helper")
        suffix = re.fullmatch(r"Huixin Helper(?: \((Renderer|GPU|Plugin)\))?", name)
        if not suffix:
            raise ValueError("Unexpected Electron helper")
        bundle = ID + ".helper" + (("." + suffix[1].lower()) if suffix[1] else "")
        info.update(CFBundleDisplayName=name, CFBundleName=name, CFBundleExecutable=name, CFBundleIdentifier=bundle)
    else:
        info.pop("ElectronAsarIntegrity", None)  # Upstream's demo default_app.asar is omitted.
        info.update(CFBundleIdentifier=ID, CFBundleDisplayName="彗心", CFBundleName="Huixin",
                    CFBundleExecutable="Huixin", CFBundleIconFile="Huixin.icns",
                    NSHumanReadableCopyright="Copyright © 2026 彗心（Huixin）项目著作权人",
                    NSMicrophoneUsageDescription="彗心在你使用语音输入时采集麦克风声音。",
                    NSAudioCaptureUsageDescription="仅在你选择共享音频时采集声音。")
    info.update(CFBundleVersion=version, CFBundleShortVersionString=version)
    return plistlib.dumps(info)


def plan(arch, pi):
    # The same file policy and dependency lock checks apply to Windows and Mac.
    script = """
    const b = require('./tools/build-mh-windows.cjs');
    const plan = b.planApplication({platform:'darwin',arch:process.argv[1],pi:process.argv[2]});
    process.stdout.write(JSON.stringify({app: b.applicationPackage(), files: plan.items}));
    """
    output = subprocess.check_output(["node", "-e", script, arch, str(pi)], cwd=ROOT)
    return json.loads(output)


def add(archive, name, data, mode=0o100644):
    if (not name.startswith("Huixin.app/") or "\\" in name or ":" in name or
            any(part in {"", ".", ".."} for part in name.rstrip("/").split("/"))):
        raise ValueError("Unsafe bundle path")
    if stat.S_ISLNK(mode):
        link = data.decode("utf8")
        target = posixpath.normpath(posixpath.join(posixpath.dirname(name), link))
        if not target.startswith(APP + "Frameworks/") or not name.startswith(APP + "Frameworks/"):
            raise ValueError("Unexpected framework link")
    elif not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
        raise ValueError("Unexpected bundle entry")
    meta = ZipInfo(name)
    meta.create_system = 3
    meta.external_attr = mode << 16 | (0x10 if name.endswith("/") else 0)
    archive.writestr(meta, data, compress_type=ZIP_DEFLATED, compresslevel=6)


def electron_files(out, source, version):
    with ZipFile(source) as z:
        for entry in z.infolist():
            original = entry.filename
            if original in {"LICENSE", "LICENSES.chromium.html"}:
                add(out, RES + original, z.read(entry))
                continue
            if original in {"version", "Electron.app/Contents/Resources/default_app.asar",
                            "Electron.app/Contents/Resources/electron.icns"}:
                continue
            if not original.startswith("Electron.app/"):
                raise ValueError("Invalid Electron package")
            name = original.replace("Electron.app/", "Huixin.app/", 1).replace("Electron Helper", "Huixin Helper")
            if name == APP + "MacOS/Electron":
                name = APP + "MacOS/Huixin"
            data = z.read(entry)
            if name == APP + "Info.plist":
                data = brand_plist(data, version)
            elif "Huixin Helper" in name and name.endswith("/Contents/Info.plist"):
                data = brand_plist(data, version, helper=True)
            add(out, name, data, entry.external_attr >> 16)


def verify(file, arch):
    with ZipFile(file) as z:
        names = z.namelist()
        if len(names) != len({name.casefold() for name in names}) or z.testzip():
            raise ValueError("Invalid desktop archive")
        for name in names:
            if not name.startswith("Huixin.app/"):
                raise ValueError("Unexpected top-level file")
            if name.startswith(RES + "app/") and not name.startswith(RES + "app/runtime/pi/node_modules/"):
                if {"extensions", "plugins", ".mh-local-app", ".git", "deliverables", "data"} & set(PurePosixPath(name.lower()).parts):
                    raise ValueError("Private directory in application")
        for name in [RES + "app/runtime/node", APP + "MacOS/Huixin",
                     APP + "Frameworks/Electron Framework.framework/Versions/A/Electron Framework"]:
            if not z.getinfo(name).external_attr >> 16 & 0o111:
                raise ValueError("Not executable: " + name)
            with z.open(name) as binary:
                check_macho(binary.read(8), arch)
        apps = [name for name in names if name.endswith(".app/Contents/Info.plist")]
        if len(apps) != 5:
            raise ValueError("Incomplete Electron shell")
        for name in apps:
            info = plistlib.loads(z.read(name))
            exe = name.removesuffix("Info.plist") + "MacOS/" + info["CFBundleExecutable"]
            if not info["CFBundleIdentifier"].startswith(ID) or not z.getinfo(exe).external_attr >> 16 & 0o111:
                raise ValueError("Incorrect bundle metadata: " + name)
            with z.open(exe) as binary:
                check_macho(binary.read(8), arch)
        for path in ["app/package.json", "app/desktop/packaged-entry.cjs", "app/backend/app/lib/relay.js",
                     "app/backend/v05/js/group-address.js", "app/v05/index.html", "app/LICENSE", "app/runtime/LICENSE",
                     "app/runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js", "Huixin.icns",
                     "LICENSE", "LICENSES.chromium.html"]:
            z.getinfo(RES + path)
        icns_entries = dict(parse_icns(z.read(RES + "Huixin.icns")))
        for ostype, expected_size in ICNS_SLOTS:
            if ostype not in icns_entries:
                raise ValueError("Missing ICNS resolution slot: " + ostype.decode("ascii"))
            w, h, _, _ = png_info(icns_entries[ostype])
            if (w, h) != (expected_size, expected_size):
                raise ValueError(f"Incorrect ICNS PNG size for {ostype.decode('ascii')}: {w}x{h}")
        current = APP + "Frameworks/Electron Framework.framework/Versions/Current"
        if not stat.S_ISLNK(z.getinfo(current).external_attr >> 16) or z.read(current) != b"A":
            raise ValueError("Framework symlink not preserved")
        if RES + "default_app.asar" in names or RES + "app.asar" in names:
            raise ValueError("Competing application entry")
        return len(names)


def build(arch, runtimes, pi, dest, dmg=False, sign_identity=None, env=None, run_cmd=subprocess.check_call):
    electron = runtimes / f"electron-v{ELECTRON}-darwin-{arch}.zip"
    node_name = f"node-v{NODE}-darwin-{arch}"
    node = runtimes / (node_name + ".tar.gz")
    for source, sha in zip([electron, node], DIGESTS[arch]):
        if digest(source) != sha:
            raise ValueError("Runtime checksum mismatch: " + source.name)
    package = plan(arch, pi)
    version = package["app"]["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Invalid package version")
    dest.mkdir(exist_ok=True, parents=True)
    archive_path = dest / f"Huixin-{version}-mac-{arch}.zip"
    with ZipFile(archive_path, "x") as out:
        electron_files(out, electron, version)
        with tarfile.open(node, "r:gz") as tar:
            for name, target, mode in [("bin/node", "node", 0o100755), ("LICENSE", "LICENSE", 0o100644)]:
                member = tar.getmember(f"{node_name}/{name}")
                if not member.isfile():
                    raise ValueError("Invalid Node runtime")
                add(out, RES + "app/runtime/" + target, tar.extractfile(member).read(), mode)
        for item in package["files"]:
            if not item["target"].startswith("resources/app/"):
                raise ValueError("Invalid shared file path")
            target = item["target"].removeprefix("resources/")
            data = Path(item["source"]).read_bytes()
            add(out, RES + target, data)
            if target == "app/desktop/icon.png":
                add(out, RES + "Huixin.icns", icon(data))
        add(out, RES + "app/package.json", json.dumps(package["app"], ensure_ascii=False, indent=2).encode())
    count = verify(archive_path, arch)
    release_opts = resolve_release_options(env=env, dmg=dmg, sign_identity=sign_identity)
    finalized = finalize_macos_artifacts(archive_path, arch, version, dest, release_opts, run_cmd=run_cmd)
    print(f"{archive_path}  {count} entries\nSHA-256  {digest(archive_path)}")
    if finalized["dmg"] and finalized["dmg"].exists():
        print(f"{finalized['dmg']}\nSHA-256  {digest(finalized['dmg'])}")
    return finalized


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtimes", type=Path, required=True, help="Directory with official Electron ZIP and Node tar.gz")
    parser.add_argument("--pi", type=Path, default=ROOT / "runtime/pi")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--arch", choices=(*CPU, "both"), default="both")
    parser.add_argument("--dmg", action="store_true", help="Also package a compressed macOS .dmg via hdiutil")
    parser.add_argument("--sign-identity", default=None, help="Optional Developer ID Application signing identity")
    args = parser.parse_args()
    for target in (CPU if args.arch == "both" else [args.arch]):
        build(target, args.runtimes.resolve(), args.pi.resolve(), args.output.resolve(),
              dmg=args.dmg, sign_identity=args.sign_identity)
