#!/usr/bin/env python3
"""Minimal RCON client (Source RCON protocol). CLI: rcon.py <command...>"""
import socket, struct, sys
from pathlib import Path

PASSWORD_FILE = Path(__file__).resolve().parent.parent / "server" / ".rcon-password"
AUTH, EXEC = 3, 2


class Rcon:
    def __init__(self, host="127.0.0.1", port=25575, password=None, timeout=30):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self._id = 0
        password = password if password is not None else PASSWORD_FILE.read_text().strip()
        if self._request(AUTH, password)[0] == -1:
            raise PermissionError("RCON auth failed")

    def _send(self, kind, body):
        self._id += 1
        data = struct.pack("<ii", self._id, kind) + body.encode() + b"\0\0"
        self.sock.sendall(struct.pack("<i", len(data)) + data)
        return self._id

    def _recv_exact(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("RCON closed")
            buf += chunk
        return buf

    def _recv(self):
        (length,) = struct.unpack("<i", self._recv_exact(4))
        data = self._recv_exact(length)
        rid, kind = struct.unpack("<ii", data[:8])
        return rid, kind, data[8:-2].decode(errors="replace")

    def _request(self, kind, body):
        sent = self._send(kind, body)
        while True:  # auth sends an empty response first
            rid, rkind, text = self._recv()
            if kind == EXEC or rkind == 2:
                return rid, text

    def command(self, cmd):
        return self._request(EXEC, cmd)[1]

    def close(self):
        self.sock.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


if __name__ == "__main__":
    with Rcon() as r:
        print(r.command(" ".join(sys.argv[1:])))
