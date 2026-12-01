#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
build_tools="${QR_BUILD_TOOLS:-$sdk/build-tools/35.0.1}"
android_jar="${QR_ANDROID_JAR:-$sdk/platforms/android-35/android.jar}"
jdk="${JAVA_HOME:?Set JAVA_HOME to JDK 17 or 21}"
export PATH="$jdk/bin:$PATH"
work="../.android-build"
signing_key="${QR_SIGNING_KEY:-$work/demo-debug.jks}"

origin="${DEMO_APP_ORIGIN:?Set DEMO_APP_ORIGIN to the desktop service origin}"
mkdir -p "$work/generated" "$work/classes" "$work/dex" "$work/assets" ../dist
cp ZXING-LICENSE.txt "$work/assets/"
python3 - "$origin" "${DEMO_APP_PREFIX:-}" "$work" <<'PYBUILD'
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

origin, prefix, work = sys.argv[1:]
if prefix not in ("", "/qr-3d"):
    raise SystemExit("Use /qr-3d or omit DEMO_APP_PREFIX.")
if not re.fullmatch(r"https?://[a-z0-9.-]+(?::[0-9]+)?", origin):
    raise SystemExit("Provide a lowercase HTTP(S) origin with no trailing slash.")
url = urlsplit(origin)
if (url.scheme == "http" and url.port == 80) or (url.scheme == "https" and url.port == 443):
    raise SystemExit("Omit explicit default ports from the origin.")
destination = Path(work)
(destination / "generated" / "BuildConfig.java").write_text(
    'package demo.qr3d; final class BuildConfig { static final String ORIGIN = "'
    + origin + '"; static final String PREFIX = "' + prefix + '"; }\n'
)
manifest = Path("AndroidManifest.xml").read_text()
(destination / "AndroidManifest.xml").write_text(
    manifest.replace('android:usesCleartextTraffic="true"',
                     f'android:usesCleartextTraffic="{str(url.scheme == "http").lower()}"')
)
PYBUILD
curl -fsSL --retry 2 https://repo.maven.apache.org/maven2/com/google/zxing/core/3.5.3/core-3.5.3.jar -o "$work/zxing.jar"
(
    cd "$work"
    printf '%s  %s\n' 8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82 zxing.jar | shasum -a 256 -c -
)
"$jdk/bin/javac" --release 8 -cp "$android_jar:$work/zxing.jar" \
    -d "$work/classes" src/demo/qr3d/*.java "$work/generated/BuildConfig.java"
"$jdk/bin/jar" cf "$work/app.jar" -C "$work/classes" .
"$build_tools/d8" --min-api 23 --lib "$android_jar" \
    --output "$work/dex" "$work/app.jar" "$work/zxing.jar"
"$build_tools/aapt2" link -I "$android_jar" --manifest "$work/AndroidManifest.xml" \
    -A "$work/assets" -o "$work/resources.apk"
cp "$work/resources.apk" "$work/unsigned.apk"
apk="$(cd "$work" && pwd)/unsigned.apk"
(cd "$work/dex" && zip -q "$apk" classes.dex)
"$build_tools/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"

if [[ ! -f "$signing_key" ]]; then
    "$jdk/bin/keytool" -genkeypair -keystore "$signing_key" -storepass android \
        -keypass android -alias androiddebugkey -dname 'CN=QR Login Demo Debug' \
        -keyalg RSA -keysize 2048 -validity 3650
fi
"$build_tools/apksigner" sign --ks "$signing_key" \
    --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android \
    --out ../dist/qr-3d-demo.apk "$work/aligned.apk"
"$build_tools/apksigner" verify --verbose ../dist/qr-3d-demo.apk
rm -f ../dist/qr-3d-demo.apk.idsig
