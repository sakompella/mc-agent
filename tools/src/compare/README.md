# Comparison harness

Runs the old code and the new code on the same recorded runs and lists every difference, so each stage of the TypeScript rewrite (#169) is proved against the Python it replaces.

```sh
nix develop
bun tools/src/compare/cli.ts viewer --roots logs                      # Python server against the Effect server
bun tools/src/compare/cli.ts viewer --roots logs --new "python3 other/run-viewer/server.py --host 127.0.0.1 --port {port} --runs-root {runs} --evals-root {evals} --decisions {decisions} --summaries-root {summaries} --no-summaries"
```

`--roots` is a logs directory (repeat the flag for more) (`programming-runs/`, `runs/`, `papercuts/` and `run-summaries/` below it). The harness only reads them. It exits 1 when a difference is not listed in `known.json`.

## Stage `viewer`

Starts `--old` (default `python3 run-viewer/server.py`) and `--new` (default `bun run-viewer/src/server/main.ts`) on free ports, each with `--no-summaries`, over the same roots, and asks both the same questions:

- `/api/runs`, `/api/sets`, `/api/papercuts`, `/api/heatmap`, and unknown paths and runs.
- `/api/heatmap` under each task, scene, agent and frame size the old answer offers, a first and a last date, and a bad date.
- For each run: `/api/runs/<id>`, again with its ETag as `If-None-Match`, `/api/runs/<id>/summaries` (the cache only), `/api/papercuts?run=<id>`, and every frame and client frame the run names (compared by SHA-256).
- Each set's BlueMap `settings.json` and the nine low-res tiles around its start position (bytes by SHA-256; a tile both lack must be missing alike).
- The papercut decision POST: refused (no Origin, another Origin, not JSON, an unknown report) and accepted, then the papercuts again.

A request that fails (HTTP 500 or no answer on either side; 4xx too, except for the requests that probe refusals and misses) is a difference of its own, `#/unexpected-status`, so servers that fail alike do not pass. So is a run listing shorter than the runs the root holds (`discovery#/runs`). Both can be listed in `known.json`.

The decision log and the summaries' cache are copied per server before it starts, so no server writes to the logs. The live stream is not compared.

A command is split on spaces. `{port}`, `{runs}`, `{evals}`, `{decisions}`, `{summaries}` and `{repo}` (the checkout, with a trailing slash) are filled in.

## Reading the output

```
logs: 5792 requests (old answered 200×5600 304×40 404×150), 2 differences (0 listed)
20261026-freeplay  GET /api/runs/:run#/body/moments[3]/at
    old 1792800000000
    new 1792800000001
```

A path is the request, `#`, and where the two answers differ: `/` before a key, `[n]` before an index (`~`, `/` and `[` in a key are written `~0`, `~1`, `~2`). Object key order and `1` against `1.0` are not differences. Strings that name the servers' own directories are made `<server>`. The tally shows what the old server answered: two servers that both fail agree.

## known.json

A list of `{run, path, reason, issue}`. `run` is a run id or `*`; `path` matches a difference's path or anything below it (`GET /api/runs/:run#/body/moments` covers every moment); `reason` says why the difference is right; `issue` is the number of the issue that decided it. The harness names entries nothing matched, so they get removed when the difference goes.
