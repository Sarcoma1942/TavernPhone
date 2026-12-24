#!/bin/bash
# Builds the APK without the Android SDK download:
#   apt install aapt dalvik-exchange apksigner zipalign
#   ANDROID_JAR = org.robolectric:android-all 14 from Maven Central
#   ./build.sh makes the normal app, ./build.sh orc-and-maya the one in editions/orc-and-maya
#   KEYSTORE + KEYSTORE_PASSWORD = the signing key (keep it: updates must use the same one)
set -e
cd "$(dirname "$0")"
: "${ANDROID_JAR:?}" "${KEYSTORE:?}" "${KEYSTORE_PASSWORD:?}"
VERSION=$(sed -n 's/.*versionName="\([^"]*\)".*/\1/p' AndroidManifest.xml)
EDITION=${1:-}
PACKAGE=app.tavernphone LABEL='Tavern Phone' FILE=TavernPhone
rm -rf build && mkdir -p build/gen build/classes
cp -r assets build/assets
EXTRA=()
if [ -n "$EDITION" ]; then
  . "editions/$EDITION/edition.sh"
  cp "editions/$EDITION/edition.js" build/assets/
  aapt2 compile --dir "editions/$EDITION/res" -o build/edition.zip
  EXTRA=(-R build/edition.zip --auto-add-overlay)
fi
sed "s/android:label=\"[^\"]*\"/android:label=\"$LABEL\"/" AndroidManifest.xml > build/AndroidManifest.xml
aapt2 compile --dir res -o build/res.zip
aapt2 link -I "$ANDROID_JAR" --manifest build/AndroidManifest.xml --rename-manifest-package "$PACKAGE" \
  --java build/gen -A build/assets "${EXTRA[@]}" -o build/raw.apk build/res.zip
javac -nowarn --release 8 -cp "$ANDROID_JAR" -d build/classes $(find java build/gen -name '*.java')
dalvik-exchange --dex --min-sdk-version=26 --output=build/classes.dex build/classes
(cd build && zip -qj raw.apk classes.dex)
zipalign -f 4 build/raw.apk build/aligned.apk
apksigner sign --ks "$KEYSTORE" --ks-pass env:KEYSTORE_PASSWORD --out "build/$FILE-$VERSION.apk" build/aligned.apk
apksigner verify --verbose --min-sdk-version 26 "build/$FILE-$VERSION.apk" 2>/dev/null | grep -E "^Verif"
ls -l "build/$FILE-$VERSION.apk"
