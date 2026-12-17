#!/bin/sh
set -eu
cd "$(dirname "$0")"
APP="dist/HerdrFloat.app"
BIN="$APP/Contents/MacOS/HerdrFloat"
RES="$APP/Contents/Resources"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES"
swiftc -O -swift-version 5 -framework AppKit -framework WebKit Sources/Logic.swift Sources/main.swift -o "$BIN"
cp Info.plist "$APP/Contents/Info.plist"
cp Resources/ui.html Resources/style.css Resources/app.js Resources/parse_session.js Resources/popup.html "$RES/"
cp -R Resources/pet "$RES/pet"
codesign --force --sign - "$APP" >/dev/null 2>&1 || true
echo "built: $(pwd)/$APP"
