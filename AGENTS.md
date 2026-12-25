# AGENTS.md

`mc-agent-tampering` is the whole project: a Minecraft agent that plays from what a player sees on screen, read first as text (ADR-0047), plus the hidden client, the bridge mod, the Paper server setup and the evaluation tools. It is one context. The root `package.json` is a Bun workspace of `core/`, `liveeval/`, `run-viewer/` and `tools/`; the other TypeScript packages keep their own lockfiles.

Start with:

- `docs/ARCHITECTURE.md` for the parts of the stack, how a run flows through them and where each lives.
- `CONTEXT.md` for the vocabulary.
- `docs/adr/README.md` for the decisions. Those in `docs/adr/human-approved/` win over `ai-approved/`. Read ADR-0031 before starting workers or committing.
- `README.md` for the idea of the programming agent, the project's one agent, and ADR-0042 to ADR-0045 for its design.
- `docs/README.md` for the docs index, `sandbox/README.md` for running the agent, `RUNBOOK.md` for commands and the machine roles (`run/machines.md`, untracked, names your machines), GitHub Issues for what is broken now. Earlier agents and setups are at tags (below).

Where code is, beyond `docs/ARCHITECTURE.md`:

- `mcsdk/` is the SDK that agent code imports; `sandbox/` type-checks and tests it.
- `core/` (`@lamo/core`) has no dependencies, so `sandbox/` and `testbots/` may import it by relative path (`core/README.md`).
- `tools/src/` holds the host tools, each run as `bun tools/src/NAME.ts` (`--help` lists its flags; `bun run lamo --help` dispatches `verify`, `land`, `mc` and `clients`, and `verify.sh`, `land.sh`, `mc.sh`, `clients.sh`, `server/run.sh` and `client/linux/run.sh` wrap them), and the set settings reader and RCON client they share: `site.ts`, `rcon.ts`, `remote.ts`, `bridge.ts`, Effect services with fakes in `tools/src/testing/`.
- Tags keep what left the tree: `controller-agent-final` the controller agent (`agent-ts/`), `harnesses-final` the earlier harnesses (ADR-0020), `viewer-final` the 3D viewer and the mod's viewer feed (ADR-0020), `spatial-probe-final` the offline spatial probe and the controller agent's scene families, `eval-final` the offline eval set (`eval/`, ADR-0015) and its generators, `v0.1` the Python loop, `python-final` the Python evaluator, run viewer and host tools and `python-draws` the Python that drew the earlier task and scene revisions (ADR-0046), `repl-era-readers-final` the readers of run records from before the REPL was removed (`docs/LOGS.md`).

Setup each clone with `git config core.hooksPath tools/git-hooks` from the repo root. See `RUNBOOK.md`, "Git hooks", for dependency refresh and staged checks.

Checks, from the repo root. None needs the game. Run `nix develop` first for the pinned Bun, ktfmt and ShellCheck, and `uv` for `training/`. On Linux it also supplies libstdc++ for Hegel; no manual `LD_LIBRARY_PATH` is needed. Run `bun install` at the root and in `sandbox/`, `mcsdk/` and `testbots/` first.

```sh
nix develop -c tools/verify.sh [BASE]   # the merge gate; BASE defaults to origin/main
```

`tools/src/verify.ts` (run through `tools/verify.sh` or `bun run lamo verify`) holds the checks. With `--staged` it is the pre-commit hook: whitespace, Oxlint, the Oxfmt and ktfmt format checks, the type check of each TS package with a staged TS or JSON file or one whose TypeScript imports a staged file, and ShellCheck over the staged files. Without it, it is the merge gate: the same checks over every file the branch changed since its merge base with BASE, then the tests of each package with a changed file of any kind or whose TypeScript imports one (the Bun workspace packages, `sandbox/`, `testbots/`, each with `--timeout 60000`), then `training/`'s Python tests (`uv run --locked pytest`) when `training/`, `mcsdk/`, `sandbox/` or the flake changed, since those tests read files from `mcsdk/` and `sandbox/`, then for `mod/` and `server-plugin/` when their files (or `detekt.yml`) changed, a detekt step and the Gradle build, without Gradle or Kotlin daemons. On Linux, before the sandbox's tests it builds the sandbox images and loads them into the checkout's launcher store, and runs the tests with `LAMO_REQUIRE_IMAGES=1`, so a container test without its image fails instead of skipping; on a Mac the images are skipped and so are the container tests. After the sandbox's tests it fails, and ends them, if act runtimes (`mcsdk/commands/act.ts`) the checkout started still run. It needs a clean working tree, prints one pass or fail line per step with its time, and fails if any step fails. Merge only a branch whose gate passes; `tools/land.sh` lands one (`RUNBOOK.md`, "Land a branch"). `bun run check:all` and `bun run test:all` type-check and test all six TypeScript packages without the gate. GitHub Actions (`.github/workflows/ci.yml`) runs on each push and pull request to main what needs neither Podman nor the game: Oxlint, Oxfmt, the type checks, ShellCheck, the tests (the container tests skip) and the Gradle builds.

Format TypeScript with `bun run format` (Oxfmt, `.oxfmtrc.json`: tabs, 200 columns) and Kotlin with `nix develop -c ktfmt --kotlinlang-style --enable-editorconfig FILE...` (`.editorconfig` sets 160 columns). Then run `bun run lint --fix`: where Oxfmt splits a statement over lines, the anti-slop `require-readable-spacing` rule wants blank lines around it. JSON and Markdown are not formatted.

Lint Kotlin with detekt, which runs through Gradle so it can resolve types: `cd mod && ./gradlew detektMain detektTest detektProbe`, and `cd server-plugin/lamo-telemetry && ./gradlew detektMain detektTest` (`tools/src/verify/gate.ts` has the full command, JDKs included; `check` runs the same tasks). One config, `detekt.yml` at the root, serves both projects. Every rule is on, and the file turns a rule off, or off for some paths, only with its reason beside it. The Kotlin compiler treats warnings as errors in both builds. Fix findings in source. Don't add rules to `detekt.yml` to quiet code, don't raise thresholds for one function, and use `@Suppress("Rule")` only where no honest fix exists: on one line, naming the rule, with the reason on the same line. Formatting stays ktfmt's; detekt has no formatting rules here, and the pre-commit hook runs ktfmt only because detekt needs Gradle.

Type checks and declaration emit use `tsrs`, oxc's Rust port of the TypeScript 7 compiler, pinned in each package's `package.json` (for the workspace packages, in the root `catalog`).

Lint the TS packages with `bun install && bun run lint` from the repo root. It runs Oxlint with the vendored anti-slop rules (`tools/oxlint/anti-slop/`, provenance in its `UPSTREAM.md`). The Effect rules (`tools/oxlint/anti-slop/effect/`) apply to the workspace packages, and Foldkit's `@foldkit/oxlint-plugin` to `run-viewer/src/app/`. Size limits apply everywhere: 500 lines per file (tests too), 250 lines per function and complexity 20 (outside tests, whose bodies read as scripts, as detekt treats them). A file over a limit is split by responsibility, not into arbitrary parts. Fix findings in source. Don't suppress rules or lower severities, and avoid `oxlint-disable` or `eslint-disable` comments. Use one only when no honest fix exists, scope it to a single line and rule, and give the reason on the same line.

JVM code is Kotlin (ADR-0025): write new code in Kotlin and replace existing Java where Kotlin works. A file that must stay Java says why.

Rules that are easy to break:

- Server infrastructure is generic: all server code, scripts and config live in git and work on any Linux host or Mac (`tools/mc.sh sync-server`). The only untracked server inputs are the secrets in `run/site.env` and generated data (world, logs, caches). Change server settings in `server/`, never by hand on one machine.
- Tracked files name roles (server host, Linux client host, Mac client host), never the user's machines, home paths, addresses or names. Which machine runs which set, its ssh name, ports, LaunchAgent labels and checkouts go in the untracked `run/machines.md` (shape: `run/machines.md.example`).
- Nothing privileged (coordinates, RCON, telemetry) or anything F3 shows goes into a model request.
- Never commit secrets. Keys live in `.env`, `run/site.env` and `~/.prime/agent/models.json`.
- Commits are Conventional Commits. Don't push unless asked.
- Agents write new ADRs only in `docs/adr/ai-approved/`. When a decision is extended, update its ADR rather than leaving it stale; an ADR merged into another is deleted and its references repointed; git history keeps it.
- ADRs govern production defaults. A test may break any ADR behind an off-by-default switch; ask the user only before making it the default (`docs/adr/README.md`).
- Keep docs current: a change that makes a doc wrong fixes the doc in the same branch.
- Don't narrate tests in docs: what a test checks is in the test.

## Where things go

- **Status lives in GitHub Issues.** What is broken, unfinished, next or waiting on the user is an issue, not a paragraph in a doc. Link the issue from the doc if a reader needs it.
- **Results, measurements and run notes live outside the repo.** The repo is for code and the docs that explain it. A doc or ADR states what a measurement showed where it matters, without linking a result file.
- **Design docs and ADRs describe the desired state.** They never say "today", "built so far" or "not built yet". An ADR records a decision, not progress.
- **One job per doc.** A doc is a how-to, a reference, an explanation or a tutorial, not a mix. Code that says it already (flags, tests) is not repeated in a doc. `CONTEXT.md` is a glossary only.
- **Working notes stay in `.audit/` or `.scratch/`** (git-ignored). Don't commit them.

## Agent skills

### Issue tracker

GitHub Issues of this repository, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root, with ADRs split into `human-approved/` and `ai-approved/`. See `docs/agents/domain.md`.
