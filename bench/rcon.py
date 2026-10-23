#!/usr/bin/env python3
"""Minimal RCON client (Source RCON protocol). CLI: rcon.py <command...>

Host, port and password come from MC_SERVER_HOST, MC_RCON_PORT and MC_RCON_PASSWORD in run/site.env.
With none set it talks to a local server (127.0.0.1:25575, password in server/.rcon-password).
"""
import socket, struct, sys
from pathlib import Path

import site_env

PASSWORD_FILE = Path(__file__).resolve().parent.parent / "server" / ".rcon-password"
AUTH, EXEC = 3, 2


class Rcon:
    def __init__(self, host=None, port=None, password=None, timeout=30):
        env = site_env.load()
        host = host or env.get("MC_SERVER_HOST", "127.0.0.1")
        port = port or int(env.get("MC_RCON_PORT", "25575"))
        if password is None:
            password = env.get("MC_RCON_PASSWORD") or PASSWORD_FILE.read_text().strip()
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self._id = 0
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
        while True:  # auth sends an empty response first; a reply to an earlier command that was never read (Ctrl-C) is skipped
            rid, rkind, text = self._recv()
            if rid == sent if kind == EXEC else rkind == 2:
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
