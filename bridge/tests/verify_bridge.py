"""Live visual/input smoke check; reports observations, not game-state claims."""
from __future__ import annotations
import argparse, hashlib, json, time
from pathlib import Path
from minecraft_control.bridge import BridgeClient

def capture(client, label, out):
    start = time.perf_counter()
    frame = client.frame()
    elapsed = time.perf_counter() - start
    if not frame.data:
        raise RuntimeError(f"{label}: empty frame")
    digest = hashlib.sha256(frame.data).hexdigest()
    (out / f"{label}.jpg").write_bytes(frame.data)
    return {"label": label, "bytes": len(frame.data), "sha256": digest, "latency_seconds": elapsed, "metadata": {"content_type": frame.metadata.content_type, "width": frame.metadata.width, "height": frame.metadata.height}}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8766")
    parser.add_argument("--token")
    parser.add_argument("--output", type=Path, default=Path("bridge-verify-frames"))
    args = parser.parse_args()
    client = BridgeClient(args.url, token=args.token)
    args.output.mkdir(parents=True, exist_ok=True)
    print("health:", json.dumps(client.health()))
    client.reset_stats()
    reports = [capture(client, "initial", args.output)]
    client.input(look={"yaw_deg": 30.0, "pitch_deg": 0.0})
    time.sleep(1.5)
    reports.append(capture(client, "after-look", args.output))
    # Send movement for a bounded interval. A changed screenshot/hash is not proof of movement.
    client.input(hold=["forward"])
    time.sleep(1.0)
    client.input(release=["forward"])
    reports.append(capture(client, "after-movement-interval", args.output))
    client.input(tap=["inventory"])
    time.sleep(1.5)
    reports.append(capture(client, "inventory-open-attempt", args.output))
    client.input(tap=["close_screen"])
    time.sleep(1.5)
    reports.append(capture(client, "inventory-close-attempt", args.output))
    client.input(release_all=True)
    stats = client.stats()
    print(json.dumps({"frames": reports, "stats": stats}, indent=2))

if __name__ == "__main__":
    main()
