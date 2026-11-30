import os
import socket
import ssl
import sys

import h2.connection
import h2.events


def main():
    port = int(sys.argv[1])
    path = sys.argv[2]
    print(f"pid {os.getpid()}, fetching {path} over HTTP/2 from 127.0.0.1:{port}", flush=True)
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    context.set_alpn_protocols(["h2"])
    with context.wrap_socket(socket.create_connection(("127.0.0.1", port)), server_hostname="localhost") as tls:
        connection = h2.connection.H2Connection()
        connection.initiate_connection()
        connection.send_headers(1, [(":method", "GET"), (":path", path), (":scheme", "https"), (":authority", "localhost")],
                                end_stream=True)
        tls.sendall(connection.data_to_send())
        received = 0
        while True:
            for event in connection.receive_data(tls.recv(65536)):
                if isinstance(event, h2.events.DataReceived):
                    received += len(event.data)
                    connection.acknowledge_received_data(event.flow_controlled_length, event.stream_id)
                elif isinstance(event, h2.events.StreamEnded):
                    print(f"{received} bytes", flush=True)
                    return
            tls.sendall(connection.data_to_send())


main()
