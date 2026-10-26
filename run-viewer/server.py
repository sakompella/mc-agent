"""Serves the run viewer: one page per programming-agent run, read from its records, live runs included (README.md)."""

import argparse
import contextlib
import functools
import json
import re
import subprocess
import sys
import tempfile
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

import live
import papercuts
import records
import summaries
import tracks

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
sys.path.insert(0, str(REPO / "tools"))
import site_env  # noqa: E402

PAGES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/heatmap": ("heatmap.html", "text/html; charset=utf-8"),
    "/papercuts": ("papercuts.html", "text/html; charset=utf-8"),
}
SCRIPT_ENTRIES = ("app/entry.ts", "heatmap.ts", "papercuts.ts")
MAX_DECISION_BYTES = 16_000
RUN_PATH = re.compile(r"^/api/runs/([^/]+)$")
SUMMARIES_PATH = re.compile(r"^/api/runs/([^/]+)/summaries$")
FRAME_PATH = re.compile(r"^/api/runs/([^/]+)/frames/([0-9a-f]{64})$")
CLIENT_FRAME_PATH = re.compile(r"^/api/runs/([^/]+)/client-frames/([0-9]+\.jpg)$")
LIVE_PATH = re.compile(r"^/api/sets/([^/]+)/live$")
MAP_PATH = re.compile(r"^/api/sets/([^/]+)/map/(settings\.json|tiles/1/x-?[0-9]+/z-?[0-9]+\.png)$")
MAP = "arena"  # the one map each set's BlueMap renders (server/plugin-config/BlueMap/maps/arena.conf)
LIVE_BOUNDARY = "frame"


@functools.cache
def scripts() -> dict[str, bytes]:
    """The pages' scripts by URL path, bundled from src/ with `bun build` once per process. Nothing built is written to the repo."""
    with tempfile.TemporaryDirectory() as out:
        entries = [str(HERE / "src" / entry) for entry in SCRIPT_ENTRIES]
        built = subprocess.run(["bun", "build", "--target=browser", f"--outdir={out}", *entries], capture_output=True, text=True)
        if built.returncode != 0:
            raise RuntimeError(f"bun build failed:\n{built.stdout}{built.stderr}")
        return {f"/{path.name}": path.read_bytes() for path in Path(out).rglob("*.js")}


def set_bridges() -> dict[str, live.Bridge]:
    sets = map(site_env.named, site_env.names())
    return {s.name: live.Bridge(s.bridge_url, s.bridge_token_file) for s in sets}


def set_maps() -> dict[str, Path]:
    """Each set's BlueMap map directory, for the sets whose server runs on this host (no MC_SERVER_SSH). The viewer only reads it."""
    maps = {}
    for name in site_env.names():
        settings = site_env.named(name).settings
        if not settings.get("MC_SERVER_SSH"):
            maps[name] = Path(settings.get("MC_SERVER_DIR") or REPO) / "server" / "bluemap" / "web" / "maps" / MAP
    return maps


def map_file(root: Path, relative: str) -> bytes | None:
    """A file of a set's map, or None. A symlink anywhere below the map's directory is refused, so no file outside it is served."""
    path = root
    for part in relative.split("/"):
        path = path / part
        if path.is_symlink():
            return None
    return path.read_bytes() if path.is_file() and path.resolve().is_relative_to(root.resolve()) else None


def handler(
    runs_root: Path, evals_root: Path, feeds: live.Feeds, summarizer: summaries.Summarizer, decisions: papercuts.Decisions, maps: dict[str, Path]
) -> type[BaseHTTPRequestHandler]:
    def run_dirs(run_id: str) -> tuple[Path, Path] | None:
        run_dir = runs_root / run_id
        if run_id in {".", ".."} or "/" in run_id or not records.is_run(run_dir):
            return None
        return run_dir, evals_root / run_id

    class Handler(BaseHTTPRequestHandler):
        def send(self, status: HTTPStatus, body: bytes, content_type: str, headers: dict[str, str] | None = None) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def json(self, value: object, headers: dict[str, str] | None = None) -> None:
            self.send(HTTPStatus.OK, json.dumps(value).encode(), "application/json", headers)

        def stream(self, feed: live.Feed) -> None:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", f"multipart/x-mixed-replace; boundary={LIVE_BOUNDARY}")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with contextlib.closing(feed.watch()) as frames, contextlib.suppress(BrokenPipeError, ConnectionResetError):
                for jpeg in frames:
                    self.wfile.write(f"--{LIVE_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: {len(jpeg)}\r\n\r\n".encode() + jpeg + b"\r\n")
                    self.wfile.flush()

        def do_GET(self) -> None:
            url = urlsplit(self.path)
            path = unquote(url.path)
            if path in PAGES:
                name, content_type = PAGES[path]
                self.send(HTTPStatus.OK, (HERE / name).read_bytes(), content_type, {"Cache-Control": "no-cache"})
            elif path == "/api/runs":
                self.json(records.list_runs(runs_root, evals_root))
            elif path == "/api/papercuts":
                self.json(papercuts.items(runs_root, decisions, dict(parse_qsl(url.query)).get("run")), {"Cache-Control": "no-cache"})
            elif path == "/api/heatmap":
                try:
                    filters = tracks.Filters.parse(dict(parse_qsl(url.query)))
                except ValueError as error:
                    self.send(HTTPStatus.BAD_REQUEST, str(error).encode(), "text/plain")
                    return
                self.json(tracks.heatmap(evals_root, filters, lambda run_id: records.is_run(runs_root / run_id)))
            elif path == "/api/sets":
                self.json(feeds.names())
            elif (match := LIVE_PATH.match(path)) and (feed := feeds.get(match[1])):
                self.stream(feed)
            elif (match := MAP_PATH.match(path)) and match[1] in maps and (body := map_file(maps[match[1]], match[2])) is not None:
                self.send(HTTPStatus.OK, body, "application/json" if match[2].endswith(".json") else "image/png", {"Cache-Control": "no-cache"})
            elif (match := FRAME_PATH.match(path)) and (dirs := run_dirs(match[1])):
                found = records.image(dirs[0] / "records", match[2])
                if found is None:
                    self.send(HTTPStatus.NOT_FOUND, b"no such frame", "text/plain")
                else:
                    self.send(HTTPStatus.OK, found[0], found[1], {"Cache-Control": "public, max-age=31536000, immutable"})
            elif (match := CLIENT_FRAME_PATH.match(path)) and (dirs := run_dirs(match[1])):
                jpeg = records.client_frame(dirs[1], match[2])
                if jpeg is None:
                    self.send(HTTPStatus.NOT_FOUND, b"no such client frame", "text/plain")
                else:
                    self.send(HTTPStatus.OK, jpeg, "image/jpeg", {"Cache-Control": "public, max-age=31536000, immutable"})
            elif (match := SUMMARIES_PATH.match(path)) and (dirs := run_dirs(match[1])):
                self.json(summarizer.view(records.read_run(*dirs)), {"Cache-Control": "no-cache"})
            elif (match := RUN_PATH.match(path)) and (dirs := run_dirs(match[1])):
                tag = f'"{records.version(*dirs)}"'
                if self.headers.get("If-None-Match") == tag:
                    self.send(HTTPStatus.NOT_MODIFIED, b"", "application/json", {"ETag": tag})
                else:
                    self.json(records.read_run(*dirs), {"ETag": tag, "Cache-Control": "no-cache"})
            elif path in scripts():
                self.send(HTTPStatus.OK, scripts()[path], "text/javascript; charset=utf-8", {"Cache-Control": "no-cache"})
            else:
                self.send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")

        def do_POST(self) -> None:
            if unquote(urlsplit(self.path).path) != "/api/papercuts/decisions":
                self.send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
                return
            sender = urlsplit(self.headers.get("Origin") or self.headers.get("Referer") or "").netloc
            if not sender or sender != self.headers.get("Host"):
                self.send(HTTPStatus.FORBIDDEN, b"decisions come from the viewer's own page", "text/plain")
                return
            if self.headers.get_content_type() != "application/json":
                self.send(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, b"send application/json", "text/plain")
                return
            length = self.headers.get("Content-Length") or ""
            if not (length.isascii() and length.isdigit()):
                self.send(HTTPStatus.BAD_REQUEST, b"a decision has a Content-Length", "text/plain")
                return
            size = int(length)
            if size > MAX_DECISION_BYTES:
                self.send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, b"decision too large", "text/plain")
                return
            try:
                known = {item["id"] for item in papercuts.items(runs_root, decisions)}
                self.json(decisions.append(json.loads(self.rfile.read(size)), known))
            except ValueError as error:
                self.send(HTTPStatus.BAD_REQUEST, str(error).encode(), "text/plain")

        def log_message(self, format: str, *args: object) -> None:
            pass

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", action="append", required=True, help="an address to listen on; repeat for more")
    parser.add_argument("--port", type=int, default=8771)
    parser.add_argument("--runs-root", type=Path, default=REPO / "logs" / "programming-runs")
    parser.add_argument("--evals-root", type=Path, default=REPO / "logs" / "runs")
    parser.add_argument("--decisions", type=Path, default=REPO / "logs" / "papercuts" / "decisions.jsonl", help="the papercut decision log; the viewer appends to it")
    parser.add_argument("--summaries-root", type=Path, default=REPO / "logs" / "run-summaries", help="where each run's summaries are cached")
    parser.add_argument("--summary-tokens", type=int, default=400_000, help="the most tokens a run's summaries may take")
    parser.add_argument("--env-file", type=Path, default=REPO / ".env", help="the file with OPENAI_BASE_URL and OPENAI_API_KEY, the endpoint summaries ask")
    parser.add_argument("--no-summaries", action="store_true")
    args = parser.parse_args()
    scripts()
    feeds = live.Feeds(set_bridges)
    endpoint = site_env.load(args.env_file)
    ask = None if args.no_summaries or not endpoint.get("OPENAI_BASE_URL") else summaries.openai_responses(endpoint["OPENAI_BASE_URL"], endpoint.get("OPENAI_API_KEY", ""))
    summarizer = summaries.Summarizer(args.summaries_root, ask, args.summary_tokens)
    servers = [ThreadingHTTPServer((host, args.port), handler(args.runs_root, args.evals_root, feeds, summarizer, papercuts.Decisions(args.decisions), set_maps())) for host in args.host]
    for server in servers:
        print(f"run viewer on http://{server.server_address[0]}:{server.server_address[1]}/", flush=True)
    threads = [threading.Thread(target=server.serve_forever) for server in servers]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()


if __name__ == "__main__":
    main()
