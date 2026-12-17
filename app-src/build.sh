#!/bin/sh
set -eu
cd "$(dirname "$0")"
APP="dist/HerdrFloat.app"
BIN="$APP/Contents/MacOS/HerdrFloat"
DIALOG="$APP/Contents/MacOS/HerdrFloatDialog"
RES="$APP/Contents/Resources"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES"
swiftc -O -swift-version 5 -parse-as-library -framework AppKit Sources/Logic.swift Sources/Shared.swift Sources/PetMain.swift -o "$BIN"
swiftc -O -swift-version 5 -parse-as-library -framework AppKit -framework WebKit Sources/Logic.swift Sources/Shared.swift Sources/DialogMain.swift -o "$DIALOG"
cp Info.plist "$APP/Contents/Info.plist"
cp Resources/ui.html Resources/style.css Resources/app.js Resources/parse_session.js "$RES/"
cp -R Resources/pet "$RES/pet"
codesign --force --sign - "$APP" >/dev/null 2>&1 || true
echo "built: $(pwd)/$APP"
