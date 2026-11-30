# Network Traffic

Shows a process's network traffic as the application sees it. For TLS, that is
what it hands the TLS library to encrypt, and what the library hands back after
decrypting. It hooks `SSL_read` and `SSL_write` (and `SSL_read_ex` and `SSL_write_ex` where
they exist) in every loaded module that exports them, the API that OpenSSL,
BoringSSL and LibreSSL share:

- `libssl` on Linux and Android
- any copy bundled with an application, as long as it exports those calls
- BoringSSL linked statically into an application with its symbols stripped,
  as in Flutter's engine, which `dart:io`'s `HttpClient` and `HttpServer` use

A stripped BoringSSL has no names to look up, so the instrument recognizes its
functions instead. Its error reports name the source file they come from,
`ssl/ssl_lib.cc`, and give a reason code that BoringSSL never renumbers. The
instrument finds the code that reports errors from that file, groups the
reports by function, and tells `SSL_read`, `SSL_write`, `SSL_do_handshake`,
`SSL_new` and `SSL_set_tlsext_host_name` apart by the reasons each one reports
and by which of them calls which. Where `SSL_read` is left calling `SSL_peek`,
as in Chromium, it reports no errors of its own, so it is found as the one
caller of `SSL_peek` that passes its own arguments on, and what Chromium only
peeks at is not captured twice. Where `SSL_peek` is whole beside it, as in
Cronet, `SSL_read` is the larger of the two, since it also consumes what it
read. Where the binary's list of where its functions start leaves most of them
out, as Cronet's `.eh_frame_hdr` does, the instrument adds every address that
a call lands on, and every entry marker (`PACIASP` or `BTI c`) that follows
where other code ends, and tries again. When any of this is not clear, such as
two functions that look like `SSL_read`, it hooks nothing in that module and
says why. It looks only in modules that come with the application, not in the
operating system's own, except Android's HttpEngine (`libhttpengine.so` in the
Tethering module), the Cronet that apps reach through
`android.net.http.HttpEngine`. It takes about 25 ms for a Flutter engine.

Chromium's QUIC, which Chrome, WebView and Cronet use for HTTP/3, protects its
packets itself and borrows BoringSSL only for the handshake, so in a module
with a static BoringSSL the instrument also looks for the QUIC stack, the same
way: by messages only it carries. The error that reading a STREAM frame
reports when the frame is too long marks the code that parses STREAM frames;
the one that writing a STREAM frame reports when it cannot write the stream id
marks the code that serializes them; and the reason a QUIC connection closes
on unencrypted stream data marks the connection's handler for STREAM frames.
The instrument takes each STREAM frame's data as the handler is handed it and
as it is serialized into a packet, reading the frame as quiche's
`QuicStreamFrame` lays it out, and finding the data in the packet by which of
the packet writer's fields grew. Data that is sent again is captured once, and
data that arrives ahead of a gap waits for it.

On macOS and iOS, URLSession and `NWConnection` go through Network.framework,
whose TLS is Apple's `libboringssl.dylib` over TCP and its own QUIC stack for
HTTP/3, which protects its packets without calling `SSL_write`. So there the
instrument takes the plaintext where the application hands it to
Network.framework and gets it back: `nw_connection_send`, and the completion
of every `nw_connection_receive` call. That covers HTTP/1.1, HTTP/2 and
HTTP/3 from URLSession, and TLS, QUIC and plain TCP or UDP from
`NWConnection`, `NWConnectionGroup` and `NetworkConnection`, and it leaves
`libboringssl.dylib` alone, so that nothing is captured twice. Sends made
through `nw_connection_send_idempotent`, `nw_connection_batch`,
`nw_connection_group_send_message` and `nw_connection_group_reply` all end up
in `nw_connection_send`; reads through `nw_connection_receive_multiple` are
followed message by message, and a connection group's receive handler, set
before the instrument started or after, sees each message with the QUIC stream
it came on.

Connections that were already open when the instrument starts are captured
too, from their next chunk on. It finds them by looking through memory for
Network.framework's connection objects, and for the reads they are waiting
on. A connection being freed meanwhile waits for the search, which takes a
few tens of milliseconds.

Libraries loaded after the instrument starts are hooked as they load, such as
Python's `libssl` when a script first imports `ssl`.

## What it shows

- **Sent** and **Received**: plaintext bytes across all connections. **Clear**
  on either starts its count again from zero.
- **Libraries**: each module with a TLS library in it, how it was found
  (exported calls, a static BoringSSL, or Network.framework), and what was
  hooked in it, or why nothing was. A module with Chromium's QUIC beside its
  static BoringSSL has a second row for the QUIC stack. Network.framework's
  row also says how many connections, reads and receiving connection groups
  it found already open.
- **Connections**: one row per TLS session, with the server name the client
  asked for (SNI), the peer address, the module whose TLS library carries it,
  the protocol version and the
  application protocol (ALPN), the cipher, bytes in each direction, the last
  HTTP/1 request and its status, and when the session was last active. A
  session gets its row when its handshake completes, or with its first data
  when the library runs the handshake inside a read or write. **Clear**
  empties the table; a session that is still open gets its row back, with its
  totals so far, the next time it sends or receives.
- **Latest payload**: a hex view of the most recent run of bytes one
  connection sent or received in a row, so an HTTP/1 response shows up whole
  rather than as its last chunk. It holds up to 64 KiB.

The two counters sit side by side at the top, even on a phone, and the
connections and the latest payload share the rest of the page, the table
above the hex view.

Each connection's captured chunks are also a stream of events, named by the
server name, the peer address when there is none, or else the module and a
session number. The stream opens with the connection's first captured chunk,
by when the handshake is done, and carries what is known of the session: the
`peer` when the name is a server name, the `protocol`, the `alpn` and the
`cipher`, and gives Luma its local and remote addresses where the library says
which socket it uses, or Network.framework which addresses it connected, or,
on Android, the Conscrypt socket that the session belongs to: the platform's
TLS for Java hands BoringSSL memory buffers, so there the instrument asks the
socket itself through Frida's Java bridge, as each one starts its handshake,
and once for those already open. A chunk is sent or received, and Luma shows
it as text or a hex dump, which it can decode with a pattern. Where the
instrument recognizes the framing, it tells Luma which frame type the chunks
in each direction are made of and where the first frame starts, and Luma
follows the frames from there:

- **HTTP/2**, on a connection whose ALPN is `h2`, or which the client opened
  with HTTP/2's connection preface, as with a static BoringSSL, whose ALPN is
  not known: `Http2Frame` from `http2.pat`, after the 24-byte connection
  preface in the client's first chunk, and otherwise from the first chunk in
  which a chain of frame headers that HTTP/2 allows (a known type, flags and
  length that type takes, the stream it must or must not be on, the reserved
  bit clear) runs exactly to the chunk's end, or through at least two frames.
  That finds where frames start in a connection opened before the instrument
  started too, from a chunk that holds whole frames rather than from the
  middle of one. Each frame shows its header and its payload by type; a header
  block stays as bytes, since decompressing it takes the connection's HPACK
  state.
- **WebSocket**, on an HTTP/1 connection once a `101 Switching Protocols`
  response carries `Upgrade: websocket`: `WebSocketFrame` from
  `websocket.pat`, from the end of the response's header block, and from the
  start of the client's next chunk. A masked payload stays masked.

Reads and writes do not line up with frames, so Luma keeps the end of each
frame from one chunk to the next. Each frame is placed in the chunk where it
starts, and a chunk that begins inside a frame says how many of its bytes
continue it. A write that begins with an HTTP/1 request line carries its
`method` and `path`, and a read that begins with a status line carries the
`status`.

The stream also says which protocol it carries, so that Luma's conversation
view can turn the chunks into requests, responses and messages: `h2`,
`http/1.1` or `h3` when that is the connection's ALPN, from the stream's first
chunk, and `websocket` from where the WebSocket frames start in each direction
after an upgrade. Without an ALPN, Luma recognizes HTTP/1 and HTTP/2 by their
first bytes.

A QUIC connection is one stream, and each chunk says which QUIC stream it
belongs to as its `channel`, so that Luma can follow HTTP/3's request, control
and QPACK streams apart, with `h3` as its protocol. Chromium's QUIC says which
stream a frame is on. Network.framework says which QUIC stream a chunk is on;
when it has yet to open the stream for a chunk being sent, the chunk waits
until Network.framework is done with it, along with what is sent after it in
the same context. URLSession sends on its QPACK encoder and decoder streams
through a context that never learns its stream's number, so for those the
instrument reads the number from the QUIC stack's own state for the stream,
which it reaches as the stack handles the send. Where in that state the number
lives it learns from two streams whose numbers it already knows, before which
such chunks go without a channel. Network.framework hands URLSession a
WebSocket's messages rather than its frames, so there the chunks after an
upgrade are not followed as WebSocket frames.

A chunk cut short by **Bytes kept per chunk** carries its full length. When
the bytes cut away are only the rest of a frame, Luma picks up the next frame
where it starts; when they hold the start of a frame, Luma loses the framing
in that direction for the rest of the connection. Turning **Capture payloads**
off, or a connection no longer matching **Only capture hosts matching**, ends
its stream, so that no chunk goes missing unnoticed. Chunks captured after
that are not followed as frames, since where the frames start is not known.

The first chunk of a direction, or of a QUIC stream, that the instrument
joins after bytes went by on it carries `start: "missed"`, so that Luma knows
the bytes before it are missing: on a connection the instrument found already
open, on a QUIC stream that was open before it started, and on one whose
chunks went uncaptured while capture was off or the host did not match. A
QUIC stream counts as open before when the instrument did not see its
connection's handshake, and the first data it sees of the stream lies past
offset 0 while no stream of its kind (client or server, bidirectional or
unidirectional) with a lower id has started since; a stream that started
since waits for its data from offset 0, however its frames arrive.
A connection counts as found open when the instrument hooks the library's
`SSL_new` and saw neither that nor the handshake for the session. Where it
cannot hook `SSL_new`, as in Flutter's Android engine, no chunk is marked.
With Network.framework, a connection counts as found open when the search for
open connections finds it or it carries data during that search, and a QUIC
stream of it counts as joined unless Network.framework numbered the stream
after the instrument started.

The stream closes when the TLS library frees the session, or when
Network.framework frees the connection, or with `NWConnectionGroup` the last
of a QUIC connection's streams. A static BoringSSL's `SSL_free` is not
recognized, so there a stream closes only when a new session takes the old
one's place in memory, or when the instrument stops.

## Settings

- **Capture payloads**: turn off to stop the events and the hex view while
  the connection table and the totals keep updating.
- **Only capture hosts matching**: a regular expression, matched without
  regard to case against the server name, or the peer address when there is
  no server name. Connections that do not match still appear in the table.
- **Bytes kept per chunk**: how much of each chunk an event and the hex view
  keep, from 16 bytes to 64 KiB, 4 KiB by default.

Changing a setting takes effect at once, without hooking anything again.

## What it does not cover

- **QUIC outside Network.framework and Chromium**, where the QUIC stack
  protects its own packets and borrows the TLS library only for the
  handshake. Such a connection shows up in the table, but its byte counts stay
  at zero and no payloads are captured.
- **The server of a connection over Chromium's QUIC.** Nothing ties it to the
  TLS session that named the server, so its stream is named by the module and
  a session number. The stream ends when the instrument stops, or when the
  connection's packet parser handles an Initial packet again, which only a new
  connection in the old one's memory sends.
- **What Network.framework carried before the instrument started.** A
  connection found already open is followed from its next chunk, and a QUIC
  stream whose first bytes went by unseen, such as HTTP/3's control and QPACK
  streams, cannot be told from another by its type.
- **`nw_connection_send_reply`**, and a connection group's messages that
  Network.framework does not carry on a connection of the group's, as with
  multicast, which has not been tried.
- **The peer, protocol and cipher with a static BoringSSL.** The functions
  that answer them are not exported, and Dart hands BoringSSL memory buffers
  rather than a socket, so a connection there shows its server name and
  module only. Where the build has folded `SSL_set_tlsext_host_name` into its
  caller, as Flutter's Android engine does, the server name is missing too.
  Without the ALPN, an HTTP/2 connection opened before the instrument started
  is not followed as frames.
- **HTTP/2 requests.** Payloads are HTTP/2 frames, whose headers are
  compressed, so no method, path or status is pulled out of them. The frames
  are still decoded.
- **A static BoringSSL in 32-bit code**, or in a binary that does not list
  where its functions start (Mach-O function starts, ELF `.eh_frame_hdr`).
- **Chromium and Electron on desktop systems.** Their BoringSSL is static too,
  but it runs in the network service, a helper process of its own, and has
  not been tried. On Android, WebView and Cronet run it in the app's own
  process.
- **Other TLS libraries that do not export these calls**: a static OpenSSL
  or LibreSSL with its symbols hidden, and libraries with an API of their
  own, such as GnuTLS, NSS, rustls, Go's `crypto/tls` and Apple's
  SecureTransport.
- **Windows.** Its system TLS is SChannel, so the instrument is offered only
  on Apple platforms and Linux, including Android.
- **OpenSSL's early data calls**, `SSL_write_early_data` and
  `SSL_read_early_data`.

It has been tried on macOS 27 with URLSession (HTTP/1.1, HTTP/2, HTTP/3 and
WebSocket), with `NWConnection` over TLS and TCP, `NWConnectionGroup` over
QUIC with streams and with messages, `NetworkConnection`, and the C calls
above, also on connections opened before it started, attached in the middle
of an HTTP/2 download,
with Homebrew's Python and OpenSSL, and with Flutter apps on Apple silicon, in
release and debug builds. Flutter engines from 2023 to 2026, for macOS on
arm64 and x86-64 and for Android on arm64 and x86-64, are recognized.

On Android 16 on arm64, it has been tried with `HttpsURLConnection` and OkHttp
over Conscrypt (HTTP/1.1 and HTTP/2), with WebView 157 (HTTP/1.1, HTTP/2 and
HTTP/3), with Cronet 143 and HttpEngine 153 (HTTP/2 and HTTP/3) and with a
Flutter app from the Play Store, both spawned and attached, also on
connections opened before it started. Chrome 158 and Play services' Cronet 158
are recognized, but have not been tried live. iOS and Linux have not been
tried.
