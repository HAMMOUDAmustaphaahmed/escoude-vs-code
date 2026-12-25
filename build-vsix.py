#!/usr/bin/env python3
# Build an installable .vsix without vsce (plain Python 3, no dependencies).
# Run `npm install --omit=dev` first: the Chat tab's API backend needs node_modules in the package.
# Usage: python build-vsix.py [output_dir]   (default: current folder)
import sys, os, json, zipfile

SRC = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = sys.argv[1] if len(sys.argv) > 1 else SRC
pkg = json.load(open(os.path.join(SRC, "package.json"), encoding="utf-8"))
name, ver, pub = pkg["name"], pkg["version"], pkg["publisher"]
desc, disp = pkg.get("description", ""), pkg.get("displayName", pkg["name"])
out = os.path.join(OUT_DIR, f"{name}-{ver}.vsix")

FILES = ["package.json", "extension.js", "lib.js", "chat.js", "README.md", "CHANGELOG.md", "LICENSE",
         "media/panel.css", "media/panel.js", "media/icone.svg"]
FILES = [f for f in FILES if os.path.exists(os.path.join(SRC, f))]

# Runtime dependencies: only what `require` loads (same filter as .vscodeignore).
SKIP_EXT = (".map", ".ts", ".mts", ".cts", ".mjs", ".md")
for base, dirs, names in os.walk(os.path.join(SRC, "node_modules")):
    dirs[:] = [d for d in dirs if d not in ("src", ".bin")]
    for n in names:
        if not n.endswith(SKIP_EXT):
            FILES.append(os.path.relpath(os.path.join(base, n), SRC).replace(os.sep, "/"))
if not any(f.startswith("node_modules/") for f in FILES):
    print("warning: node_modules is missing, the Chat tab's API backend will not work. Run: npm install --omit=dev")

content_types = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
    '<Default Extension="json" ContentType="application/json"/>\n'
    '<Default Extension="js" ContentType="application/javascript"/>\n'
    '<Default Extension="css" ContentType="text/css"/>\n'
    '<Default Extension="svg" ContentType="image/svg+xml"/>\n'
    '<Default Extension="md" ContentType="text/markdown"/>\n'
    '<Default Extension="vsixmanifest" ContentType="text/xml"/>\n'
    '<Default Extension="cjs" ContentType="application/javascript"/>\n'
    '<Default Extension="txt" ContentType="text/plain"/>\n'
    '</Types>')

def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")

manifest = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" '
    'xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">\n'
    '<Metadata>\n'
    f'<Identity Language="en-US" Id="{esc(name)}" Version="{esc(ver)}" Publisher="{esc(pub)}"/>\n'
    f'<DisplayName>{esc(disp)}</DisplayName>\n'
    f'<Description xml:space="preserve">{esc(desc)}</Description>\n'
    '<Categories>Other</Categories>\n'
    '<GalleryFlags>Public</GalleryFlags>\n'
    '<Properties>\n'
    f'<Property Id="Microsoft.VisualStudio.Code.Engine" Value="{esc(pkg["engines"]["vscode"])}"/>\n'
    '<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>\n'
    '<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>\n'
    '</Properties>\n'
    '</Metadata>\n'
    '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>\n'
    '<Dependencies/>\n'
    '<Assets>\n'
    '<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>\n'
    + ('<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>\n'
       if "README.md" in FILES else "")
    + ('<Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>\n'
       if "LICENSE" in FILES else "")
    + '</Assets>\n'
    '</PackageManifest>')

if os.path.exists(out):
    os.remove(out)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", content_types)
    z.writestr("extension.vsixmanifest", manifest)
    for f in FILES:
        z.write(os.path.join(SRC, f), "extension/" + f)
print(f"vsix: {out} ({os.path.getsize(out)} bytes, {len(FILES) + 2} entries)")
with zipfile.ZipFile(out) as z:
    assert z.testzip() is None, "corrupt zip"
print("zip ok")
