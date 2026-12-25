#!/bin/bash
# Baut die Menüleisten-App nach ~/Applications und startet sie. Braucht Xcode, sonst nichts.
set -euo pipefail
cd "$(dirname "$0")"

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
app="${1:-$HOME/Applications/devhub.app}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/devhub.app/Contents/MacOS"
cp Info.plist "$work/devhub.app/Contents/"
xcrun --sdk macosx swiftc -O -parse-as-library -swift-version 6 \
  -target "$(uname -m)-apple-macos14.0" \
  -o "$work/devhub.app/Contents/MacOS/devhub-menu" ./*.swift
codesign --force --sign - "$work/devhub.app"

# Erst ersetzen, wenn der Bau steht: Ein Tippfehler soll nicht die laufende App kosten.
pkill -x devhub-menu || true
# `open` träfe sonst die alte App im Sterben, und danach liefe keine.
for _ in $(seq 50); do pgrep -x devhub-menu >/dev/null || break; sleep 0.1; done
mkdir -p "$(dirname "$app")"
rm -rf "$app"
mv "$work/devhub.app" "$app"
open "$app"
echo "devhub liegt in $app und läuft in der Menüleiste."
