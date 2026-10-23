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


if __name__ == "__main__":
    unittest.main()
