# Network Traffic test fixtures

`harness.ts` loads the instrument with a fake context that prints every
stream and widget call. `instrument-typings.d.ts` is what Luma generates for
the instrument's settings and widgets; regenerate it when they change, or when
Luma's typings do, with
`python3 test/generate-typings.py ~/src/luma network-traffic test/network-traffic/instrument-typings.d.ts`.

Targets, built outside the repository:

```sh
swiftc -o /tmp/fetch test/network-traffic/fetch.swift
/tmp/fetch https://api.github.com/zen       # URLSession over HTTP/2
/tmp/fetch https://example.com/             # URLSession over HTTP/3
/opt/homebrew/bin/python3 test/network-traffic/fetch.py https://example.com/ 10
```

The Python target imports `ssl` only after the delay, so attaching before it
shows a library being hooked as it loads.

The instrument imports Frida's Java bridge, so install it into the
instrument's own `node_modules` first:

```sh
npm install --prefix network-traffic --no-save --no-package-lock frida-java-bridge@^7.1.0
```

From the repository root, either attach with the CLI:

```sh
frida -p <pid> -l test/network-traffic/harness.ts
```

or drive a scenario with `run.py`, which takes a pid or a command line to
spawn, then steps:

```sh
python3 test/network-traffic/run.py <pid> wait=5 \
    'configure={"capturePayloads":false,"chunkLimit":4096}' wait=5 \
    'configure={"capturePayloads":true,"hostPattern":"example","chunkLimit":64}' wait=5 \
    dispose wait=5
```

`clear=sent`, `clear=received` and `clear=connections` choose that widget's
**Clear**. `dispose` reports whether every hooked prologue is back to its
original bytes. `host=COMMAND` runs a shell command on this machine, such as one
that restarts a server so that the target opens a new connection.

`--usb` and `--remote=HOST:PORT` choose another device than the local one.

## Network.framework

`http3-server.py` answers every request over HTTP/1.1, HTTP/2 and HTTP/3 on
127.0.0.1, using the certificate in its folder, and needs Hypercorn with its
HTTP/3 support (`pip install 'hypercorn[h3]'`). `/slow/SECONDS` streams a
body in 40 KiB pieces, ten a second, so that a download is still going when
the harness attaches. `fetch.swift` accepts a
self-signed certificate for `localhost` only, and moves to HTTP/3 with
`--h3`. `nw-connection.swift` exchanges two HTTP/1.1 requests over an `NWConnection`
with TLS (accepting any certificate) or plain TCP, or three HTTP/3 requests
over an `NWConnectionGroup`, as streams of its own or as the group's messages
(`quic-messages`), or two HTTP/1.1 requests through less common C calls
(`rare-calls`: `nw_connection_send_idempotent`, `nw_connection_batch` and
`nw_connection_receive_multiple`), and waits for Enter before the last one, so
that the harness can be attached to a connection that is already open.
Attaching needs the targets signed with `com.apple.security.get-task-allow`:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout $DIR/key.pem -out $DIR/cert.pem \
    -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1
python3 test/network-traffic/http3-server.py 47444 $DIR &
python3 test/network-traffic/loopback-server.py 47443 $DIR &
swiftc -o $DIR/fetch test/network-traffic/fetch.swift
swiftc -o $DIR/nw-connection test/network-traffic/nw-connection.swift
/usr/libexec/PlistBuddy -c "Add :com.apple.security.get-task-allow bool true" $DIR/entitlements.plist
codesign -f -s - --entitlements $DIR/entitlements.plist $DIR/fetch $DIR/nw-connection
$DIR/fetch https://localhost:47444/ --h3 &
python3 test/network-traffic/run.py $! wait=5 dispose
```

Look for the `Network` row saying how many connections and reads it found
already open, one stream for the HTTP/3 connection with `h3` as its protocol
(`fetch` prints which protocol URLSession chose, and it can still be HTTP/2)
and each chunk's QUIC stream as its `channel`, `libboringssl.dylib` left
unhooked, and every `nw_connection_*` prologue restored. Without `--h3`, or
against `loopback-server.py`, which offers only HTTP/1.1, the same holds for
`h2` and `http/1.1`. `nw-connection` takes `tls 47443`, `rare-calls 47443`,
`tcp PORT` against any HTTP/1 server, `quic 47444` and `quic-messages 47444`.

To see HTTP/2 framing found in a download already under way, attach to
`fetch https://localhost:47444/slow/8` after a few seconds, and to
`h2-fetch.py 47444 /slow/8`, which reads it over Python's OpenSSL in
whatever pieces `SSL_read` returns, and which needs the `h2` package. The
first chunk that is framed should start on a frame header: a chunk of 9
bytes and one of 16384 are skipped, and framing starts on one that holds
whole frames.

## Static BoringSSL

`dispose` also reports on the functions the static BoringSSL backend hooks,
as `FlutterMacOS!static read` and so on, and `count=DIRECTION,FILE` says how
many times the bytes of `FILE` appear in everything captured in that
direction, so a known payload can be checked byte for byte. Capture whole
chunks for that, with `"chunkLimit":65536`.

### Recognition, offline

`recognize.py` maps engine binaries into Frida's own process, as a loader
would, and runs the instrument's recognition on each slice, with no app
running. Each argument is `LABEL=PATH`; a fat Mach-O is tried slice by slice.
Where a binary carries Chromium's QUIC, its entry points follow, as
`LABEL.ARCHITECTURE.quic`. `--verbose` lists every function found reporting
errors from `ssl_lib.cc`, with its reasons.
`--expect=static-boringssl-expected.json` compares each result with what was
found when the binaries below were checked by hand, the Flutter SDK's ones
against its symbols, and fails on any difference:

```sh
python3 test/network-traffic/recognize.py \
    --expect=test/network-traffic/static-boringssl-expected.json \
    flutter-3.50.1-release=…/FlutterMacOS \
    flutter-3.50.1-android=…/arm64-v8a/libflutter.so \
    rustdesk-1.4.6=…/FlutterMacOS …
```

| Label | Binary |
| --- | --- |
| `flutter-3.50.1-release`, `-profile`, `-debug` | `FlutterMacOS` from the SDK's `bin/cache/artifacts/engine/darwin-x64{-release,-profile,}/FlutterMacOS.xcframework/macos-arm64_x86_64/` |
| `flutter-3.50.1-android` | `libflutter.so` from `arm64_v8a_release` and `x86_64_release`, `1.0.0-4d35714800b9266b6693a58e1225ecd7e9e45ed7`, on `download.flutter.io` |
| `rustdesk-1.4.6`, `wonderous-2.0.16`, `localsend-1.19.0` | `Contents/Frameworks/FlutterMacOS.framework/Versions/A/FlutterMacOS` of each app |
| `wonderous-2.2.8-android` | `lib/arm64-v8a/libflutter.so` in the app's `split_config.arm64_v8a.apk` |
| `chrome-158.0.8127.92-android` | `lib/arm64-v8a/libchrome.so` in Chrome's `base.apk` |
| `webview-157.0.8103.50-android` | `lib/arm64-v8a/libwebviewchromium.so` in Android System WebView's `base.apk` |
| `cronet-143.0.7445.0-android` | `jni/arm64-v8a/libcronet.143.0.7445.0.so` in `org.chromium.net:cronet-embedded:143.7445.0` on Google's Maven |
| `play-services-cronet-158.0.8127.22-android` | `lib/arm64-v8a/libcronet.158.0.8127.22.so` in Play services' `split_CronetDynamite_installtime.apk` |
| `httpengine-153.0.8010.23-android` | `/apex/com.android.tethering/lib64/libhttpengine.so`, Android's HttpEngine |

These engines span Dart 3.1 (2023) to 3.14 (2026). Android's is built for
size: everything `SSL_read` needs is inlined into it, error reports pass
through outlined helpers, and `ERR_put_error` has lost its unused parameter.

The Android apps were pulled from a Pixel with `adb pull` of the paths `pm
path` lists. Chromium's builds leave `SSL_read` calling `SSL_peek`, and
Cronet's `.eh_frame_hdr` lists only a few hundred of its functions.

### Live, with a Flutter app

`flutter-target/` holds a small app that, every 2 s, fetches 3000 known
bytes from `https://localhost:47443/payload/3000` and posts 5000 known bytes
to `/digest` over `dart:io`'s `HttpClient`, accepting the server's
self-signed certificate for `localhost` only. It starts a new client every
third round, so new sessions appear. `loopback-server.py` serves it on
127.0.0.1 and writes the expected bytes, `request-body`, `get-response` and
`post-response`, next to its certificate:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout $DIR/key.pem -out $DIR/cert.pem \
    -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost
python3 test/network-traffic/loopback-server.py 47443 $DIR &
```

Build the app as `test/flutter/README.md` describes for its target, with
`flutter create --platforms=macos --project-name tls_target --org re.frida.luma tls_target`,
this folder's `main.dart` and `MainFlutterWindow.swift`, `LSUIElement`, and
`com.apple.security.network.client` added to both `Release.entitlements` and
`DebugProfile.entitlements`. Then, for each build:

```sh
A=tls_target/build/macos/Build/Products/Release/tls_target.app/Contents/MacOS/tls_target
python3 test/network-traffic/run.py $A 'configure={"capturePayloads":true,"chunkLimit":65536}' wait=13 \
    count=sent,$DIR/request-body count=received,$DIR/get-response count=received,$DIR/post-response \
    'configure={"capturePayloads":true,"hostPattern":"^nomatch$","chunkLimit":65536}' \
    clear=connections wait=4 dispose
```

Look for the `Libraries` row of `FlutterMacOS` saying all five functions are
hooked, `Connections` rows with `localhost` and `FlutterMacOS`, each count
equal to the number of rounds captured, no events once the pattern matches
nothing, and every prologue restored.

## Android

`android-target/` holds an app that, every 2 s, does what its `mode` extra
says: `urlconnection` fetches the `url` extra and posts 5000 known bytes to
`/digest` through `HttpsURLConnection`, and `okhttp` does the same through
OkHttp, both over Conscrypt and accepting any certificate; `webview` shows the
URL in a WebView, after `delay` milliseconds, and reloads it; `cronet` fetches
it with Cronet, over QUIC too with `--ez quic true`; `httpengine` does the
same through Android's HttpEngine. Both check the server's certificate, so
give it a public URL. The app shows over the keyguard and keeps the screen on,
since Android stops an app in the background from using the network.
`build-android-target.sh` builds it with the Android SDK's build tools 35 and
platform 35, without Gradle, fetching OkHttp and Cronet from Maven:

```sh
export ANDROID_HOME=…
test/network-traffic/build-android-target.sh $DIR
adb install $DIR/tls-target.apk
python3 test/network-traffic/loopback-server.py 47443 $DIR &
python3 test/network-traffic/http3-server.py 47444 $DIR &
adb reverse tcp:47443 tcp:47443
adb reverse tcp:47444 tcp:47444
```

A target of `am:COMPONENT EXTRAS` spawns an app with `am start`, so that it
gets its extras, and attaches before it runs:

```sh
python3 test/network-traffic/run.py --usb \
    'am:re.frida.tlstarget/.MainActivity --es mode okhttp --es url https://localhost:47444/payload/3000' \
    'configure={"capturePayloads":true,"chunkLimit":65536}' wait=8 \
    count=sent,$DIR/request-body dispose
```

Against `loopback-server.py`, look for byte-exact counts from
`urlconnection`; against `http3-server.py`, for `okhttp` and `webview`
streams declared as `h2` or framed from the connection preface. For a
WebView or Cronet connection opened before the harness, attach by pid, then
`host=` a command that restarts the server.
