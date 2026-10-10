"""Packs old run directories into one `<run-id>.tar.zst` each, and unpacks them again.

    python tools/logs_archive.py pack [--days 7] [--level 19] [--dry-run] [--keep-originals]
    python tools/logs_archive.py extract <run-id>

`pack` is safe to run again and again (by hand or from cron). It packs a run directory only when all of these hold:

- its manifest says `finished`, and its SQLite store, if it had one, was exported to text and deleted (a running, interrupted,
  stopped or unexported run is never touched),
- it ended more than `--days` ago,
- no archive of that name exists yet.

The archive is zstd at a high level with long-distance matching. It is read back and every file is compared by sha256 with the
original before the directory is removed, and the index line gets `archived`. PNG frames are stored as they are: zstd does not
change what is already compressed, and nothing here re-encodes an image.

`extract` unpacks a run next to its archive and leaves a `.extracted` marker, so the next `pack` does not pack it again at once.
After `--days` more days `pack` removes the extracted copy, if it still matches the archive.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import shutil
import sys
import tarfile
import time
from compression import zstd
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import runlog  # noqa: E402

ARCHIVE_SUFFIX = ".tar.zst"
MARKER = ".extracted"
FINAL_OUTCOMES = ("reached", "time", "steps", "stopped")
DEFAULT_DAYS = 7
DEFAULT_LEVEL = 19
WINDOW_LOG = 27
FRAME_SUFFIXES = (".png", ".jpg")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def files_of(run_dir: Path) -> list[Path]:
    """Every file of the run directory, text first and image frames last, so the size of each part can be told apart."""
    files = [p for p in run_dir.rglob("*") if p.is_file() and p.name != MARKER]
    return sorted(
        files,
        key=lambda p: (p.suffix in FRAME_SUFFIXES, p.relative_to(run_dir).as_posix()),
    )


def manifest_of(run_dir: Path) -> dict | None:
    file = run_dir / "manifest.json"
    try:
        return json.loads(file.read_text())
    except (OSError, json.JSONDecodeError):
        return None


def ended_at(run_dir: Path, manifest: dict) -> datetime | None:
    """When the run counts as old from: its end, or the time it was extracted if that is later."""
    try:
        ended = datetime.fromisoformat(manifest["ended_at"])
    except (KeyError, TypeError, ValueError):
        return None
    marker = run_dir / MARKER
    return (
        max(ended, datetime.fromtimestamp(marker.stat().st_mtime))
        if marker.exists()
        else ended
    )


def packable(manifest: dict) -> bool:
    """Finished with a final outcome, and no store left that a resume would need."""
    if (
        manifest.get("status") != "finished"
        or manifest.get("outcome") not in FINAL_OUTCOMES
    ):
        return False
    has_store = bool(manifest.get("store") or manifest.get("original_store"))
    return not has_store or manifest.get("store_deleted") is True


def write_archive(run_dir: Path, target: Path, level: int) -> dict:
    """Writes the archive to `target` and returns the sizes of the text part and the frames part. The tar holds `<run-id>/<file>`."""
    options = {
        zstd.CompressionParameter.compression_level: level,
        zstd.CompressionParameter.enable_long_distance_matching: 1,
        zstd.CompressionParameter.window_log: WINDOW_LOG,
    }
    sizes = {"text_in": 0, "frames_in": 0}
    text_out = None
    with (
        target.open("wb") as raw,
        zstd.ZstdFile(raw, "wb", options=options) as compressed,
        tarfile.open(fileobj=compressed, mode="w|") as tar,
    ):
        for path in files_of(run_dir):
            is_frame = path.suffix in FRAME_SUFFIXES
            if is_frame and text_out is None:
                compressed.flush()
                text_out = raw.tell()
            sizes["frames_in" if is_frame else "text_in"] += path.stat().st_size
            tar.add(
                path,
                arcname=f"{run_dir.name}/{path.relative_to(run_dir).as_posix()}",
                recursive=False,
            )
    total = target.stat().st_size
    text_out = total if text_out is None else text_out
    return {
        **sizes,
        "text_out": text_out,
        "frames_out": total - text_out,
        "archive_bytes": total,
    }


def archive_hashes(archive: Path, run_id: str) -> dict[str, str]:
    """sha256 of every regular file in the archive, by path relative to the run directory. Reads the whole archive."""
    found: dict[str, str] = {}
    with (
        zstd.ZstdFile(archive, "rb") as compressed,
        tarfile.open(fileobj=compressed, mode="r|") as tar,
    ):
        for member in tar:
            if not member.isfile():
                raise ValueError(f"{member.name}: not a regular file")
            relative = Path(member.name).relative_to(run_id).as_posix()
            data = tar.extractfile(member)
            digest = hashlib.sha256()
            for chunk in iter(lambda: data.read(1 << 20), b""):
                digest.update(chunk)
            found[relative] = digest.hexdigest()
    return found


def directory_hashes(run_dir: Path) -> dict[str, str]:
    return {p.relative_to(run_dir).as_posix(): sha256_of(p) for p in files_of(run_dir)}


def matches(archive: Path, run_dir: Path) -> bool:
    return archive_hashes(archive, run_dir.name) == directory_hashes(run_dir)


def mark_archived(runs_dir: Path, run_dir: Path, manifest: dict, archive: Path) -> None:
    entry = runlog.entry_from_manifest(manifest, runlog.dir_bytes(run_dir))
    runlog.upsert_index(
        runs_dir / runlog.INDEX_NAME,
        {**entry, "archived": archive.name, "archive_bytes": archive.stat().st_size},
    )


def pack_one(
    runs_dir: Path, run_dir: Path, manifest: dict, level: int, keep: bool
) -> dict:
    archive = runs_dir / f"{run_dir.name}{ARCHIVE_SUFFIX}"
    partial = archive.with_name(archive.name + ".tmp")
    sizes = write_archive(run_dir, partial, level)
    if not matches(partial, run_dir):
        partial.unlink()
        return {
            "run_id": run_dir.name,
            "failed": "the archive does not match the run directory, nothing was removed",
        }
    partial.rename(archive)
    mark_archived(runs_dir, run_dir, manifest, archive)
    if not keep:
        shutil.rmtree(run_dir)
    return {"run_id": run_dir.name, "packed": True, "removed_dir": not keep, **sizes}


def finish_extracted(
    runs_dir: Path, run_dir: Path, archive: Path, old_enough: bool
) -> dict | None:
    """A directory next to its archive is either an interrupted pack or an extracted copy. Both end in the directory being removed."""
    if (run_dir / MARKER).exists() and not old_enough:
        return {
            "run_id": run_dir.name,
            "skipped": "extracted copy, not old enough to remove",
        }
    if not matches(archive, run_dir):
        return {
            "run_id": run_dir.name,
            "skipped": "differs from its archive, both kept",
        }
    manifest = manifest_of(run_dir)
    if manifest is not None:
        mark_archived(runs_dir, run_dir, manifest, archive)
    shutil.rmtree(run_dir)
    return {"run_id": run_dir.name, "removed_dir": True}


def pack(
    runs_dir: Path, days: float, level: int, dry_run: bool, keep: bool
) -> list[dict]:
    cutoff = datetime.now() - timedelta(days=days)
    reports = []
    for run_dir in sorted(p for p in runs_dir.iterdir() if p.is_dir()):
        manifest = manifest_of(run_dir)
        if manifest is None or not packable(manifest):
            continue
        ended = ended_at(run_dir, manifest)
        if ended is None or ended > cutoff:
            continue
        archive = runs_dir / f"{run_dir.name}{ARCHIVE_SUFFIX}"
        if dry_run:
            reports.append(
                {
                    "run_id": run_dir.name,
                    "would": "finish" if archive.exists() else "pack",
                }
            )
        elif archive.exists():
            reports.append(
                finish_extracted(runs_dir, run_dir, archive, old_enough=True)
            )
        else:
            reports.append(pack_one(runs_dir, run_dir, manifest, level, keep))
    return [r for r in reports if r]


def extract(runs_dir: Path, run_id: str) -> Path:
    archive = runs_dir / f"{run_id}{ARCHIVE_SUFFIX}"
    target = runs_dir / run_id
    if not archive.exists():
        raise SystemExit(f"no archive {archive}")
    if target.exists():
        raise SystemExit(f"{target} exists already")
    with (
        zstd.ZstdFile(archive, "rb") as compressed,
        tarfile.open(fileobj=io.BufferedReader(compressed), mode="r|") as tar,
    ):
        tar.extractall(runs_dir, filter="data")
    (target / MARKER).write_text(f"{time.time()}\n")
    return target


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--runs-dir", type=Path, default=runlog.RUNS_DIR)
    sub = parser.add_subparsers(dest="command", required=True)
    packer = sub.add_parser("pack")
    packer.add_argument(
        "--days",
        type=float,
        default=DEFAULT_DAYS,
        help="runs that ended less than this many days ago stay as directories",
    )
    packer.add_argument("--level", type=int, default=DEFAULT_LEVEL)
    packer.add_argument("--dry-run", action="store_true")
    packer.add_argument(
        "--keep-originals",
        action="store_true",
        help="do not remove the directory after the archive is verified",
    )
    extractor = sub.add_parser("extract")
    extractor.add_argument("run_id")
    args = parser.parse_args()
    if args.command == "extract":
        print(extract(args.runs_dir, args.run_id))
        return
    reports = pack(
        args.runs_dir, args.days, args.level, args.dry_run, args.keep_originals
    )
    for report in reports:
        print(json.dumps(report))
    print(f"{len(reports)} runs handled, {sum('failed' in r for r in reports)} failed")
    sys.exit(1 if any("failed" in r for r in reports) else 0)


if __name__ == "__main__":
    main()
