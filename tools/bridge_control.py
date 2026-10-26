"""A control session on the lamo bridge (mod/README.md, "Control session"), for scripts that send input. No retries."""

import json
import time
import urllib.error
import urllib.request
import uuid


class Refused(Exception):
    pass


class ControlSession:
    """Takes control on enter and gives it back on exit. A lapsed lease is taken again; one another sender took is not."""

    def __init__(
        self, url: str, token: str, *, lease_ms: int = 5000, wait_s: float = 5.0
    ):
        self.url, self.token, self.lease_ms, self.wait_s = (
            url.rstrip("/"),
            token,
            lease_ms,
            wait_s,
        )
        self.grant: dict | None = None
        self.sequence = 0

    def call(self, path: str, body: dict | None = None) -> dict:
        headers = {"Authorization": f"Bearer {self.token}"}
        data = None if body is None else json.dumps(body).encode()
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.url + path, data=data, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=self.wait_s) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            if error.code != 409:
                raise
            return json.loads(error.read())

    def __enter__(self) -> "ControlSession":
        self.acquire()
        return self

    def __exit__(self, *_) -> None:
        if self.grant is not None:
            self.call("/control/release", {"session": self.grant["session"]})
            self.grant = None

    def acquire(self) -> None:
        self.grant = self.call("/control/acquire", {"leaseMs": self.lease_ms})
        self.sequence = 0

    def renew(self) -> None:
        assert self.grant is not None, "use the session in a with block"
        answer = self.call(
            "/control/renew",
            {
                "session": self.grant["session"],
                "leaseId": self.grant["lease"]["id"],
                "leaseMs": self.lease_ms,
            },
        )
        if answer.get("result") != "rejected":
            self.grant = {**self.grant, **answer}
        elif answer["reason"] == "foreign-session":
            raise Refused("another sender took control of the bridge")
        else:
            self.acquire()

    def apply(self, input: dict) -> dict:
        """Sends one input and waits until the client tick has ended it. Returns its record from /control/status."""
        self.renew()
        assert self.grant is not None
        self.sequence += 1
        command_id = uuid.uuid4().hex
        receipt = self.call(
            "/input",
            {
                "session": self.grant["session"],
                "generation": self.grant["generation"],
                "sequence": self.sequence,
                "commandId": command_id,
                "deadlineMs": self.grant["nowMs"] + round(self.wait_s * 1000),
                "input": input,
            },
        )
        if receipt["result"] != "admitted":
            raise Refused(f"input refused: {receipt['reason']}")
        deadline = time.monotonic() + self.wait_s
        while time.monotonic() < deadline:
            for record in self.call("/control/status")["commands"]:
                if (
                    record["receipt"]["commandId"] == command_id
                    and record["state"] != "queued"
                ):
                    return record
            time.sleep(0.05)
        raise TimeoutError(
            f"input {command_id} was not taken by the client tick; not retried"
        )
