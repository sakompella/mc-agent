#!/usr/bin/env python3
"""Create the three client instances (mods, config, options.txt). Never launches anything.

With --instance it builds just that one, and --dest, --port and --token-file place it somewhere else with its own
bridge port and token file (client/linux/run.sh does this for each set).

Downloads each mod into client/_mods_cache, checks its sha512, then copies it into
client/<instance>/mods. The pack configs come from the Simply Optimized & Up to Date
1.21.11 mrpack in _research/tmp (skipped if the file is missing).
"""
import argparse, hashlib, json, shutil, urllib.request, zipfile
from pathlib import Path

CLIENT = Path(__file__).resolve().parent
ROOT = CLIENT.parent
CACHE = CLIENT / "_mods_cache"
BRIDGE_JAR = ROOT / "mod/build/libs/lamo-0.1.0.jar"
MRPACK = ROOT / "_research/tmp/simply-optimized-up-to-date-1.21.11.mrpack"

MODS = json.loads((CLIENT / "mods.json").read_text())
INSTANCES = {
    "sodium-min": (8766, ["sodium", "lithium", "kotlin", "spark", "fabric-api"]),
    "vulkan-min": (8767, ["vulkan", "lithium", "kotlin", "spark", "fabric-api"]),
    "sodium-full": (8768, [
        "sodium", "lithium", "kotlin", "spark", "fabric-api", "cloth", "ferrite", "if", "ec", "mc", "sl",
        "krypton", "c2me", "modernfix", "badopt", "zfn", "bbe",
    ]),
}
# pack configs that match a mod in sodium-full (c2me.toml skipped: pack targets c2me 0.3.7, we use 0.4.0-alpha)
PACK_CONFIGS = [
    "badoptimizations.txt", "entityculling.json", "ferritecore.mixin.properties",
    "immediatelyfast.json", "lithium.properties", "modernfix-mixins.properties",
    "moreculling.toml", "sodium-options.json",
]
OPTIONS = (CLIENT / "options.template.txt").read_text()


def fetch(mod: dict) -> Path:
    path = CACHE / mod["file"]
    if not path.exists():
        CACHE.mkdir(exist_ok=True)
        req = urllib.request.Request(mod["url"], headers={"User-Agent": "clef-minecraft/0.1"})
        path.write_bytes(urllib.request.urlopen(req).read())
    actual = hashlib.sha512(path.read_bytes()).hexdigest()
    if actual != mod["sha512"]:
        raise SystemExit(f"sha512 mismatch for {mod['file']}")
    return path


def build(name: str, port: int, mod_keys: list[str], *, dest: Path | None = None, token_file: Path | None = None) -> None:
    inst = dest or CLIENT / name
    mods_dir, cfg = inst / "mods", inst / "config"
    shutil.rmtree(mods_dir, ignore_errors=True)
    mods_dir.mkdir(parents=True)
    cfg.mkdir(exist_ok=True)
    for key in mod_keys:
        shutil.copy(fetch(MODS[key]), mods_dir)
    shutil.copy(BRIDGE_JAR, mods_dir)
    (inst / "options.txt").write_text(OPTIONS)
    bridge_config = {
        "port": port,
        "token_file": str(token_file or ROOT / "run/bridge-token"),
        "allow": ["127.0.0.0/8", "::1"],
    }
    (cfg / "lamo.json").write_text(json.dumps(bridge_config, indent=2) + "\n")
    if name == "sodium-full" and MRPACK.exists():
        with zipfile.ZipFile(MRPACK) as z:
            for conf in PACK_CONFIGS:
                (cfg / conf).write_bytes(z.read(f"overrides/config/{conf}"))


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0] + " Rewrites each instance's mods/, config/lamo.json and options.txt.")
    parser.add_argument("--instance", choices=INSTANCES, help="build only this instance")
    parser.add_argument("--dest", type=Path, help="build it here instead of client/<instance>")
    parser.add_argument("--port", type=int, help="its bridge port instead of the table's")
    parser.add_argument("--token-file", type=Path, help="its bridge token file instead of run/bridge-token")
    args = parser.parse_args(argv)
    if args.instance is None:
        if any(option is not None for option in (args.dest, args.port, args.token_file)):
            parser.error("--dest, --port and --token-file need --instance")
        for name, (port, keys) in INSTANCES.items():
            build(name, port, keys)
            print("built", name)
        return
    port, keys = INSTANCES[args.instance]
    build(args.instance, args.port or port, keys, dest=args.dest, token_file=args.token_file)
    print("built", args.instance)


if __name__ == "__main__":
    main()
