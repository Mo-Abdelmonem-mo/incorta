"""Lets only the API reach what a sandbox serves on its preview port.

A sandbox's preview port (8080) is published on a port of the host, and the sandbox server
forwards to it as well, so without this any program on the machine could read the page of any
chat. incorta_ports.py leads every connection that comes in for that port from outside the
sandbox to the listener here instead, and starts this program with that listener.

Each connection is asked a question only the API can answer: this side sends a random
challenge, and the caller must return an Ed25519 signature over it, made with a key the API
derives for this one sandbox. Only then is the connection joined, byte for byte, to the server
the workspace runs on port 8080; a caller that answers wrongly, or not within a few seconds,
is closed without a word. What this side holds is the public half of the key: it can check an
answer and cannot produce one, so nothing here, in the sidecar's settings or on the wire lets
anyone else in, and the workspace's server never sees any of it.

Without a usable key every connection is refused. The listener is also held open by the
sidecar's first process, so if this program dies the port stays taken and silent: nothing in
the sandbox can listen there in its place.
"""

import asyncio
import os
import secrets
import socket
import sys
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

PREVIEW_PORT = 8080
# What the signature covers besides the challenge, so it is of no use for anything else.
LABEL = b"incorta/sandbox-preview/v1:"
ANSWER_SECONDS = 5
CONNECT_SECONDS = 5
# 128 hexadecimal characters of signature and the line end.
ANSWER_LIMIT = 160
# The workspace's own server decides how many it serves; this only bounds what a flood can hold.
MAX_CONNECTIONS = 512
VERIFIER_ENV = "INCORTA_PREVIEW_VERIFIER"


def load_verifier(text: str) -> Ed25519PublicKey | None:
    try:
        raw = bytes.fromhex(text)
        return Ed25519PublicKey.from_public_bytes(raw) if len(raw) == 32 else None
    except ValueError:
        return None


def accepts(verifier: Ed25519PublicKey, challenge: str, answer: bytes) -> bool:
    try:
        verifier.verify(bytes.fromhex(answer.decode("ascii")), LABEL + challenge.encode("ascii"))
        return True
    except (InvalidSignature, ValueError):
        return False


async def read_answer(loop: asyncio.AbstractEventLoop, caller: socket.socket) -> tuple[bytes, bytes]:
    """The caller's first line, and whatever it sent after it, which belongs to the server."""
    received = b""
    while b"\n" not in received:
        if len(received) > ANSWER_LIMIT:
            raise ValueError("no answer")
        part = await loop.sock_recv(caller, 4096)
        if not part:
            raise ValueError("no answer")
        received += part
    answer, _, rest = received.partition(b"\n")
    return answer, rest


async def pump(loop: asyncio.AbstractEventLoop, source: socket.socket, sink: socket.socket) -> None:
    while True:
        data = await loop.sock_recv(source, 65536)
        if not data:
            break
        await loop.sock_sendall(sink, data)
    # One side has finished sending; the other may still be answering.
    try:
        sink.shutdown(socket.SHUT_WR)
    except OSError:
        pass


async def serve_one(loop: asyncio.AbstractEventLoop, caller: socket.socket, verifier: Ed25519PublicKey) -> None:
    server = None
    try:
        challenge = secrets.token_hex(32)
        await loop.sock_sendall(caller, f"incorta-preview v1 {challenge}\n".encode("ascii"))
        answer, rest = await asyncio.wait_for(read_answer(loop, caller), ANSWER_SECONDS)
        if not accepts(verifier, challenge, answer):
            return
        # The address the caller reached is this sandbox's own: the server is asked there, as it
        # was when the port led straight to it.
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setblocking(False)
        await asyncio.wait_for(loop.sock_connect(server, (caller.getsockname()[0], PREVIEW_PORT)), CONNECT_SECONDS)
        for one in (caller, server):
            one.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            one.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if rest:
            await loop.sock_sendall(server, rest)
        both = [asyncio.ensure_future(pump(loop, caller, server)), asyncio.ensure_future(pump(loop, server, caller))]
        # Until both directions have ended, or one of them has broken.
        finished, unfinished = await asyncio.wait(both, return_when=asyncio.FIRST_EXCEPTION)
        for task in unfinished:
            task.cancel()
        for task in finished:
            task.exception()  # Read, so that a broken connection is not reported as an unhandled error.
    except (OSError, ValueError, asyncio.TimeoutError):
        pass  # Refused, gone or broken: the caller learns nothing from how it ended.
    finally:
        caller.close()
        if server is not None:
            server.close()


async def serve(listener: socket.socket, verifier: Ed25519PublicKey | None) -> None:
    loop = asyncio.get_running_loop()
    listener.setblocking(False)
    open_now: set[asyncio.Task] = set()
    while True:
        caller, _ = await loop.sock_accept(listener)
        caller.setblocking(False)
        if verifier is None or len(open_now) >= MAX_CONNECTIONS:
            caller.close()
            continue
        task = asyncio.ensure_future(serve_one(loop, caller, verifier))
        open_now.add(task)
        task.add_done_callback(open_now.discard)


def self_test() -> None:
    """Run when the image is built: the installed cryptography library checks answers as expected."""
    private = Ed25519PrivateKey.generate()
    public_hex = private.public_key().public_bytes_raw().hex()
    verifier = load_verifier(public_hex)
    assert verifier is not None
    challenge = secrets.token_hex(32)
    good = private.sign(LABEL + challenge.encode("ascii")).hex().encode("ascii")
    assert accepts(verifier, challenge, good)
    assert not accepts(verifier, secrets.token_hex(32), good)
    assert not accepts(verifier, challenge, good[:-2] + (b"00" if good[-2:] != b"00" else b"01"))
    assert not accepts(verifier, challenge, b"") and not accepts(verifier, challenge, b"not hex")
    assert load_verifier("") is None and load_verifier("zz") is None and load_verifier("ab" * 31) is None
    print("incorta_preview: self-test passed")


def main() -> None:
    if sys.argv[1:] == ["--self-test"]:
        self_test()
        return
    listener = socket.socket(fileno=int(sys.argv[1]))
    verifier = load_verifier(os.environ.get(VERIFIER_ENV, ""))
    print("incorta_preview: " + ("guarding the preview port" if verifier is not None else "no key was given; refusing every connection"), flush=True)
    while True:
        try:
            asyncio.run(serve(listener, verifier))
        except Exception as error:  # noqa: BLE001 - whatever it was, start listening again
            print(f"incorta_preview: restarting after {type(error).__name__}", flush=True)
            time.sleep(1)


if __name__ == "__main__":
    main()
