#!/bin/sh

set -e

here=$(cd "$(dirname "$0")" && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
build_tools="$ANDROID_HOME/build-tools/35.0.0"
platform="$ANDROID_HOME/platforms/android-35/android.jar"
cronet=143.7445.0
maven_central=https://repo1.maven.org/maven2
google_maven=https://dl.google.com/android/maven2

fetch() {
    [ -f "$out/deps/$2" ] || curl -sSfL -o "$out/deps/$2" "$1"
}

mkdir -p "$out/deps"
fetch $maven_central/com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar okhttp.jar
fetch $maven_central/com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0.jar okio.jar
fetch $maven_central/org/jetbrains/kotlin/kotlin-stdlib/1.9.10/kotlin-stdlib-1.9.10.jar kotlin-stdlib.jar
fetch $maven_central/com/google/protobuf/protobuf-javalite/3.25.5/protobuf-javalite-3.25.5.jar protobuf-javalite.jar
for artifact in cronet-api cronet-common cronet-shared cronet-embedded httpengine-native-provider; do
    fetch $google_maven/org/chromium/net/$artifact/$cronet/$artifact-$cronet.aar $artifact.aar
    rm -rf "$out/deps/$artifact" && unzip -qo "$out/deps/$artifact.aar" -d "$out/deps/$artifact"
done

libraries=$(ls "$out"/deps/*.jar "$out"/deps/*/classes.jar | tr '\n' ':')
rm -rf "$out/classes" "$out/dex" "$out/apk"
mkdir -p "$out/classes" "$out/dex" "$out/apk/lib/arm64-v8a"
javac --release 11 -cp "$platform:$libraries" -d "$out/classes" $(find "$here/android-target/src" -name '*.java')
"$build_tools/d8" --release --min-api 26 --lib "$platform" --output "$out/dex" \
    $(find "$out/classes" -name '*.class') $(echo "$libraries" | tr ':' ' ')
"$build_tools/aapt2" link -I "$platform" --manifest "$here/android-target/AndroidManifest.xml" \
    --min-sdk-version 26 --target-sdk-version 35 -o "$out/unsigned.apk"
cp "$out"/deps/cronet-embedded/jni/arm64-v8a/*.so "$out/apk/lib/arm64-v8a/"
cp "$out"/dex/classes*.dex "$out/apk/"
(cd "$out/apk" && zip -qr ../unsigned.apk .)
"$build_tools/zipalign" -f -p 4 "$out/unsigned.apk" "$out/aligned.apk"
[ -f "$out/debug.keystore" ] || keytool -genkeypair -keystore "$out/debug.keystore" -storepass android -keypass android \
    -alias debug -keyalg RSA -dname CN=debug -validity 3650 > /dev/null 2>&1
"$build_tools/apksigner" sign --ks "$out/debug.keystore" --ks-pass pass:android --out "$out/tls-target.apk" "$out/aligned.apk"
ls "$out/tls-target.apk"
