# AGENTS.md

`mc-agent-tampering` is the whole project: a Minecraft agent that plays from screenshots, plus the hidden client, the bridge mod, the Paper server setup and the evaluation tools. It is one context. The root `package.json` is a Bun workspace of `core/`, `liveeval/`, `run-viewer/` and `tools/`; the other TypeScript packages keep their own lockfiles. The repo is private.

Start with:

- `CONTEXT.md` for the vocabulary.
- `docs/adr/README.md` for the decisions. Those in `docs/adr/human-approved/` win over `ai-approved/`. Read ADR-0031 before starting workers or committing.
- `README.md` for the idea of the programming agent, the project's one agent, and ADR-0042 to ADR-0045 for its design.
- `docs/README.md` for the docs index, `sandbox/README.md` for running the agent, `RUNBOOK.md` for commands and which machine holds which role, GitHub Issues for what is broken now. `docs/history/` holds earlier setups (v0.1, Clef); don't take commands from it.

Layout in one line each:

- `sandbox/` holds the programming agent (`src/cli.ts agent`), the rootless-container launcher, the broker and the pinned seccomp profile that agent-written code runs behind (ADR-0045), and `program run`. `mcsdk/` is the SDK that code imports; `sandbox/` type-checks and tests it. Tag `controller-agent-final` has the controller agent (`agent-ts/`), tag `harnesses-final` the earlier harnesses (ADR-0020), tag `spatial-probe-final` the offline spatial probe and the controller agent's scene families, tag `eval-final` the offline eval set (`eval/`, ADR-0017) and its generators, and tag `v0.1` the Python loop.
- `core/` (`@lamo/core`) holds the Python-compatible JSON, numbers and text the TypeScript packages share, with no dependencies, so the sandbox and testbots may import it by relative path (`core/README.md`).
- `liveeval/` is the evaluator. Its runners score the programming agent or a human on early-game, reach and bench tasks in the real game (`bun run liveeval early_game:0 --task table`), and its readers of their run records give history, bench report, Harbor export and code metrics; all TypeScript in `liveeval/src/` (`bun run liveeval --help`).
- `mod/` is the `lamo` bridge mod, `client/` the hidden client's instance setup, `tools/` the stack supervisor (`tools/mc.sh`), the guard, and the set settings reader and RCON client every Python program shares (`site_env.py`, `rcon.py`). The TypeScript versions sit beside them in `tools/src/` (`site.ts`, `rcon.ts`, `remote.ts`, `bridge.ts`, Effect services with fakes in `tools/src/testing/`) until Python is retired. The host tools are there too, each run as `bun tools/src/NAME.ts`: `setup-server`, `setup-instances`, `check-mods`, `make-launch-cmd`, `human-client`, `hidden-client`, `mc-plists`, `client-loop`, `frame-soak` and `tick-query`, with `bridge-control.ts` (the control session) as a library. The callers (`mc.sh`, `run.sh`) still run the Python ones; `tools/src/compare/` holds the comparison harness that proves each rewrite stage (`README.md` there); `bun tools/src/compare/sets.ts [CHECKOUT...]` checks that `site.ts` reads every set as `site_env.py` does.
- `testbots/` are scripted players for live tests, `run-viewer/` the user's page for watching or replaying a programming-agent run.

Setup each clone with `git config core.hooksPath tools/git-hooks` from the repo root. See `RUNBOOK.md`, "Git hooks", for dependency refresh and staged checks.

Checks, from the repo root. None needs the game. Run `nix develop` first for the pinned Bun and Python environment. On Linux it also supplies libstdc++ for Hegel; no manual `LD_LIBRARY_PATH` is needed. Run `bun install` at the root and in `sandbox/`, `mcsdk/` and `testbots/` first.

```sh
nix develop -c tools/verify.sh [BASE]   # the merge gate; BASE defaults to origin/main
```

`tools/verify.sh` holds the checks. With `--staged` it is the pre-commit hook: whitespace, Oxlint, the Oxfmt and ktfmt format checks, the type check of each touched TS package, Ruff and ShellCheck over the staged files. Without it, it is the merge gate: the same checks over every file the branch changed since its merge base with BASE, then the tests of each touched package (the Bun workspace packages, `sandbox/` with `--timeout 60000`, `testbots/`, the Python suites when a Python file changed, and the `mod/` and `server-plugin/` Gradle builds when their files changed). It needs a clean working tree, prints one pass or fail line per step with its time, and fails if any step fails. Merge only a branch whose gate passes. The sandbox's container tests skip without the loaded images; see `sandbox/README.md`.

Format TypeScript with `bun run format` (Oxfmt, `.oxfmtrc.json`: tabs, 200 columns) and Kotlin with `nix develop -c ktfmt --kotlinlang-style --enable-editorconfig FILE...` (`.editorconfig` sets 160 columns). Then run `bun run lint --fix`: where Oxfmt splits a statement over lines, the anti-slop `require-readable-spacing` rule wants blank lines around it. JSON and Markdown are not formatted.

Type checks and declaration emit use `tsrs`, oxc's Rust port of the TypeScript 7 compiler, pinned in each package's `package.json` (for the workspace packages, in the root `catalog`).

Lint the TS packages with `bun install && bun run lint` from the repo root. It runs Oxlint with the vendored anti-slop rules (`tools/oxlint/anti-slop/`, provenance in its `UPSTREAM.md`). The Effect rules (`tools/oxlint/anti-slop/effect/`) apply to the workspace packages, and Foldkit's `@foldkit/oxlint-plugin` to `run-viewer/src/app/`. Fix findings in source. Don't suppress rules or lower severities, and avoid `oxlint-disable` or `eslint-disable` comments. Use one only when no honest fix exists, scope it to a single line and rule, and give the reason on the same line.

JVM code is Kotlin (ADR-0025): write new code in Kotlin and replace existing Java where Kotlin works. A file that must stay Java says why.

Rules that are easy to break:

- Server infrastructure is generic: all server code, scripts and config live in git and work on any Linux host or Mac (`tools/mc.sh sync-server`). The only untracked server inputs are the secrets in `run/site.env` and generated data (world, logs, caches). Change server settings in `server/`, never by hand on one machine.
- Nothing privileged (coordinates, RCON, telemetry) or anything F3 shows goes into a model request.
- Never commit secrets. Keys live in `.env`, `run/site.env` and `~/.prime/agent/models.json`.
- Commits are Conventional Commits. Don't push unless asked.
- Agents write new ADRs only in `docs/adr/ai-approved/`. When a decision is extended, update its ADR rather than leaving it stale; an ADR merged into another is deleted and its references repointed; git history keeps it.
- ADRs govern production defaults. A test may break any ADR behind an off-by-default switch; ask the user only before making it the default (`docs/adr/README.md`).
- Keep docs current: a change that makes a doc wrong fixes the doc in the same branch.

## Where things go

- **Status lives in GitHub Issues.** What is broken, unfinished, next or waiting on the user is an issue, not a paragraph in a doc. Link the issue from the doc if a reader needs it.
- **Results are dated files under `docs/results/`**, named `YYYY-MM-DD-name.md`, and never edited. A frozen file says so in its first lines. A new test or a rerun gets a new file; a correction goes in a new file that links the old one.
- **Design docs and ADRs describe the desired state.** They never say "today", "built so far" or "not built yet". An ADR records a decision, not progress.
- **One job per doc.** A doc is a how-to, a reference, an explanation or a tutorial, not a mix. Code that says it already (flags, tests) is not repeated in a doc. `CONTEXT.md` is a glossary only.
- **Working notes stay in `.audit/` or `.scratch/`** (git-ignored). Don't commit them.

## Agent skills

### Issue tracker

GitHub Issues on `sakompella/mc-agent-tampering`, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root, with ADRs split into `human-approved/` and `ai-approved/`. See `docs/agents/domain.md`.
