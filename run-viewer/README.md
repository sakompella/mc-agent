# Run viewer

A read-only page per programming-agent run, built from the run's records (`docs/LOGS.md`, "Programming agent runs"). It is for the user; the agent never sees it. A run in progress updates as its records grow; a finished one replays.

- **Code** (left, first tab): the program each execution ran, highlighted, with the bash command that started it and that command's status and output; or a bash command itself, with its status and whole saved log (`.bash/<id>.log` of the saved workspace, else the tail its record keeps). Lines new since the previous run of the same program are marked. A command or execution with no end is running while the run is live and interrupted once it has stopped. Older runs show each `repl_eval` or job program with its result, logs and error.
- **Intent** and **Story** (left, the other tabs): summaries of what the agent's code is meant to do, written by a model from the run's records ("Summaries" below). Each is labelled a summary, its time jumps to its start, and its chips (bash commands, programs, looks) jump to the raw evidence; a file it names opens to the code written to it. Summaries after the playhead are dimmed, the one it is in is marked.
- **What the agent saw** (right): the image its model was last shown (a `read` of an image file, `view_image` in older runs, or an image sent with `llm.generate` from code). Between looks, the newest frame the broker observed, labelled as not seen by the model, with the last look in the corner.
- **Client** (beside it, purple, dashed): the hidden client's own screen as the evaluator recorded it, about once a second (`client-frames/` in `docs/LOGS.md`), with the inventory, crafting and chat screens the agent's frames may not show. Evaluator data: the agent never saw it. A purple dashed strip on the timeline marks where these frames exist. A run without them has no client view.
- **Words**: user messages and events, the model's text and thinking, and a chip for each tool call, look, execution, model call from code and (older runs) job. The calls a `parallel` call made are listed under it, each with its own arguments and result. Agent logs show their severity, event, execution and fields. Click a time or a chip to jump there.
- **Header**: the run, its objective, model, set and frame size; turns, model calls from code, tokens and spend up to the playhead.
- **Papercuts** (left, fourth tab): the reports filed in this run, each with its time (which jumps there), what it expected, what happened, how to reproduce it and its decision ("Papercuts" below).
- **Evaluator** (footer, purple, dashed): the evaluator's score from `logs/runs/<run id>/result.json` and its milestones, also drawn on the timeline. This is privileged data and kept apart from what the agent saw.
- **Path** (right column, purple, dashed, only when the evaluator recorded positions): the player's feet from above on a grid of block coordinates (x east to the right, z south down), bright up to the playhead and faint after it, with the start, the end, deaths, milestones and the player now. Click it to jump to the nearest moment the player stood there. Evaluator data, like the band below.
- **Timeline**: grey ticks are turns, blue ticks code, amber ticks looks. Drag to scrub, space to play, the select sets the speed.

## Live

The header has a toggle per set (`bench/site_env.py`: the default set and each `run/sets/NAME.env`), off when the page opens. While one is on, a purple dashed box streams that set's client screen as it is now, as MJPEG from `/api/sets/<set>/live`. It is not part of any run: nothing is written, and the agent never sees it.

The server asks the set's bridge for frames (`/frame`, JPEG at the source size) only while a page shows the stream, and stops when the last one closes it, closes the tab or hides it. All pages watching a set share one poller, so the stream holds at most one of the bridge's two encoder slots and never takes both from the agent. The poller asks again one capture period after its last request, about one request per new frame. The bridge captures at most every other rendered frame (one readback in flight), so a client at 30 FPS streams at about 15.

`?run=<run id>&t=<seconds>` opens a run at a time. Without `run` the page lists the runs, newest first, with task, set, frame size and result.

## Papercuts

A run's reports are the lines of its `records/papercut.jsonl` (`sandbox/README.md`, "The papercut command"). A report's id is the first 12 hex digits of the sha256 of its `stamp`, as compact JSON with sorted keys; a log from before the stamp (flat lines) is stamped by the line's `run`, `execution`, `span`, `sdk` and `at`. A report's time is its stamp's `at`.

`/papercuts` (the header's **papercuts** button) lists the reports of every run under `--runs-root`, newest first, with the decision on each, and a **decision** select to show only one kind: `fixed`, `rejected`, `not-a-bug`, `waiting` or `undecided` (the filter goes in the URL). A report's time opens its run at that moment. **decide** on a report opens a small form: the decision, its reason and evidence, and the commit for a fix. The viewer checks it and appends it to the decision log. It accepts a decision only as a JSON body, with a `Content-Length`, from its own page (the request's `Origin`, or else `Referer`, names the `Host` it was sent to). `/api/papercuts` answers with every report and its decision (`?run=<run id>` for one run's).

The decision log is `--decisions` (default `logs/papercuts/decisions.jsonl`), outside every run's directory so the agent never sees it (ADR-0042). It only grows: a line is `{report, decision, reason, evidence, commit, at}`, and the latest line for a report is its decision. A decision needs a known report, one of the four decisions, a reason and evidence; it has a commit if and only if it is `fixed`. Whoever fixes a report (a person or an agent) records it here after the fix is committed, naming the commit.

## Heatmap

`/heatmap` (the header's **heatmap** button) adds up the player's positions over every run in `--evals-root` the evaluator recorded positions for, chosen by task, scene, agent, frame size and a date range (the run id's date). Each cell is one block column, `floor(x)` by `floor(z)`, height ignored. **Dwell** is the seconds the player's feet were in the column, summed over the runs shown: each position sample counts for the run's sample period (one server tick, 0.05 s, unless the plugin's `sample-every-ticks` says otherwise). **Visits** is how many times a run came into the column from another one. The colour scale is logarithmic. The whole view goes in the URL (the filters, the metric, the runs hidden and pinned, the paths, the map's set, whether it shows and its opacity), so a heatmap can be linked or reloaded as it was.

The list beside the map has a row per chosen run, newest first: its task and scene, agent and label, set, start, and how it ended (`done` and its time to done, else the evaluator's end and the run's length), in the run's colour. **only** shows that run alone (again: all of them), **hide** leaves it out of the heat, and **replay** opens it in the viewer when its records are there. Hovering a row draws its path in its colour, from a dot at the start to a square at the end; clicking it keeps the path drawn. **every path** draws the paths of all runs shown. A path joins the points where the feet came into each column, then where they ended.

**map of** puts BlueMap's top-down render of a set's world under the heat (default: the set most of the chosen runs played on), with **opacity**. It is the world as it is now, not as it was in a run: the evaluator rebuilds the arena for each run. The server reads the set's map, `$MC_SERVER_DIR/server/bluemap/web/maps/arena` (RUNBOOK.md, "BlueMap for Aditya and outer-loop agents"), and only for sets whose server runs on this host. It serves the map's `settings.json` and its low-res tiles at LOD 1 (`tiles/1/x<tx>/z<tz>.png`), one pixel a block: tile (tx, tz) pixel (px, pz) is block (tx · size + px, tz · size + pz), with the size from `lowres.tileSize`. A tile is size + 1 pixels wide and twice that tall, the colours above each block's height and block light. The page shades each block by its height against its east and south neighbours, as BlueMap's own low-res view does in daylight. The arena's stone floor (x 880 to 920, z 90 to 140) lands on those blocks of the grid.

## Run it

```sh
nix develop
python3 run-viewer/server.py --host 127.0.0.1 --host "$(tailscale ip -4)"   # http://<address>:8771/
```

`--runs-root` (default `logs/programming-runs`) and `--evals-root` (default `logs/runs`) point it elsewhere. The server opens the session store and the sets' BlueMap maps read-only and writes only the summaries' cache (below) and the papercut decision log ("Papercuts").

The pages' scripts are strict TypeScript in `src/` (`index.ts`, `heatmap.ts` and `papercuts.ts`, each a page's entry). The server bundles them with `bun build` when it starts and serves them from memory, so it needs `bun` on its `PATH` (`nix develop` has it) and a restart picks up a change. Nothing built is committed. RUNBOOK.md, "Run viewer", starts it as a service on server-box.

## Summaries

The server asks `gpt-6-luna` over the configured route (`OPENAI_BASE_URL` and `OPENAI_API_KEY` in `--env-file`, default the root `.env`), thinking off, with strict structured output (#150). The agent is never asked to explain itself (ADR-0042) and never sees a summary. Without the endpoint, or with `--no-summaries`, the tabs say summaries are off.

- An **intent** line covers a stretch of activity that holds 10 tool calls and spans 30 s, whichever comes later, and the stretch the run ends with: one sentence for the stretch, and one per file written or changed in it (for a change, what it now does differently).
- A **story** paragraph closes at a natural boundary: a bash command ends, a user message or event arrives (a death, a chat advancement), or 8 model turns have passed. Never sooner than a minute after the last one, never more than 3 minutes after its first activity, and none for a stretch with no activity.

The model reads the run's own records: what the agent wrote, ran, read, said and thought, and what came back, with a file written before shown as a diff. It never reads the evaluator's data (milestones, positions, client frames). Stretches are cut by rules on the times the records first hold each moment. A live run's stretch is ready 20 s after its end, once every record source has had time to write what falls in it; it is then frozen in the cache with its evidence, so records that land later never change it. The server makes a run's missing summaries while a page shows the run, oldest first, one call at a time, and never makes the same request twice, however many pages ask. The page asks for new ones every 3 s while some are still to come or the run is live.

Each answer is cached by the hash of its request in `--summaries-root` (default `logs/run-summaries`), one `<run id>.json` per run, never in the run's directory, where the agent could see it. The file records every call made, usable or not, with the tokens its reply reports (the most it could have taken when the reply reports none, or the call failed); their sum is the run's summary spend, shown above the tabs. No call starts that could take a run past `--summary-tokens` (default 400,000).

## Where the moments come from

| Moment | Source |
|---|---|
| user, words, tool calls (those inside `parallel` too), `read` and `view_image` looks, older runs' `repl_eval` | `records/session.sqlite`, the main conversation, with each tool call joined to its result; a `read` image is served from it |
| turns and their spend, model calls from code and the images they sent | `control/trace.jsonl` (`turn` and `model-call` spans) and the blobs they name |
| agent logs with severity and execution | `control/trace.jsonl` (`log` spans) |
| bash commands | `records/bash/<id>.json`, and `records/workspace/.bash/<id>.log` once the run saved its workspace; one with no end in a finished run was interrupted |
| executions | `control/trace.jsonl`: the `hello` event while open, the `execution` span with its source blob once ended; the bash command is the one whose span the execution claimed as its parent |
| jobs (older runs) | `records/jobs/<job>.json` and the source and output blobs they name |
| observed frames | the PNG blobs in `records/blobs/`, at the time each was written |
| milestones | `result.json`, seconds of play from the run's start |
| client frames | `logs/runs/<run id>/client-frames/index.jsonl`, at the client's capture time |
| positions, deaths (path and heatmap) | the evaluator's `server.jsonl` (`docs/LOGS.md`): the plugin's tick samples and death events for the run's player, put on the run's clock with `result.json`'s `server.clock_offset_s` |

The trace names an observation's frame but not its blob, so a frame's time is its blob's modification time. The broker writes the blob as it observes the frame, and writes it again when the frame is shown to a model, so a frame later looked at appears only at the look. A copy of the records that does not keep modification times loses the observed frames' times.

Milestones are placed at the run's start plus their seconds of play. A run paused for a model rate limit (the evaluator's `paused_s`) places milestones after the pause early by the time paused.

## Tests

```sh
(cd run-viewer && python3 -m unittest)
(cd run-viewer && bun install && bun run check && bun test)
```

The Python tests build a small run in a temporary directory and read it through `records.py`, `tracks.py`, `summaries.py` (with a fake model), `papercuts.py` and the server (reports of both log shapes, decisions posted and refused, a set's BlueMap files served and others refused), and stream from a fake bridge through `live.py`. `bun run check` type-checks `src/` and `test/`; `bun test` holds property tests of the code highlighting, the map bounds, the code a summary's file opens to, the papercut filter, the heat added up over the runs shown and the map read from BlueMap's tiles.

## Credit

The layout, palette and code highlighting follow claude-paint's studio viewer (https://github.com/aliceisjustplaying/claude-paint, `studio/`), MIT licence, copyright (c) 2026 alice. `src/code-display.ts` is adapted from its `studio/code-display.js`.
