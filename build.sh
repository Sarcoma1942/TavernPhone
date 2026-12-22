#!/bin/bash
# Builds the APK without the Android SDK download:
#   apt install aapt dalvik-exchange apksigner zipalign
#   ANDROID_JAR = org.robolectric:android-all 14 from Maven Central
#   KEYSTORE + KEYSTORE_PASSWORD = the signing key (keep it: updates must use the same one)
set -e
cd "$(dirname "$0")"
: "${ANDROID_JAR:?}" "${KEYSTORE:?}" "${KEYSTORE_PASSWORD:?}"
VERSION=$(sed -n 's/.*versionName="\([^"]*\)".*/\1/p' AndroidManifest.xml)
rm -rf build && mkdir -p build/gen build/classes
aapt2 compile --dir res -o build/res.zip
aapt2 link -I "$ANDROID_JAR" --manifest AndroidManifest.xml --java build/gen -A assets -o build/raw.apk build/res.zip
javac -nowarn --release 8 -cp "$ANDROID_JAR" -d build/classes $(find java build/gen -name '*.java')
dalvik-exchange --dex --min-sdk-version=26 --output=build/classes.dex build/classes
(cd build && zip -qj raw.apk classes.dex)
zipalign -f 4 build/raw.apk build/aligned.apk
apksigner sign --ks "$KEYSTORE" --ks-pass env:KEYSTORE_PASSWORD --out "build/TavernPhone-$VERSION.apk" build/aligned.apk
apksigner verify --verbose --min-sdk-version 26 "build/TavernPhone-$VERSION.apk" 2>/dev/null | grep -E "^Verif"
ls -l "build/TavernPhone-$VERSION.apk"
