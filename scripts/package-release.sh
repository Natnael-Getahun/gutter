#!/usr/bin/env bash
# Package the Gutter release bundles from a built, clean tree.
# Usage: scripts/package-release.sh [output-dir]
# Requires: dist/ built by `npm run build`, android/Gutter.apk built by android/build-apk.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/release-dist}"
case "$OUT" in /*) ;; *) OUT="$(pwd)/$OUT" ;; esac
VERSION="$(node -p "require('$ROOT/package.json').version")"
cd "$ROOT"

if [ ! -d dist ] || [ ! -f dist/index.html ]; then
  echo "dist/ is missing; run 'npm run build' first." >&2
  exit 1
fi
if [ ! -f android/Gutter.apk ]; then
  echo "android/Gutter.apk is missing; run android/build-apk.sh first." >&2
  exit 1
fi

rm -rf "$OUT"
mkdir -p "$OUT"

stage="$(mktemp -d "${TMPDIR:-/tmp}/gutter-release.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

# ---- Linux archive
LINUX="$stage/gutter-${VERSION}-linux"
mkdir -p "$LINUX/app/shell" "$LINUX/packaging/linux" "$LINUX/docs" "$LINUX/public"
cp -a dist "$LINUX/dist"
cp app/shell/serve.mjs app/shell/cli-bridge.mjs "$LINUX/app/shell/"
cp packaging/linux/gutter "$LINUX/gutter"
chmod 755 "$LINUX/gutter"
cp -a packaging/linux/dev.gutter.reader.desktop packaging/linux/gutter.service.example "$LINUX/packaging/linux/"
# Also keep the launcher where the repo keeps it, so docs and GUTTER_DATA_DIR work.
cp packaging/linux/gutter "$LINUX/packaging/linux/gutter"
chmod 755 "$LINUX/packaging/linux/gutter"
cp -a README.md LICENSE NOTICE.md "$LINUX/"
cp -a docs/. "$LINUX/docs/"
cp -a public/icons "$LINUX/public/icons"
tar -C "$stage" -czf "$OUT/gutter-${VERSION}-linux.tar.gz" "gutter-${VERSION}-linux"

# ---- Windows zip
WIN="$stage/gutter-${VERSION}-windows"
mkdir -p "$WIN/app/shell" "$WIN/packaging/windows" "$WIN/docs" "$WIN/public"
cp -a dist "$WIN/dist"
cp app/shell/serve.mjs app/shell/cli-bridge.mjs "$WIN/app/shell/"
cp packaging/windows/gutter.ps1 packaging/windows/gutter.cmd "$WIN/"
cp packaging/windows/gutter.ps1 packaging/windows/gutter.cmd "$WIN/packaging/windows/"
cp -a README.md LICENSE NOTICE.md "$WIN/"
cp -a docs/. "$WIN/docs/"
cp -a public/icons "$WIN/public/icons"
( cd "$stage" && zip -qr "$OUT/gutter-${VERSION}-windows.zip" "gutter-${VERSION}-windows" )

# ---- Static PWA zip (dist contents at archive root)
cp android/Gutter.apk "$OUT/gutter-${VERSION}-android.apk"
( cd dist && zip -qr "$OUT/gutter-${VERSION}-static.zip" . )

# ---- Native Linux packages: Debian/Ubuntu, Fedora/RHEL/openSUSE, Arch/Omarchy
node "$ROOT/scripts/build-linux-packages.mjs" "$OUT"

# ---- Release notes and checksums
cp docs/release-notes-v0.1.0.md "$OUT/RELEASE-NOTES.md"
( cd "$OUT" && ls -1 | grep -v '^SHA256SUMS$' | sort | xargs sha256sum > SHA256SUMS )

echo "Packaged $OUT:"
ls -la "$OUT"
