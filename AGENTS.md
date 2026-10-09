# AGENTS.md

`mc-agent-tampering` is the whole project: a Minecraft agent that plays from screenshots, plus the hidden client, the bridge mod, the Paper server setup and the evaluation tools. It is one context, not a workspace monorepo. The repo is private.

Start with:

- `CONTEXT.md` for the vocabulary.
- `docs/OWNER_RULES.md` for the owner's standing rules. The binding decisions are in `docs/adr/human-approved/`.
- `docs/README.md` for the docs index, `docs/V0_1.md` for the current agent, `RUNBOOK.md` for commands.

Rules that are easy to break:

- Minecraft clients run only on the M4. The server runs in the `mac-b-vm` VM on the M5. Nothing Minecraft runs on the M5 macOS.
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
