# Run viewer

A read-only page per programming-agent run, built from the run's records (`docs/LOGS.md`, "Programming agent runs"). It is for the user; the agent never sees it. A run in progress updates as its records grow; a finished one replays.

- **Frame** (left, large): the image the agent's model was last shown (a `read` of an image file, or an image sent with `ai.generate` from code (`llm.generate` in older runs)), captioned "seen by the agent". Between looks, the newest frame the broker observed, captioned as not shown to the model, with the last look in the corner. Before the first look it says when the first look comes.
- **Evaluator** (under the frame, purple, dashed, `EVAL ONLY`): the evaluator's task, set, deaths, when the player left the region and any pause, from `logs/runs/<run id>/result.json`. **client screen** switches the frame to the hidden client's own screen as the evaluator recorded it, about once a second (`client-frames/` in `docs/LOGS.md`), with the inventory, crafting and chat screens the agent's frames may not show. The **path** shows the player's feet from above on a grid of block coordinates (x east to the right, z south down), bright up to the playhead and faint after it, with the start, the end, deaths, milestones and the player now; click it to jump to the nearest moment the player stood there. A player who never moved a block gets one line, "Did not move", instead. All of it is privileged data: the agent never saw it.
- **Steps** (right, first tab): what the agent did in time order. Its thoughts and words, the events the runtime gave it (the start of the run, chat, a bash command's end, a death), and each tool call as one line: the command, program, file or arguments, how it ended and how long it took. A complicated call has a one-line summary under it ("Summaries" below). Click a call to unfold its code (highlighted, with the lines new since the previous version of the same file or program marked), the programs a bash command ran, and its output; JSON in arguments and output is a tree, each object and array folding. The images a call showed the model are chips on its line: click one to show that image in the frame (leaving the client screen). A program a heredoc wrote is not shown twice. A live run's steps keep what was unfolded as they grow. In a run from before the `parallel` tool was removed, the calls a `parallel` call made sit under it. Model calls from code and agent logs are folded lines too. Steps after the playhead are dimmed, and the one it is at is marked and kept in view.
- **Story** (right, second tab): paragraphs on what the agent tried and what happened, written by a model from the run's records ("Summaries" below). Its time jumps to its start, its chips (bash commands, programs, looks) to the raw evidence. Paragraphs after the playhead are dimmed, the one it is in is marked. Above them, or instead of them, it says when summaries are off, when the token cap is reached, the last summary call's error, and how many paragraphs are still to come.
- **Looks** (right, third tab): every image the model was shown, as a grid; click one to jump there and show it.
- **Papercuts** (right, fourth tab): the reports filed in this run, each with its time (which jumps there), what it expected, what happened, how to reproduce it and its decision ("Papercuts" below).
- **Header**: the objective, the run, model, set and frame size; turns, AI calls from code (model calls the agent's programs made), and tokens up to the playhead: tokens in and out, and apart from them those read from or written to the prompt cache. Spend is shown only when it is not 0, since a route priced at 0 reports 0.
- **Timeline**: the agent lane has grey ticks for turns, white for events, blue for bash commands and programs, amber for looks. The evaluator lane (purple, dashed) has the milestones, deaths and a dashed line where client frames exist, with the outcome beside it. A stretch of over 90 s in which nothing starts or runs (a turn, a tool call, a command, a program, a model call) is folded into a hatched "idle" block, and playback skips it. Drag to scrub, space to play, the select sets the speed. A run that stopped without an end time (an interrupted one) ends when `reconcile` settled it.

On a screen 760 px wide or less (a phone) the page is one column: the frame, the step the playhead is at as one line, the evaluator's box, the controls and the timeline, then the tabs. Drag on the timeline with a finger to scrub.

## Live

The header has a toggle per set (`tools/site_env.py`: the default set and each `run/sets/NAME.env`), off when the page opens. While one is on, a purple dashed box streams that set's client screen as it is now, above the run list or beside the frame, and in front of the run picker, as MJPEG from `/api/sets/<set>/live`. It is not part of any run: nothing is written, and the agent never sees it.

The server asks the set's bridge for frames (`/frame`, JPEG at the source size) only while a page shows the stream, and stops when the last one closes it, closes the tab or hides it. All pages watching a set share one poller, so the stream holds at most one of the bridge's two encoder slots and never takes both from the agent. The poller asks again one capture period after its last request, about one request per new frame. The bridge captures at most every other rendered frame (one readback in flight), so a client at 30 FPS streams at about 15.

`?run=<run id>&t=<seconds>` opens a run at a time. Without `run` the page lists the runs, newest first, with task, set, frame size and result.

## Papercuts

A run's reports are the lines of its `records/papercut.jsonl` (`sandbox/README.md`, "The papercut command"). A report's id is the first 12 hex digits of the sha256 of its `stamp`, as compact JSON with sorted keys; a log from before the stamp (flat lines) is stamped by the line's `run`, `execution`, `span`, `sdk` and `at`. A report's time is its stamp's `at`.

`/papercuts` (the header's **papercuts** button) lists the reports of every run under `--runs-root`, newest first, with the decision on each, and a **decision** select to show only one kind: `fixed`, `rejected`, `not-a-bug`, `waiting` or `undecided` (the filter goes in the URL as `/papercuts?decision=<kind>`). A report's time opens its run at that moment. **decide** on a report opens a small form, one at a time: the decision, its reason and evidence, and the commit for a fix. The viewer checks it and appends it to the decision log; the form stays open with the viewer's reason if it refuses. It accepts a decision only as a JSON body, with a `Content-Length`, from its own page (the request's `Origin`, or else `Referer`, names the `Host` it was sent to). `/api/papercuts` answers with every report and its decision (`?run=<run id>` for one run's).

The decision log is `--decisions` (default `logs/papercuts/decisions.jsonl`), outside every run's directory so the agent never sees it (ADR-0042). It only grows: a line is `{report, decision, reason, evidence, commit, at}`, and the latest line for a report is its decision. A decision needs a known report, one of the four decisions, a reason and evidence; it has a commit if and only if it is `fixed`. Whoever fixes a report (a person or an agent) records it here after the fix is committed, naming the commit.

## Heatmap

`/heatmap` (the header's **heatmap** button) adds up the player's positions over the runs in `--evals-root` the evaluator recorded positions for, one world at a time. **world** picks it: the arena, a world template with its seed (bench tasks, free play), or the runs whose records name no world. A run's world comes from the restoration in its `description.json`, else from the arena region in its `result.json`. The page opens on the newest run's world, and lists only that world's runs. Within it, the runs are chosen by task, scene, agent, frame size and a date range (the run id's date). Each cell is one block column, `floor(x)` by `floor(z)`, height ignored. **Dwell** is the seconds the player's feet were in the column, summed over the runs shown: each position sample counts for the run's sample period (the `sample_every_ticks` of the run's `run_start` record, one server tick, 0.05 s). **Visits** is how many times a run came into the column from another one. The colour scale is logarithmic. The whole view goes in the URL (the world, the filters, the metric, the runs hidden and pinned, the paths, the map's set, whether it shows and its opacity), so a heatmap can be linked or reloaded as it was.

The list beside the map has a row per chosen run, newest first: its task and scene, agent and label, set, start, and how it ended (`done` and its time to done, else the evaluator's end and the run's length), in the run's colour. **only** shows that run alone (again: all of them), **hide** leaves it out of the heat, and **replay** opens it in the viewer when its records are there. Hovering a row draws its path in its colour, from a dot at the start to a square at the end; clicking it keeps the path drawn. **every path** draws the paths of all runs shown. A path joins the points where the feet came into each column, then where they ended.

**map of** puts BlueMap's top-down render of a set's world under the heat (default: the set the world's newest run played on), with **opacity**: the set's arena map for the arena, its task map for a template. It is the world as it is now, not as it was in a run: the evaluator rebuilds the arena for each run, and puts a template back into the task world before each bench run, so the task map shows whichever template the set last put back. The page says which, and warns when it is not the world shown. The server reads the set's maps, `$MC_SERVER_DIR/server/bluemap/web/maps/arena` and `.../maps/task` (RUNBOOK.md, "BlueMap for Aditya and outer-loop agents"), and only for sets whose server runs on this host. It serves each map's `settings.json` and its low-res tiles at LOD 1 at `/api/sets/<set>/maps/<arena|task>/settings.json` and `.../tiles/1/x<tx>/z<tz>.png`, one pixel a block: tile (tx, tz) pixel (px, pz) is block (tx · size + px, tz · size + pz), with the size from `lowres.tileSize`. A tile is size + 1 pixels wide and twice that tall, the colours above each block's height and block light. The page shades each block by its height against its east and south neighbours, as BlueMap's own low-res view does in daylight. The arena's stone floor (x 880 to 920, z 90 to 140) lands on those blocks of the grid.

`server.py` still serves the old heatmap page, every world on one grid with the arena map at `/api/sets/<set>/map/`, until the TypeScript server replaces it.

## Run it

```sh
nix develop
python3 run-viewer/server.py --host 127.0.0.1 --host "$(tailscale ip -4)"   # http://<address>:8771/
```

The TypeScript server in `src/server/` (Effect on Bun) answers the same routes with the same flags and replaces `server.py` once the pages move to it:

```sh
nix develop
bun run-viewer/src/server/main.ts --host 127.0.0.1 --port 8771
```

It reads records through the sandbox's parsers (`sandbox/src/records.ts`) and evaluator rows through `@lamo/liveeval/run-record`. A run from before the REPL was removed is not listed and answers 404 naming the tag `repl-era-readers-final`, whose readers open it; an evaluator row those parsers refuse is left out of the heatmap. `bun tools/src/compare/cli.ts viewer` compares it with `server.py` over the log roots (`tools/src/compare/README.md`).

`--runs-root` (default `logs/programming-runs`) and `--evals-root` (default `logs/runs`) point either server elsewhere. The server opens the session store and the sets' BlueMap maps read-only and writes only the summaries' cache (below) and the papercut decision log ("Papercuts").

The pages' scripts are strict TypeScript in `src/`: `app/entry.ts`, a Foldkit app with the run list, the run page, the papercuts page and the heatmap (`app/route.ts` reads the URL, `app/page/run/`, `app/page/papercuts/` and `app/page/heatmap/` hold each page's Model, update and view). `src/view/` holds the pure code they share: the step list, the timeline's scale, the path's placement, code highlighting and the JSON tree. The server bundles them with `bun build` when it starts and serves them from memory, so it needs `bun` on its `PATH` (`nix develop` has it) and a restart picks up a change. Nothing built is committed. RUNBOOK.md, "Run viewer", starts it as a service on server-box.

## Summaries

The server asks `gpt-6-luna` over the `openai` endpoint (`OPENAI_BASE_URL` and `OPENAI_API_KEY` in `--env-file`, default the root `.env`), thinking off, with strict structured output (#150). The agent is never asked to explain itself (ADR-0042) and never sees a summary. Summaries are optional: without the endpoint, or with `--no-summaries`, the page works the same with no summary lines and an empty Story.

- A **call line** is one sentence on a complicated tool call: one whose code (a command, a program, a file it writes, an edit) has 4 lines or 240 characters. It is written from the call, its result and the agent's last thought before it, once the result is in.
- A **story** paragraph closes at a natural boundary: a bash command ends, an event arrives (a death, a chat advancement), or 8 model turns have passed. Never sooner than a minute after the last one, never more than 3 minutes after its first activity, and none for a stretch with no activity.

The model reads the run's own records: what the agent wrote, ran, read, said and thought, and what came back, with a file written before shown as a diff. It never reads the evaluator's data (milestones, positions, client frames). Story stretches are cut by rules on the times the records first hold each moment. A live run's stretch is ready 20 s after its end, once every record source has had time to write what falls in it; it is then frozen in the cache with its evidence, so records that land later never change it. The server makes a run's missing summaries while a page shows the run, oldest first, one call at a time, and never makes the same request twice, however many pages ask. The page asks for new ones every 2 s while some are still to come or the run is live.

Each answer is cached by the hash of its request in `--summaries-root` (default `logs/run-summaries`), one `<run id>.json` per run, never in the run's directory, where the agent could see it. The file records every call made, usable or not, with the tokens its reply reports: a reply that reports none, and a failed call, count 0. Their sum is the run's summary spend, shown above the tabs. No call starts that could take a run past `--summary-tokens` (default 400,000). After a failed call a run waits 30 s, after a second in a row 2 min, after a third 10 min; after a fourth it asks nothing more until it has a request it has not asked for before.

## Where the moments come from

| Moment | Source |
|---|---|
| user, words, tool calls (those inside an older run's `parallel` too) and the images their results showed | `records/session.sqlite`, the main conversation, with each tool call joined to its result and a `bash` call to the command it started; an image is served from it |
| turns and their spend, model calls from code and the images they sent | `control/trace.jsonl` (`turn` and `model-call` spans) and the blobs they name |
| agent logs with severity and execution | `control/trace.jsonl` (`log` spans) |
| bash commands | `records/bash/<id>.json`, and `records/workspace/.bash/<id>.log` once the run saved its workspace; one with no end in a finished run was interrupted |
| executions | `control/trace.jsonl`: the `hello` event while open, the `execution` span with its source blob once ended; the bash command is the one whose span the execution claimed as its parent |
| observed frames | the PNG blobs in `records/blobs/`, at the time each was written |
| milestones | `result.json`, seconds of play from the run's start |
| client frames | `logs/runs/<run id>/client-frames/index.jsonl`, at the client's capture time |
| positions, deaths (path and heatmap) | the evaluator's `server.jsonl` (`docs/LOGS.md`): the plugin's tick samples and death events for the run's player, put on the run's clock with `result.json`'s `server.clock_offset_s` |

In `server.py`, runs from before the REPL was removed (2026-10-24) still load but read wrong (the TypeScript server refuses them, under "Run it"): a `repl_eval` shows as an unknown tool call and a `view_image` as a plain call. Check out the tag `repl-era-readers-final` to view them.

The trace names an observation's frame but not its blob, so a frame's time is its blob's modification time. The broker writes the blob as it observes the frame, and writes it again when the frame is shown to a model, so a frame later looked at appears only at the look. A copy of the records that does not keep modification times loses the observed frames' times.

Milestones are placed at the run's start plus their seconds of play. A run paused for a model rate limit (the evaluator's `paused_s`) places milestones after the pause early by the time paused.

## Tests

```sh
(cd run-viewer && python3 -m unittest)
bun install && (cd run-viewer && bun run check && bun test)   # bun install at the repo root: run-viewer is a workspace package
```

The Python tests build a small run in a temporary directory and read it through `records.py`, `tracks.py`, `summaries.py` (with a fake model), `papercuts.py` and the server (reports of both log shapes, decisions posted and refused, a set's BlueMap files served and others refused), and stream from a fake bridge through `live.py`. `test/server/` starts the TypeScript server on a fixture run and a REPL-era one, checks its Python-compatible text (rounding, `json.dumps`, `splitlines`, `strip`, `difflib.unified_diff`, `date.fromisoformat`) against Python on generated input, streams the live feed from a fake bridge, and runs the summary worker against a fake model. `bun run check` type-checks `src/` and `test/`; `bun test` holds property tests of the code highlighting, the map bounds, the code a summary's file opens to, the papercut filter, the heat added up over the runs shown and the map read from BlueMap's tiles. `test/app/` drives the Foldkit app through its update and view: a run link parses back to the same run and time and a papercuts link to the same cut, the papercuts page's cuts keep every report once, a decision the viewer refuses stays in its form and a saved one reloads the list, playing and scrubbing keep the playhead in the run, a live run follows its end and polls for its records, the Story tab shows a failing summary call, and a live screen streams only while its toggle is on.

## Credit

The layout, palette and code highlighting follow claude-paint's studio viewer (https://github.com/aliceisjustplaying/claude-paint, `studio/`), MIT licence, copyright (c) 2026 alice. `src/view/code-display.ts` is adapted from its `studio/code-display.js`.
