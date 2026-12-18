#!/bin/bash
# Build the Gutter Android WebView APK from the app's built dist/.
#
# Toolchain: JDK 17, Android build-tools (aapt2, d8, zipalign, apksigner) and
# Android platform android.jar.  The script looks for them in standard Android
# SDK homes (ANDROID_HOME / ANDROID_SDK_ROOT) or under GUTTER_ANDROID_TOOLS.
# The release keystore lives outside the repository; pass its path and password
# through GUTTER_ANDROID_KEYSTORE and GUTTER_ANDROID_KEYPASS (or let the script
# create a new keystore when it is missing and GUTTER_ANDROID_KEYPASS is set).
# See docs/install.md for creating and keeping a signing key outside git.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID="$ROOT/android"
TOOLS="${GUTTER_ANDROID_TOOLS:-$HOME/.local/share/gutter/android-build}"
BUILD="$(mktemp -d "${TMPDIR:-/tmp}/gutter-android-build.XXXXXX")"
trap 'rm -rf "$BUILD"' EXIT
KEYSTORE="${GUTTER_ANDROID_KEYSTORE:-$TOOLS/gutter-release.p12}"
KEYPASS="${GUTTER_ANDROID_KEYPASS:-}"
ALIAS="${GUTTER_ANDROID_ALIAS:-gutter}"

SDK_ROOTS=()
[ -n "${ANDROID_HOME:-}" ] && SDK_ROOTS+=("$ANDROID_HOME")
[ -n "${ANDROID_SDK_ROOT:-}" ] && SDK_ROOTS+=("$ANDROID_SDK_ROOT")
SDK_ROOTS+=("$TOOLS")

find_first() {
  local kind="$1" name="$2"
  for base in "${SDK_ROOTS[@]}"; do
    [ -d "$base" ] || continue
    local found
    found="$(find "$base" -maxdepth 6 -type "$kind" -name "$name" 2>/dev/null | head -1 || true)"
    if [ -n "$found" ]; then printf '%s\n' "$found"; return 0; fi
  done
  return 1
}

JDK_DIR="${GUTTER_ANDROID_JDK:-$(find_first d 'jdk-17*' || true)}"
AAPT2="$(find_first f aapt2 || true)"
BUILD_TOOLS="${AAPT2:+$(dirname "$AAPT2")}"
PLATFORM_ANDROID_JAR="$(find_first f android.jar || true)"
if [ -z "$JDK_DIR" ] || [ -z "$BUILD_TOOLS" ] || [ -z "$PLATFORM_ANDROID_JAR" ]; then
  echo "Missing Android toolchain. Set ANDROID_HOME/ANDROID_SDK_ROOT (build-tools + platform 35) and GUTTER_ANDROID_TOOLS or GUTTER_ANDROID_JDK (JDK 17)." >&2
  exit 1
fi

export JAVA_HOME="$JDK_DIR"
export PATH="$JDK_DIR/bin:$PATH"
JAVAC="$JDK_DIR/bin/javac"
KEYTOOL="$JDK_DIR/bin/keytool"

rm -rf "$BUILD"
mkdir -p "$BUILD/assets/dist" "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/res-compiled"
cp -a "$ROOT/dist/." "$BUILD/assets/dist/"
cp -a "$ANDROID/res/." "$BUILD/res/"
cp -a "$ANDROID/java" "$BUILD/java-src"

"$BUILD_TOOLS/aapt2" compile --dir "$BUILD/res" -o "$BUILD/res-compiled/res.zip"
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD/base.apk" \
  -I "$PLATFORM_ANDROID_JAR" \
  --manifest "$ANDROID/AndroidManifest.xml" \
  --java "$BUILD/gen" \
  -A "$BUILD/assets" \
  --auto-add-overlay \
  "$BUILD/res-compiled/res.zip"

"$JAVAC" --release 8 -Xlint:-options -classpath "$PLATFORM_ANDROID_JAR" -d "$BUILD/classes" \
  "$BUILD/gen/dev/gutter/reader/R.java" \
  "$BUILD/java-src/dev/gutter/reader/MainActivity.java"

"$BUILD_TOOLS/d8" --lib "$PLATFORM_ANDROID_JAR" --output "$BUILD/dex" \
  $(find "$BUILD/classes" -name '*.class' | sort)

cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
( cd "$BUILD/dex" && zip -q -u "$BUILD/unsigned.apk" classes.dex )
"$BUILD_TOOLS/zipalign" -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

if [ -z "$KEYPASS" ]; then
  echo "GUTTER_ANDROID_KEYPASS is required (use your own keystore password; never commit it)." >&2
  exit 1
fi

if [ ! -f "$KEYSTORE" ]; then
  "$KEYTOOL" -genkeypair -v -keystore "$KEYSTORE" -storetype PKCS12 \
    -storepass "$KEYPASS" -keypass "$KEYPASS" -alias "$ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Gutter, OU=Reader, O=Gutter, L=Local, S=Local, C=US" >/dev/null
fi

"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" --ks-pass "pass:$KEYPASS" --key-pass "pass:$KEYPASS" --ks-key-alias "$ALIAS" \
  --out "$BUILD/Gutter.apk" "$BUILD/aligned.apk"
"$BUILD_TOOLS/apksigner" verify --verbose "$BUILD/Gutter.apk"
"$BUILD_TOOLS/aapt2" dump badging "$BUILD/Gutter.apk" | sed -n '1,8p'
cp "$BUILD/Gutter.apk" "$ROOT/android/Gutter.apk"
echo "Built $ROOT/android/Gutter.apk"
