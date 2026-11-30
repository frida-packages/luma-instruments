import asyncio
import sys
from pathlib import Path

from hypercorn.asyncio import serve
from hypercorn.config import Config


def main():
    port = int(sys.argv[1])
    directory = Path(sys.argv[2])
    config = Config()
    config.bind = [f"127.0.0.1:{port}"]
    config.quic_bind = [f"127.0.0.1:{port}"]
    config.certfile = str(directory / "cert.pem")
    config.keyfile = str(directory / "key.pem")
    asyncio.run(serve(app, config))


async def app(scope, receive, send):
    if scope["type"] != "http":
        return
    body = f"hello over HTTP/{scope['http_version']} at {scope['path']}\n".encode()
    await send({
        "type": "http.response.start",
        "status": 200,
        "headers": [(b"content-type", b"text/plain"), (b"content-length", str(len(body)).encode())],
    })
    await send({"type": "http.response.body", "body": body})


main()
