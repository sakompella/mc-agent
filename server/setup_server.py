#!/usr/bin/env python3
"""Make a server directory startable from what is in git plus run/site.env.

    setup_server.py [SERVER_DIR]      (default: the directory of this file)

In SERVER_DIR it writes server.properties (server.properties.template with the MC_* values of run/site.env, which
the environment overrides) and whitelist.json (the names in whitelist.txt are added; entries added later, for
example over RCON, stay), and so is MC_PLAYER when it is set. It copies the tracked config: config/, spigot.yml, eula.txt, and plugin-config/<plugin>/
into plugins/<plugin>/, except a BlueMap map whose world folder is missing, which it removes. A second run changes nothing. A value the template needs and site.env lacks stops it
with the key's name. The Paper jar, the lamo-telemetry jar and the world are not its job (run.sh and tools/mc.sh).
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import string
import sys
import uuid
from collections.abc import Iterable, Mapping
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "tools"))
import site_env  # noqa: E402


def properties_escape(value: str) -> str:
    """The value as java.util.Properties.store writes it, which is how Paper rewrites server.properties."""
    return re.sub(r"[\\:=#!]|^ ", lambda match: "\\" + match.group(), value)


def render(template: str, values: Mapping[str, str]) -> str:
    try:
        return string.Template(template).substitute({key: properties_escape(value) for key, value in values.items()})
    except KeyError as missing:
        raise SystemExit(f"setup: {missing.args[0]} is not set (put it in run/site.env)") from None


def offline_uuid(name: str) -> str:
    """The UUID an offline-mode server gives a player name (the same one Java's UUID.nameUUIDFromBytes makes)."""
    return str(uuid.UUID(bytes=hashlib.md5(f"OfflinePlayer:{name}".encode()).digest(), version=3))


def with_players(entries: list[dict], names: Iterable[str]) -> list[dict]:
    known = {entry["uuid"] for entry in entries}
    return entries + [{"uuid": offline_uuid(n), "name": n} for n in names if offline_uuid(n) not in known]


def properties(text: str) -> dict[str, str]:
    pairs = (line.split("=", 1) for line in text.splitlines() if "=" in line and not line.startswith("#"))
    return {key: value for key, value in pairs}


def bluemap_world_missing(server_dir: Path, relative: str, text: str) -> bool:
    """Whether `relative` is a BlueMap map config whose world has no folder in server_dir yet. BlueMap lists such a map but cannot load it."""
    world = re.search(r'^world:\s*"([^"]+)"', text, re.MULTILINE)
    return relative.startswith("plugins/BlueMap/maps/") and world is not None and not (server_dir / world[1]).is_dir()


def write_if_changed(path: Path, data: bytes, mode: int | None = None) -> bool:
    if path.exists() and path.read_bytes() == data:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666 if mode is None else mode)  # a secret is never readable, even for an instant
    with os.fdopen(fd, "wb") as out:
        if mode is not None:
            os.fchmod(fd, mode)
        out.write(data)
    return True


def tracked_copies() -> Iterable[tuple[Path, str]]:
    """Tracked files and their place in the server directory."""
    for name in ("spigot.yml", "eula.txt"):
        yield HERE / name, name
    for root, base in ((HERE / "config", "config"), (HERE / "plugin-config", "plugins")):
        for src in sorted(root.rglob("*")):
            if src.is_file():
                yield src, f"{base}/{src.relative_to(root).as_posix()}"


def setup(server_dir: Path, values: Mapping[str, str]) -> list[str]:
    """Bring server_dir up to date. Returns the files it wrote."""
    host = ipaddress.ip_address(values["MC_SERVER_HOST"])
    if not (host.is_loopback or host in ipaddress.ip_network("100.64.0.0/10") or host in ipaddress.ip_network("fd7a:115c:a1e0::/48")):
        raise SystemExit("setup: BlueMap requires a loopback or tailnet MC_SERVER_HOST")
    port = int(values.get("MC_BLUEMAP_PORT", str(8100 + int(values["MC_SERVER_PORT"]) - 25565)))
    if not 1 <= port <= 65535:
        raise SystemExit("setup: MC_BLUEMAP_PORT must be between 1 and 65535")
    wrote: list[str] = []

    def put(relative: str, data: bytes, mode: int | None = None) -> None:
        if write_if_changed(server_dir / relative, data, mode):
            wrote.append(relative)

    # Paper rewrites server.properties with every key it knows, so only the keys the template sets are compared.
    rendered = render((HERE / "server.properties.template").read_text(), values)
    existing = server_dir / "server.properties"
    if not existing.exists() or not properties(rendered).items() <= properties(existing.read_text()).items():
        put("server.properties", rendered.encode(), 0o600)  # holds the RCON password
    whitelist = server_dir / "whitelist.json"
    entries = json.loads(whitelist.read_text()) if whitelist.exists() else []
    names = [line.strip() for line in (HERE / "whitelist.txt").read_text().splitlines() if line.strip()]
    if "MC_PLAYER" in values:  # a named set's player (tools/site_env.py)
        names.append(values["MC_PLAYER"])
    put("whitelist.json", json.dumps(with_players(entries, names), indent=2).encode())
    for src, relative in tracked_copies():
        if relative.endswith(".template"):
            text = string.Template(src.read_text()).substitute(BLUEMAP_HOST=json.dumps(str(host)), BLUEMAP_PORT=port)
            put(relative.removesuffix(".template"), text.encode())
        elif bluemap_world_missing(server_dir, relative, src.read_text()):
            if (server_dir / relative).exists():
                (server_dir / relative).unlink()
                wrote.append(relative)
        else:
            put(relative, src.read_bytes())
    return wrote


def main() -> None:
    server_dir = Path(sys.argv[1] if len(sys.argv) > 1 else HERE).resolve()
    wrote = setup(server_dir, site_env.load())
    print(f"setup: {server_dir}: " + (", ".join(wrote) if wrote else "up to date"))


if __name__ == "__main__":
    main()
