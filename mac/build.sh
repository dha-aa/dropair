#!/bin/bash

# Builds DropAir.app with the Command Line Tools (no Xcode needed), installs it and opens it.
# Usage: mac/build.sh [folder]       default: ~/Applications
#        NO_INSTALL=1 mac/build.sh <folder>   only build it there

set -euo pipefail

ID="io.github.dha-aa.dropair"
MIN_MACOS="13.0"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-$HOME/Applications}/DropAir.app"

command -v swiftc > /dev/null || { echo "Error: the Command Line Tools are missing. Run: xcode-select --install"; exit 1; }
NODE="$(command -v node)" || { echo "Error: Node.js is not installed."; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/DropAir.app"
SHARE="$APP/Contents/PlugIns/DropAirShare.appex"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/engine" "$SHARE/Contents/MacOS" "$SHARE/Contents/Resources"

echo "Building DropAir.app..."
SWIFT=(swiftc -parse-as-library -O -target "$(uname -m)-apple-macos$MIN_MACOS")
"${SWIFT[@]}" "$REPO"/mac/{App,Engine,Transfers,Cards}.swift -o "$APP/Contents/MacOS/DropAir" & app=$!
"${SWIFT[@]}" -application-extension -module-name DropAirShare -Xlinker -e -Xlinker _NSExtensionMain \
    "$REPO/mac/Share.swift" -o "$SHARE/Contents/MacOS/DropAirShare" & share=$!
{ swiftc "$REPO/mac/icon.swift" -o "$WORK/icon" && "$WORK/icon" "$WORK/DropAir.iconset" && iconutil -c icns "$WORK/DropAir.iconset" -o "$APP/Contents/Resources/DropAir.icns"; } & icon=$!
wait $app; wait $share; wait $icon

cp "$APP/Contents/Resources/DropAir.icns" "$SHARE/Contents/Resources/"
cp -R "$REPO/quickshare" "$REPO/utils" "$REPO/package.json" "$APP/Contents/Resources/engine/"

plist() { # <file> <id> <executable> <type> <more keys>
    cat > "$1" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>$2</string>
    <key>CFBundleExecutable</key><string>$3</string>
    <key>CFBundlePackageType</key><string>$4</string>
    <key>CFBundleName</key><string>DropAir</string>
    <key>CFBundleDisplayName</key><string>DropAir</string>
    <key>CFBundleIconFile</key><string>DropAir</string>
    <key>CFBundleShortVersionString</key><string>1.0</string>
    <key>CFBundleVersion</key><string>$(date +%Y%m%d.%H%M%S)</string>
    <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
    <key>LSMinimumSystemVersion</key><string>$MIN_MACOS</string>
$5
</dict></plist>
PLIST
    plutil -lint -s "$1"
}

FILES="DropAir saves what phones send, and sends the files you choose."
plist "$APP/Contents/Info.plist" "$ID" DropAir APPL "
    <key>LSUIElement</key><true/>
    <key>NodePath</key><string>$NODE</string>
    <key>NSLocalNetworkUsageDescription</key><string>DropAir exchanges files with phones on the same Wi-Fi.</string>
    <key>NSBonjourServices</key><array><string>_FC9F5ED42C8A._tcp</string></array>
    <key>NSDownloadsFolderUsageDescription</key><string>$FILES</string>
    <key>NSDesktopFolderUsageDescription</key><string>$FILES</string>
    <key>NSDocumentsFolderUsageDescription</key><string>$FILES</string>
    <key>NSRemovableVolumesUsageDescription</key><string>$FILES</string>
    <key>NSNetworkVolumesUsageDescription</key><string>$FILES</string>
    <key>CFBundleDocumentTypes</key><array><dict>
        <key>CFBundleTypeName</key><string>File</string>
        <key>CFBundleTypeRole</key><string>Viewer</string>
        <key>LSHandlerRank</key><string>None</string>
        <key>LSItemContentTypes</key><array><string>public.data</string></array>
    </dict></array>"
plist "$SHARE/Contents/Info.plist" "$ID.share" DropAirShare 'XPC!' "
    <key>NSExtension</key><dict>
        <key>NSExtensionPointIdentifier</key><string>com.apple.share-services</string>
        <key>NSExtensionPrincipalClass</key><string>ShareController</string>
        <key>NSExtensionAttributes</key><dict><key>NSExtensionActivationRule</key><dict>
            <key>NSExtensionActivationSupportsFileWithMaxCount</key><integer>1000</integer>
            <key>NSExtensionActivationSupportsImageWithMaxCount</key><integer>1000</integer>
            <key>NSExtensionActivationSupportsMovieWithMaxCount</key><integer>1000</integer>
        </dict></dict>
    </dict>"

# macOS only loads extensions that are sandboxed.
cat > "$WORK/share.entitlements" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>com.apple.security.app-sandbox</key><true/>
    <key>com.apple.security.files.user-selected.read-only</key><true/>
</dict></plist>
PLIST
codesign --force --sign - --entitlements "$WORK/share.entitlements" "$SHARE" 2> /dev/null
codesign --force --sign - "$APP" 2> /dev/null
codesign --verify --deep --strict "$APP"

[ -z "${NO_INSTALL:-}" ] && pkill -x DropAir && sleep 1
mkdir -p "$(dirname "$TARGET")"
rm -rf "$TARGET"
ditto "$APP" "$TARGET"
echo "Built $TARGET"
[ -n "${NO_INSTALL:-}" ] && exit 0

/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET"
pluginkit -a "$TARGET/Contents/PlugIns/DropAirShare.appex"
pluginkit -e use -i "$ID.share" # as if switched on under Edit Extensions
open "$TARGET"
echo "DropAir is in the menu bar now, and in the share menu: right-click a file > Share > DropAir."
