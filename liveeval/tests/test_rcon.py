import socket
import struct
import threading
import unittest

from liveeval.run import Rcon

EXEC = 2


class EchoServer:
    """An RCON server that answers every request with the same id and the reply `re: <body>`."""

    def __init__(self):
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        connection, _ = self.listener.accept()
        with connection:
            while header := self.read(connection, 4):
                data = self.read(connection, struct.unpack("<i", header)[0])
                request_id, kind = struct.unpack("<ii", data[:8])
                body = data[8:-2].decode()
                reply = b"" if kind == 3 else f"re: {body}".encode()
                payload = struct.pack("<ii", request_id, EXEC) + reply + b"\0\0"
                connection.sendall(struct.pack("<i", len(payload)) + payload)

    @staticmethod
    def read(connection, count):
        data = b""
        while len(data) < count:
            chunk = connection.recv(count - len(data))
            if not chunk:
                return b""
            data += chunk
        return data


class RconReplies(unittest.TestCase):
    def test_the_reply_of_a_command_interrupted_before_it_was_read_is_not_taken_for_the_next_commands(self):
        server = EchoServer()
        self.addCleanup(server.listener.close)
        with Rcon("127.0.0.1", server.port, "secret") as rcon:
            rcon._send(EXEC, "first")  # Ctrl-C landed between the send and the read
            self.assertEqual(rcon.command("second"), "re: second")
            self.assertEqual(rcon.command("third"), "re: third")


class InterruptibleSocket:
    """A socket that gives at most 3 bytes a read, and raises KeyboardInterrupt at read number `interrupt_at` (counted from 1)."""

    def __init__(self, interrupt_at: int):
        self.pending, self.reads, self.interrupt_at = b"", 0, interrupt_at

    def sendall(self, data):
        request_id = struct.unpack("<i", data[4:8])[0]
        payload = struct.pack("<ii", request_id, EXEC) + f"re to {request_id}".encode() + b"\0\0"
        self.pending += struct.pack("<i", len(payload)) + payload

    def recv(self, count):
        self.reads += 1
        if self.reads == self.interrupt_at:
            raise KeyboardInterrupt
        size = min(count, 3)
        chunk, self.pending = self.pending[:size], self.pending[size:]
        return chunk


class RconInterrupted(unittest.TestCase):
    def rcon(self, interrupt_at: int) -> Rcon:
        rcon = object.__new__(Rcon)
        rcon._id, rcon.sock = 0, InterruptibleSocket(interrupt_at)
        return rcon

    def test_a_command_still_works_after_ctrl_c_in_the_middle_of_a_reply(self):
        for name, interrupt_at in (("before the header", 1), ("inside the header", 2), ("after the header", 3), ("in the body", 5)):
            with self.subTest(name):
                rcon = self.rcon(interrupt_at)
                with self.assertRaises(KeyboardInterrupt):
                    rcon.command("poll")
                self.assertEqual(rcon.command("cleanup"), "re to 2")
                self.assertEqual(rcon.command("again"), "re to 3")


if __name__ == "__main__":
    unittest.main()
