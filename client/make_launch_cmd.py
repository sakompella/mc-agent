#!/usr/bin/env python3
"""Build the java command line for a client instance from the installed version JSONs.

Usage: make_launch_cmd.py            -> writes launch_cmd.txt (template, <WORK_DIR> and <SERVER> placeholders)
       make_launch_cmd.py INSTANCE   -> prints the command for client/INSTANCE (shell-quoted)

The server to quick-play into is MC_SERVER_HOST:MC_SERVER_PORT from run/site.env (default 127.0.0.1:25565).
"""
from __future__ import annotations

import json, shlex, sys
from pathlib import Path

CLIENT = Path(__file__).resolve().parent
sys.path.insert(0, str(CLIENT.parent / "bench"))
import site_env  # noqa: E402

MAIN = CLIENT / "main"
JAVA = Path.home() / "Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home/bin/java"
VERSION = "fabric-1.21.11-0.19.5"
OS, ARCH = "osx", "arm64"
EXTRA_JVM = [
    "-Xms512M",
    "-Xmx5G",
    f"-Xlog:gc*:file={CLIENT.parent}/run/logs/client-gc.log:time,uptime,level,tags:filecount=3,filesize=10m",
]


def load(version: str) -> dict:
    return json.loads((MAIN / "versions" / version / f"{version}.json").read_text())


def rules_allow(rules: list[dict] | None, features: dict[str, bool]) -> bool:
    if not rules:
        return True
    allowed = False
    for rule in rules:
        os_rule, feat = rule.get("os", {}), rule.get("features", {})
        matches = (
            os_rule.get("name", OS) == OS
            and os_rule.get("arch", ARCH) == ARCH
            and all(features.get(k, False) == v for k, v in feat.items())
        )
        if matches:
            allowed = rule["action"] == "allow"
    return allowed


def flatten(args: list, features: dict[str, bool]) -> list[str]:
    out: list[str] = []
    for arg in args:
        if isinstance(arg, str):
            out.append(arg)
        elif rules_allow(arg.get("rules"), features):
            v = arg["value"]
            out.extend([v] if isinstance(v, str) else v)
    return out


def library_paths(libs: list[dict]) -> list[Path]:
    paths = []
    for lib in libs:
        if not rules_allow(lib.get("rules"), {}):
            continue
        art = lib.get("downloads", {}).get("artifact")
        if art:
            paths.append(MAIN / "libraries" / art["path"])
        else:  # Fabric libs: maven coordinates only
            group, name, ver = lib["name"].split(":")
            paths.append(MAIN / "libraries" / group.replace(".", "/") / name / ver / f"{name}-{ver}.jar")
    return paths


def build(
    work_dir: str, server: str | None = None, *,
    username: str | None = None, gc_log: Path | None = None,
) -> list[str]:
    child, parent = load(VERSION), load(child_parent := "1.21.11")
    features = {"is_quick_play_multiplayer": True, "has_custom_resolution": True}
    classpath = library_paths(parent["libraries"]) + library_paths(child["libraries"])
    classpath.append(MAIN / "versions" / VERSION / f"{VERSION}.jar")  # portablemc stores the client jar here
    log_cfg = MAIN / "assets/log_configs" / parent["logging"]["client"]["file"]["id"]
    subst = {
        "natives_directory": str(MAIN / "bin" / VERSION),
        "launcher_name": "clef", "launcher_version": "0.1",
        "classpath": ":".join(map(str, classpath)),
        "auth_player_name": username or (CLIENT / "player_name.txt").read_text().strip(), "version_name": VERSION,
        "game_directory": work_dir, "assets_root": str(MAIN / "assets"),
        "assets_index_name": parent["assetIndex"]["id"],
        "auth_uuid": "00000000-0000-0000-0000-000000000000", "auth_access_token": "0",
        "clientid": "", "auth_xuid": "", "version_type": "release",
        "resolution_width": "854", "resolution_height": "480",
        "quickPlayMultiplayer": server or "{}:{}".format(*site_env.server_address()), "path": str(log_cfg),
    }
    jvm = flatten(parent["arguments"]["jvm"] + child["arguments"]["jvm"], features)
    jvm.append(f"-Dlog4j.configurationFile={log_cfg}")
    game = flatten(parent["arguments"]["game"] + child["arguments"]["game"], features)
    extra_jvm = list(EXTRA_JVM)
    if gc_log is not None:
        extra_jvm[-1] = f"-Xlog:gc*:file={gc_log}:time,uptime,level,tags:filecount=3,filesize=10m"
    cmd = [str(JAVA), *extra_jvm, *jvm, child["mainClass"], *game]
    return [_fill(a, subst) for a in cmd]


def _fill(arg: str, subst: dict[str, str]) -> str:
    for k, v in subst.items():
        arg = arg.replace("${" + k + "}", v)
    return arg


if __name__ == "__main__":
    if len(sys.argv) > 1:
        print(shlex.join(build(str(CLIENT / sys.argv[1]))))
    else:
        tpl = shlex.join(build("<WORK_DIR>", "<SERVER>")).replace("'<WORK_DIR>'", "<WORK_DIR>").replace("'<SERVER>'", "<SERVER>")
        (CLIENT / "launch_cmd.txt").write_text(tpl + "\n")
        print(tpl)
