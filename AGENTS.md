# AGENTS.md

`mc-agent-tampering` is the whole project: a Minecraft agent that plays from screenshots, plus the hidden client, the bridge mod, the Paper server setup and the evaluation tools. It is one context, not a workspace monorepo. The repo is private.

Start with:

- `CONTEXT.md` for the vocabulary.
- `docs/adr/README.md` for the decisions. Those in `docs/adr/human-approved/` win over `ai-approved/`. Read ADR-0031 before starting workers or committing.
- `docs/README.md` for the docs index, `agent-ts/README.md` for the agent, `docs/V0_1.md` for the v0.1 baseline, `RUNBOOK.md` for commands.

Layout in one line each:

- `agent-ts/` holds the agent: the async agent of `docs/AGENT_DESIGN.md` (stage 1, the offline core and simulator, is built, and it plays live through the current bridge). The goal-first loop and the blocking harness are gone (ADR-0020); tag `harnesses-final` has both, and tag `v0.1` has the Python loop.
- `liveeval/` is the Python evaluator. It scores any agent in the real game (`python -m liveeval gold`). `eval/` is the offline eval set.

Checks, from the repo root. None needs the game.

```sh
python -m unittest discover -s liveeval/tests -t .
(cd agent-ts && bun run check && bun test --timeout 20000)
(cd tools && python -m unittest discover -s . -p "test_*.py")
```

Lint both TS packages with `bun install && bun run lint` from the repo root. It runs Oxlint with the vendored anti-slop rules (`tools/oxlint/anti-slop/`, provenance in its `UPSTREAM.md`). The root `package.json` holds lint tooling only. Fix findings in source. Don't suppress rules or lower severities, and avoid `oxlint-disable` or `eslint-disable` comments. Use one only when no honest fix exists, scope it to a single line and rule, and give the reason on the same line.

JVM code is Kotlin (ADR-0025): write new code in Kotlin and replace existing Java where Kotlin works. A file that must stay Java says why.

Rules that are easy to break:

- Minecraft clients run only on the M4. The server runs on whichever host `run/site.env` points at (ADR-0040; which machine holds which role is in `RUNBOOK.md` and `CONTEXT.md`). Nothing Minecraft runs on the M5 macOS.
- Server infrastructure is generic: all server code, scripts and config live in git and work on any Linux host or Mac (`tools/mc.sh sync-server`). The only untracked server inputs are the secrets in `run/site.env` and generated data (world, logs, caches). Change server settings in `server/`, never by hand on one machine.
- Nothing privileged (coordinates, RCON, telemetry) goes into a model request.
- Never commit secrets. Keys live in `.env`, `run/site.env` and `~/.prime/agent/models.json`.
- Commits are Conventional Commits. Don't push unless asked.
- Agents write new ADRs only in `docs/adr/ai-approved/`.

## Agent skills

### Issue tracker

GitHub Issues on `sakompella/mc-agent-tampering`, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root, with ADRs split into `human-approved/` and `ai-approved/`. See `docs/agents/domain.md`.
