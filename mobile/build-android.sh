#!/bin/sh
# Builds Mino Reader for Android (T143): an arm64-v8a APK in mobile/dist-apk/.
#
# With MINO_ANDROID_SIGNING_DIR set (a folder holding mino-reader.jks and mino-reader.jks.password), a release APK
# is built and signed with that fixed key, so every new version installs over the last. Without it a debug APK is
# built, signed with the Android debug key, and a warning says so. The key is never copied, printed or committed.
#
# The SDK comes from ANDROID_HOME (or ~/Android/SDK, or ~/Library/Android/sdk), the NDK from NDK_HOME (or the newest
# one in the SDK), Java 17 from JAVA_HOME (or /usr/libexec/java_home). Usage: mobile/build-android.sh
set -eu
cd "$(dirname "$0")"

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

if [ -z "${ANDROID_HOME:-}" ]; then
  for candidate in "$HOME/Android/SDK" "$HOME/Library/Android/sdk"; do
    if [ -d "$candidate" ]; then ANDROID_HOME=$candidate; break; fi
  done
fi
[ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME" ] || die 'Set ANDROID_HOME to the Android SDK.'
if [ -z "${NDK_HOME:-}" ]; then NDK_HOME=$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1); fi
[ -n "$NDK_HOME" ] && [ -d "$NDK_HOME" ] || die 'No NDK found; install one with the SDK manager or set NDK_HOME.'
if [ -z "${JAVA_HOME:-}" ]; then JAVA_HOME=$(/usr/libexec/java_home -v 17 2>/dev/null || true); fi
[ -n "$JAVA_HOME" ] || die 'Java 17 is needed; set JAVA_HOME.'
export ANDROID_HOME NDK_HOME JAVA_HOME

rustup target list --installed | grep -qx aarch64-linux-android || die 'Run: rustup target add aarch64-linux-android'
[ -x ../node_modules/.bin/tauri ] || die 'Run npm ci in the repository first.'

# Mino's own voice for reading aloud (T149): built and fetched once, then kept.
NDK_HOME=$NDK_HOME ANDROID_HOME=$ANDROID_HOME ./prepare-speech.sh

version=$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' src-tauri/tauri.conf.json)
mkdir -p dist-apk
if [ -n "${MINO_ANDROID_SIGNING_DIR:-}" ]; then
  [ -f "$MINO_ANDROID_SIGNING_DIR/mino-reader.jks" ] && [ -f "$MINO_ANDROID_SIGNING_DIR/mino-reader.jks.password" ] \
    || die 'MINO_ANDROID_SIGNING_DIR must hold mino-reader.jks and mino-reader.jks.password.'
  built=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
  output="dist-apk/Mino-Reader-$version-arm64.apk"
  # Gradle updates an existing APK in place and leaves the old entries as dead space (a second debug build was twice
  # the size); starting from no APK keeps it the size of what it holds.
  rm -f "$built"
  ../node_modules/.bin/tauri android build --apk --target aarch64 --ci
else
  printf 'warning: MINO_ANDROID_SIGNING_DIR is not set; building a debug APK signed with the Android debug key.\n' >&2
  built=src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
  output="dist-apk/Mino-Reader-$version-arm64-debug.apk"
  rm -f "$built"
  ../node_modules/.bin/tauri android build --apk --target aarch64 --debug --ci
fi
[ -f "$built" ] || die "The build did not produce $built"
cp "$built" "$output"
printf '%s\n' "$output"
