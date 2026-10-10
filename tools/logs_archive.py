"""Turns finished runs into text, then packs old run directories into one `<run-id>.tar.zst` each, and unpacks them again.

    python tools/logs_archive.py pack [--days 7] [--level 19] [--dry-run] [--keep-originals]
    python tools/logs_archive.py extract <run-id>

`pack` is safe to run again and again (by hand or from cron). It does two things to a run whose manifest says `finished`. A
running run, and any run that never wrote `finished` (a killed one), is never touched.

1. Export. A run directory with a `session.sqlite` (the async agent's store) gets `session.jsonl`: a schema line, then one line per
   row of every table. A base64 PNG inside a row becomes a reference to `frames/<sha256[:16]>.png`, the file the recorder already
   saved (or one written now). The text is read back, rebuilt, and compared with the database row by row. Only then is the
   manifest given a `session_export` check and the `.sqlite` (with its `-wal` and `-shm`) deleted. This happens once the run has
   been quiet for `--grace-minutes`, whatever its age.
2. Pack. When the run ended more than `--days` ago, has no store left, and has no archive yet, the directory becomes an archive.

Old-style runs (the goal-first harness) had their store exported by the harness and say `store_deleted`. They skip the export.

The archive is zstd at a high level with long-distance matching. It is read back and every file is compared by sha256 with the
original before the directory is removed, and the index line gets `archived`. PNG frames are stored as they are: zstd does not
change what is already compressed, and nothing here re-encodes an image.

`extract` unpacks a run next to its archive and leaves a `.extracted` marker, so the next `pack` does not pack it again at once.
After `--days` more days `pack` removes the extracted copy, if it still matches the archive.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import sys
import tarfile
import time
from contextlib import closing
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
SESSION_DB = "session.sqlite"
SESSION_TEXT = "session.jsonl"
DEFAULT_GRACE_MINUTES = 10
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
BASE64_RUN = re.compile(r"[A-Za-z0-9+/]{1000,}={0,2}")
FRAME_REF = re.compile(r"@@frame:([0-9a-f]{64})@@")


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
    if (
        ended.tzinfo is not None
    ):  # the async agent writes UTC with a Z, the old harness local time
        ended = ended.astimezone().replace(tzinfo=None)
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


def frame_path(run_dir: Path, sha256: str) -> Path:
    return run_dir / "frames" / f"{sha256[:16]}.png"


def extract_frames(run_dir: Path, text: str) -> str:
    """Replaces each base64 PNG in `text` by `@@frame:<sha256>@@` and makes sure its file exists. Other long runs stay inline."""

    def swap(match: re.Match[str]) -> str:
        run = match.group(0)
        data = base64.b64decode(run, validate=True) if len(run) % 4 == 0 else b""
        if not data.startswith(PNG_MAGIC) or base64.b64encode(data).decode() != run:
            return run
        sha256 = hashlib.sha256(data).hexdigest()
        path = frame_path(run_dir, sha256)
        if not path.exists():
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(data)
        return f"@@frame:{sha256}@@"

    return BASE64_RUN.sub(swap, text)


def restore_frames(run_dir: Path, text: str) -> str:
    def swap(match: re.Match[str]) -> str:
        data = frame_path(run_dir, match.group(1)).read_bytes()
        if hashlib.sha256(data).hexdigest() != match.group(1):
            raise ValueError(f"frame {match.group(1)} differs from its file")
        return base64.b64encode(data).decode()

    return FRAME_REF.sub(swap, text)


def encode_value(run_dir: Path, value: object) -> object:
    if isinstance(value, bytes):
        return {"$blob": base64.b64encode(value).decode()}
    if isinstance(value, str):
        return extract_frames(run_dir, value)
    return value


def decode_value(run_dir: Path, value: str | dict[str, str] | float | None) -> object:
    if isinstance(value, dict):
        return base64.b64decode(value["$blob"])
    if isinstance(value, str):
        return restore_frames(run_dir, value)
    return value


def open_readonly(db: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True)


def table_names(conn: sqlite3.Connection) -> list[str]:
    return [
        name
        for (name,) in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
    ]


def database_rows(conn: sqlite3.Connection, table: str) -> list[tuple]:
    return conn.execute(f'SELECT * FROM "{table}" ORDER BY rowid').fetchall()


def jsonl_line(obj: object) -> str:
    return json.dumps(obj, separators=(",", ":")) + "\n"


def write_session_text(db: Path, run_dir: Path, target: Path) -> dict[str, int]:
    """Writes the schema and every row of `db` to `target`. Returns the row count of each table."""
    counts: dict[str, int] = {}
    with closing(open_readonly(db)) as conn, target.open("w") as out:
        conn.execute("BEGIN")
        schema = [
            sql
            for (sql,) in conn.execute(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid"
            )
        ]
        out.write(jsonl_line({"schema": schema}))
        for table in table_names(conn):
            columns = [row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')]
            rows = database_rows(conn, table)
            counts[table] = len(rows)
            for row in rows:
                values = [encode_value(run_dir, v) for v in row]
                out.write(
                    jsonl_line({"table": table, "row": dict(zip(columns, values))})
                )
        out.flush()
        os.fsync(out.fileno())
    return counts


def read_session_text(source: Path, run_dir: Path) -> dict[str, list[tuple]]:
    """Rebuilds the rows of every table from the text and the frame files."""
    rows: dict[str, list[tuple]] = {}
    for line in source.read_text().splitlines():
        record = json.loads(line)
        if "table" in record:
            values = tuple(decode_value(run_dir, v) for v in record["row"].values())
            rows.setdefault(record["table"], []).append(values)
    return rows


def session_matches(db: Path, source: Path, run_dir: Path) -> bool:
    """True when the text rebuilds every table of the database exactly, empty tables included."""
    rebuilt = read_session_text(source, run_dir)
    with closing(open_readonly(db)) as conn:
        if conn.execute("PRAGMA quick_check").fetchone() != ("ok",):
            return False
        return all(
            database_rows(conn, table) == rebuilt.get(table, [])
            for table in table_names(conn)
        )


def write_manifest(run_dir: Path, manifest: dict) -> None:
    partial = run_dir / "manifest.json.tmp"
    partial.write_text(json.dumps(manifest, indent=2) + "\n")
    partial.rename(run_dir / "manifest.json")


def session_ready(run_dir: Path, manifest: dict, grace: timedelta) -> bool:
    """A finished run whose store was written to nothing for `grace`, so no process still holds it."""
    db = run_dir / SESSION_DB
    ended = ended_at(run_dir, manifest)
    if manifest.get("status") != "finished" or ended is None or not db.exists():
        return False
    newest = max(
        p.stat().st_mtime for p in run_dir.glob(f"{SESSION_DB}*") if p.is_file()
    )
    return (
        datetime.now() - ended > grace and time.time() - newest > grace.total_seconds()
    )


def export_session(run_dir: Path, manifest: dict) -> dict:
    """session.sqlite to session.jsonl, checked against the database, and only then deleted. Leaves the store if the check fails."""
    db = run_dir / SESSION_DB
    target = run_dir / SESSION_TEXT
    partial = target.with_name(target.name + ".tmp")
    try:
        counts = write_session_text(db, run_dir, partial)
        partial.rename(target)
        verified = session_matches(db, target, run_dir)
    except (sqlite3.Error, OSError, ValueError, KeyError) as error:
        partial.unlink(missing_ok=True)
        target.unlink(missing_ok=True)
        return {
            "run_id": run_dir.name,
            "failed": f"session export: {error}, the store was kept",
        }
    if not verified:
        target.unlink()
        return {
            "run_id": run_dir.name,
            "failed": "session text differs from the database, the store was kept",
        }
    check = {"file": SESSION_TEXT, "tables": counts, "sha256": sha256_of(target)}
    write_manifest(run_dir, {**manifest, "session_export": check})
    for leftover in run_dir.glob(f"{SESSION_DB}*"):
        leftover.unlink()
    return {
        "run_id": run_dir.name,
        "exported": SESSION_TEXT,
        "rows": sum(counts.values()),
    }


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
    runs_dir: Path,
    days: float,
    level: int,
    dry_run: bool,
    keep: bool,
    grace_minutes: float = DEFAULT_GRACE_MINUTES,
) -> list[dict]:
    cutoff = datetime.now() - timedelta(days=days)
    grace = timedelta(minutes=grace_minutes)
    reports = []
    for run_dir in sorted(p for p in runs_dir.iterdir() if p.is_dir()):
        manifest = manifest_of(run_dir)
        if manifest is None or manifest.get("status") != "finished":
            continue
        pending_export = session_ready(run_dir, manifest, grace)
        if pending_export and not dry_run:
            report = export_session(run_dir, manifest)
            reports.append(report)
            if "failed" in report:
                continue
            manifest = manifest_of(run_dir) or manifest
            pending_export = False
        if (run_dir / SESSION_DB).exists() and not pending_export:
            continue
        if not packable(manifest):
            continue
        ended = ended_at(run_dir, manifest)
        archive = runs_dir / f"{run_dir.name}{ARCHIVE_SUFFIX}"
        old = ended is not None and ended <= cutoff
        if dry_run:
            steps = [
                *(["export session"] if pending_export else []),
                *(["finish" if archive.exists() else "pack"] if old else []),
            ]
            if steps:
                reports.append({"run_id": run_dir.name, "would": " and ".join(steps)})
        elif not old:
            continue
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
    packer.add_argument(
        "--grace-minutes",
        type=float,
        default=DEFAULT_GRACE_MINUTES,
        help="a finished run's session.sqlite is exported only after this long without a write",
    )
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
        args.runs_dir,
        args.days,
        args.level,
        args.dry_run,
        args.keep_originals,
        args.grace_minutes,
    )
    for report in reports:
        print(json.dumps(report))
    print(f"{len(reports)} runs handled, {sum('failed' in r for r in reports)} failed")
    sys.exit(1 if any("failed" in r for r in reports) else 0)


if __name__ == "__main__":
    main()
