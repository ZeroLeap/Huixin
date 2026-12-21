"""Build a clean Huixin source ZIP from this checkout, without Git history."""
import argparse
import hashlib
import io
import json
import re
import stat
import subprocess
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
TOP = {
    ".editorconfig", ".gitattributes", ".gitignore", "README.md", "PROJECT.md",
    "LICENSE", "COMMERCIAL_LICENSE.md", "PRIVACY.md", "THIRD_PARTY_NOTICES.md", "package.json", "打开彗心.cmd",
}
REQUIRED = TOP | {
    "app/server.js", "app/lib/relay.js", "app/lib/extensions-host.js",
    "app/tests/extensions-host.test.js", "app/lib/project-relocation.js",
    "v05/index.html", "v05/js/extensions-ui.js", "v05/js/app.js",
    "tools/start-huixin-app.ps1", "tools/start-mh-app.ps1", "tools/mh-local-app.cjs",
    "tools/huixin-local-app.cjs", "tools/export-source.py", "tools/check-syntax.cjs",
    "tools/build-mh-windows.cjs", "probes/lib/constants.js", "desktop/main.cjs",
    "tools/build-macos.py", "tools/build-installer.cjs", "tools/huixin-installer.nsi",
    "tools/smoke-desktop.cjs", "tools/patch-exe-icon.ps1", "app/run-schedule.js",
    "desktop/icon.png", "desktop/icon.ico", "desktop/packaged-host.cjs", "desktop/packaged-entry.cjs",
    "v05/js/group-address.js", ".github/workflows/desktop-macos.yml",
    "remote/server.cjs", "remote/bridge.cjs", "mobile/android/AndroidManifest.xml",
    "mobile/flutter/mh_remote/pubspec.yaml", ".github/workflows/tests.yml",
    "v05/fonts/Geist-OFL.txt", "v05/fonts/GeistMono-OFL.txt", "v05/fonts/NotoSansSC-OFL.txt",
}
# Only these source directories can contribute text, scripts and resources.
# In particular, never walk the workspace root or copy a whole plugin tree.
RULES = [
    r"\.github/workflows/(?:tests|desktop-macos|pi-runtime-regression)\.yml",
    r"docs/Huixin-[^/]+\.md",
    r"docs/images/[\w.-]+\.png",
    r"app/(?:server|run-schedule)\.js",
    r"app/(?:lib|tests(?:/helpers|/fixtures)?)/[\w.-]+\.c?js",
    r"app/lib/(?:folder-picker\.ps1|panel-pty\.cs|pi-(?:context-catalog|model-reasoning-profiles)\.json)",
    r"desktop/(?:[\w.-]+\.cjs|icon\.(?:ico|png)|package\.json)",
    r"probes/(?:(?:adapters|tests|lib)/)?[\w.-]+\.js",
    r"remote/(?:(?:lib/|tests/)?[\w.-]+\.cjs|README\.md|CONTRACT\.md|web/(?:index\.html|style\.css|app\.js))",
    r"runtime/pi/README\.md",
    r"(?:tools|runtime/pi)/package(?:-lock)?\.json",
    r"tools/(?:[\w.-]+\.(?:cjs|ps1)|fixtures/mcp-live-fixture\.cjs|(?:test-)?export-source\.py)",
    r"tools/(?:huixin-installer\.nsi|(?:test-)?build-macos\.py)",
    r"v05/(?:index\.html|(?:DEV|UX)\.md|css/[\w.-]+\.css|js/[\w.-]+\.js)",
    r"v05/(?:fonts/[\w.-]+(?:\.woff2|-OFL\.txt)|assets/swarm-mark(?:\.png|-(?:idle|live)\.webp))",
    r"mobile/android/(?:README\.md|AndroidManifest\.xml|res/[\w/-]+\.xml|(?:src|tests)/[\w/-]+\.java)",
    r"mobile/flutter/(?:build-apk|verify)\.ps1",
    r"mobile/flutter/mh_remote/(?:\.metadata|README\.md|pubspec\.lock|(?:analysis_options|dart_test|pubspec)\.yaml)",
    r"mobile/flutter/mh_remote/(?:(?:android|ios)/)?\.gitignore",
    r"mobile/flutter/mh_remote/(?:lib|tool|test)/[\w./-]+\.(?:dart|cjs)",
    r"mobile/flutter/mh_remote/android/(?:(?:app/)?(?:build|settings)\.gradle\.kts|gradle\.properties|"
    r"gradle/wrapper/gradle-wrapper\.properties|app/src/[\w/.-]+\.(?:xml|kt|png))",
    r"mobile/flutter/mh_remote/ios/(?:Flutter|Runner(?:Tests|\.xcodeproj|\.xcworkspace)?)/"
    r"[\w/@.-]+\.(?:swift|plist|xcconfig|pbxproj|xcsettings|xcscheme|xcworkspacedata|h|storyboard|png|json)",
]
ALLOWED = re.compile("|".join(RULES))
BLOCKED = {
    "data", "extensions", "plugins", "deliverables", ".mh-local-app", ".artifacts",
    "node_modules", "deploy", "internal", "build", "dist", "vendor", ".git", "ephemeral",
}
SENSITIVE = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[A-Za-z0-9+/]{32,}|"
    rb"(?:github_pat_|gh[pousr]_|sk-(?:proj-|ant-)?|xox[baprs]-|hf_|AIzaSy|glpat-)[a-zA-Z0-9_-]{27,}|"
    rb"\bGOCSPX-[A-Za-z0-9_-]{12,}|"
    rb"(?<![A-Za-z0-9._/-])1//[A-Za-z0-9._-]{16,}|"
    rb"\bAKIA[A-Z0-9]{16}\b|"
    rb"\beyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{20,}"
)
USERINFO = re.compile(rb"https?://[^\s/@:]{1,128}:[^\s/@]{1,256}@([\w.-]+)", re.I)
TEST_HOST = re.compile(rb"127\.0\.0\.1|(?:[\w.-]+\.)?example\.com|[\w.-]+\.(?:invalid|test|example)", re.I)


def eligible(name):
    parts = name.split("/")
    if any(p.casefold() in BLOCKED or p in ("", ".", "..") for p in parts):
        return False
    if "\\" in name or ":" in name or name.endswith(("/Generated.xcconfig", "/GeneratedPluginRegistrant.h")):
        return False
    return name in TOP or bool(ALLOWED.fullmatch(name))


def read_source(root, name):
    path = root
    for part in name.split("/"):
        path /= part
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"Link in source path: {name}")
    if not stat.S_ISREG(info.st_mode) or info.st_size > 10 * 1024 * 1024:
        raise ValueError(f"Not a regular small source file: {name}")
    data = path.read_bytes()
    if path.suffix not in {".ico", ".png", ".woff2", ".webp"}:
        # Some tests deliberately reject URLs containing dummy credentials.
        test = ".test." in name or name.endswith("_test.dart")
        unsafe_url = any(not test or not TEST_HOST.fullmatch(m[1]) for m in USERINFO.finditer(data))
        if b"\0" in data or SENSITIVE.search(data) or unsafe_url:
            raise ValueError(f"Review file before publication: {name}")
        data = data.replace(b"\r\n", b"\n")
        if path.suffix in {".cmd", ".ps1"}:
            data = data.replace(b"\n", b"\r\n")
    return data


def collect(root):
    if not (root / ".git").exists():
        raise ValueError("Run this tool from a Git checkout")
    # Include current edits, even those not yet committed. Never use HEAD blobs.
    def names(*args):
        data = subprocess.check_output(["git", "ls-files", "-z", *args, "--", *sorted(TOP),
                                        ".github", "app", "desktop", "docs", "mobile", "probes",
                                        "remote", "runtime", "tools", "v05"], cwd=root)
        return set(data.decode("utf-8").split("\0")) - {""}

    candidates = names("--cached", "--others", "--exclude-standard")
    candidates -= names("--cached", "--ignored", "--exclude-standard")
    candidates -= names("--deleted")
    files = {n: read_source(root, n) for n in sorted(candidates) if eligible(n)}
    if len(files) != len({n.casefold() for n in files}):
        raise ValueError("Ambiguous filename on case-insensitive systems")
    missing = REQUIRED - files.keys()
    if missing:
        raise ValueError(f"Missing source files: {sorted(missing)}")
    for directory in ("runtime/pi", "tools"):
        manifest = json.loads(files[f"{directory}/package.json"])
        lock = json.loads(files[f"{directory}/package-lock.json"])["packages"][""]
        for key in ("name", "version", "license", "dependencies", "devDependencies"):
            if manifest.get(key) != lock.get(key):
                raise ValueError(f"{directory}: lock mismatch in {key}")
    pkg = json.loads(files["package.json"])
    mark = pkg["sourceMark"].encode("ascii")
    for path in ("LICENSE", "app/lib/relay.js", "v05/index.html", "tools/build-mh-windows.cjs"):
        if not mark or mark not in files[path]:
            raise ValueError(f"Missing Huixin attribution: {path}")
    for path in re.findall(rb'(?:href|src)="([^"?#]+)', files["v05/index.html"]):
        if not path.startswith((b"http:", b"https:", b"data:")) and "v05/" + path.decode().removeprefix("./").lstrip("/") not in files:
            raise ValueError("Missing front-end asset: " + path.decode())
    return files


def pack(files):
    buf = io.BytesIO()
    with ZipFile(buf, "w") as archive:
        for name, data in sorted(files.items()):
            entry = ZipInfo("Huixin/" + name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    return buf.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="validate without writing")
    parser.add_argument("--list", action="store_true", help="print public paths without writing")
    args = parser.parse_args()
    files = collect(ROOT)
    if args.list:
        print(*files, sep="\n")
        return
    print(f"{len(files)} source files checked")
    if args.check:
        return
    version = json.loads(files["package.json"])["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", version):
        raise ValueError("Unexpected package version")
    data = pack(files)
    digest = hashlib.sha256(data).hexdigest()
    dest = ROOT / "dist"
    dest.mkdir(exist_ok=True)
    if dest.resolve() != dest:
        raise ValueError("Linked output directory")
    out = dest / f"Huixin-{version}-source-{digest[:12]}.zip"
    try:
        with out.open("xb") as stream:
            stream.write(data)
    except FileExistsError:
        if out.is_symlink() or out.read_bytes() != data:
            raise
    print(f"{out}\nSHA-256  {digest}")


if __name__ == "__main__":
    main()
