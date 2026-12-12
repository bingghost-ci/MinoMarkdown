#!/bin/sh
# Prepares Mino Reader's own voice for reading aloud (T149): the sherpa-onnx library built from source, and the
# Matcha zh-en model (Apache-2.0, by dengcunqin, as sherpa-onnx republishes it) with its 16 kHz Vocos vocoder.
# sherpa-onnx stays at v1.13.8: it says the English words of a Chinese text with espeak-ng, as the model was trained;
# later versions read them from a lexicon whose phonemes the model does not know, and the English came out garbled.
# Everything is pinned and checked: the sherpa-onnx commit, Microsoft's onnxruntime-android AAR from Maven Central
# (its SHA-1 as Maven publishes it), and the SHA-256 of each model archive. Nothing prebuilt by a third party is used.
#
# Output (ignored by Git, made once and kept): the JNI library in native/android/src/main/jniLibs/arm64-v8a/ and
# the model in native/android/src/main/assets/speech/. build-android.sh runs this script; a second run does nothing
# unless --force is given. Needs NDK_HOME (or the newest NDK in the SDK) and CMake with Ninja from the SDK.
set -eu
cd "$(dirname "$0")"

SHERPA_COMMIT=11afbd009a7f8c08f4bcf2fc1b265d0df4670fbf # v1.13.8
ORT_VERSION=1.28.0
ORT_SHA1=bfda8430dfebfdf01001d123abea7dc3d622343a
MODELS=https://github.com/k2-fsa/sherpa-onnx/releases/download
MATCHA_SHA256=271b804af570400d3bcdcb53bf6e53cc9f75180ee763b9f13eb5eaf2b0d086ef
VOCOS_SHA256=b599142a1fb8ff03de3e84ac35ff537c619e56f4267a6fe894851a42844acf9e

work=native/.speech-build
jni=native/android/src/main/jniLibs/arm64-v8a
assets=native/android/src/main/assets/speech/matcha-zh-en

die() { printf 'error: %s\n' "$1" >&2; exit 1; }
if [ "${1:-}" != --force ] && [ -f "$jni/libsherpa-onnx-jni.so" ] && [ -f "$assets/model.onnx" ] && [ -f "$assets/vocoder.onnx" ] && [ -d "$assets/espeak-ng-data" ] && [ "$(cat "$work/jni-commit" 2>/dev/null)" = "$SHERPA_COMMIT" ]; then exit 0; fi

if [ -z "${ANDROID_HOME:-}" ]; then
  for candidate in "$HOME/Android/SDK" "$HOME/Library/Android/sdk"; do
    if [ -d "$candidate" ]; then ANDROID_HOME=$candidate; break; fi
  done
fi
[ -n "${ANDROID_HOME:-}" ] || die 'Set ANDROID_HOME to the Android SDK.'
if [ -z "${NDK_HOME:-}" ]; then NDK_HOME=$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1); fi
[ -n "$NDK_HOME" ] && [ -d "$NDK_HOME" ] || die 'No NDK found; set NDK_HOME.'
cmake_dir=$(ls -d "$ANDROID_HOME"/cmake/* 2>/dev/null | sort -V | tail -1)
ninja_dir=$(dirname "$(ls "$ANDROID_HOME"/cmake/*/bin/ninja 2>/dev/null | tail -1)")
[ -x "$cmake_dir/bin/cmake" ] && [ -x "$ninja_dir/ninja" ] || die 'Install CMake from the SDK manager.'
PATH="$cmake_dir/bin:$ninja_dir:$PATH"

sha256() { shasum -a 256 "$1" | cut -c1-64; }
fetch() { # url, file, sha256
  if [ ! -f "$2" ] || [ "$(sha256 "$2")" != "$3" ]; then curl -sfL -o "$2.part" "$1" && mv "$2.part" "$2"; fi
  [ "$(sha256 "$2")" = "$3" ] || die "$2 does not match its pinned SHA-256"
}

mkdir -p "$work" "$jni" "$assets"

# sherpa-onnx at the pinned commit.
if [ ! -d "$work/sherpa-onnx/.git" ]; then
  git init -q "$work/sherpa-onnx"
  git -C "$work/sherpa-onnx" remote add origin https://github.com/k2-fsa/sherpa-onnx.git
fi
if [ "$(git -C "$work/sherpa-onnx" rev-parse -q --verify HEAD || true)" != "$SHERPA_COMMIT" ]; then
  git -C "$work/sherpa-onnx" fetch -q --depth 1 origin "$SHERPA_COMMIT"
  git -C "$work/sherpa-onnx" checkout -q FETCH_HEAD
fi

# Microsoft's onnxruntime for Android: the headers to build against; the app takes the library from the same AAR
# through Gradle (native/android/build.gradle.kts).
aar="$work/onnxruntime-android-$ORT_VERSION.aar"
if [ ! -f "$aar" ] || [ "$(shasum "$aar" | cut -c1-40)" != "$ORT_SHA1" ]; then
  curl -sfL -o "$aar" "https://repo1.maven.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/$ORT_VERSION/onnxruntime-android-$ORT_VERSION.aar"
fi
[ "$(shasum "$aar" | cut -c1-40)" = "$ORT_SHA1" ] || die 'The onnxruntime AAR does not match the SHA-1 Maven Central publishes.'
rm -rf "$work/ort" && mkdir -p "$work/ort" && unzip -q "$aar" 'headers/*' 'jni/arm64-v8a/*' -d "$work/ort"

# The JNI library: text-to-speech only, linked against onnxruntime as a shared library.
build="$work/build-$SHERPA_COMMIT"
mkdir -p "$build"
SHERPA_ONNXRUNTIME_LIB_DIR=$(pwd)/$work/ort/jni/arm64-v8a SHERPA_ONNXRUNTIME_INCLUDE_DIR=$(pwd)/$work/ort/headers \
cmake -S "$work/sherpa-onnx" -B "$build" -G Ninja -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
  -DCMAKE_TOOLCHAIN_FILE="$NDK_HOME/build/cmake/android.toolchain.cmake" -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-26 \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DSHERPA_ONNX_ENABLE_JNI=ON -DSHERPA_ONNX_ENABLE_TTS=ON \
  -DSHERPA_ONNX_ENABLE_BINARY=OFF -DSHERPA_ONNX_ENABLE_PYTHON=OFF -DSHERPA_ONNX_ENABLE_TESTS=OFF -DSHERPA_ONNX_ENABLE_CHECK=OFF \
  -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF -DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF -DSHERPA_ONNX_ENABLE_C_API=OFF \
  -DSHERPA_ONNX_ENABLE_SPEAKER_DIARIZATION=OFF -DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF >"$build/cmake.log" 2>&1 \
  || die "CMake failed; see $build/cmake.log"
ninja -C "$build" sherpa-onnx-jni >"$build/ninja.log" 2>&1 || die "The build failed; see $build/ninja.log"
"$NDK_HOME"/toolchains/llvm/prebuilt/*/bin/llvm-strip -o "$jni/libsherpa-onnx-jni.so" "$build/lib/libsherpa-onnx-jni.so"
printf %s "$SHERPA_COMMIT" > "$work/jni-commit"

# The voice: the acoustic model, the vocoder, the lexicon, tokens and number and date rules it reads Chinese with,
# and espeak-ng's data for the English words.
fetch "$MODELS/tts-models/matcha-icefall-zh-en.tar.bz2" "$work/matcha-icefall-zh-en.tar.bz2" "$MATCHA_SHA256"
fetch "$MODELS/vocoder-models/vocos-16khz-univ.onnx" "$work/vocos-16khz-univ.onnx" "$VOCOS_SHA256"
rm -rf "$work/matcha" && mkdir -p "$work/matcha" && tar xjf "$work/matcha-icefall-zh-en.tar.bz2" -C "$work/matcha" --strip-components 1
rm -rf "${assets:?}"/*
cp "$work/matcha/model-steps-3.onnx" "$assets/model.onnx"
cp "$work/vocos-16khz-univ.onnx" "$assets/vocoder.onnx"
cp -R "$work/matcha/espeak-ng-data" "$assets/"
for file in lexicon.txt tokens.txt phone-zh.fst date-zh.fst number-zh.fst; do cp "$work/matcha/$file" "$assets/$file"; done
printf 'speech ready: %s, %s\n' "$jni/libsherpa-onnx-jni.so" "$assets"
