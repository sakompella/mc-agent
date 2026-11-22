# 0049. A director outside the game runs the swarm

- Status: accepted
- Date: 2026-11-21
- Approved by: none yet (agent decision, recording Aditya's design of 2026-11-21)

## Context

Team runs (ADR-0048) put several of our agents on one world with the game's chat and a shared folder, but someone has to choose the objective, start the run, watch it and tell people how it goes. RuneBench's swarms run best with one model that sits outside the players and fixes the code that drives them. The hackathon (Cerebras, Moonshot Kimi K3.1 Pro, OpenClaw) asks for OpenClaw at the centre of the entry. OpenClaw is a chat gateway with an agent runtime, a terminal UI and chat channels, a scheduler, persistent sessions and memory files, and MCP tools. Aditya, 2026-11-21: one OpenClaw process on the host directs the swarm; the players stay our own agents; people talk to the swarm through OpenClaw. Aditya is the only person who talks to it, so the channel is OpenClaw's own terminal UI and CLI.

## Decision

The swarm's director is one OpenClaw Gateway on the host, not in a player's sandbox. It is not a player.

- **Tools are one MCP server of ours** (`liveeval/src/director-mcp.ts`, run by OpenClaw over stdio). It starts a team run from a base spec with the director's objective, stops it, reads each player's state from the server (position in the numbers the players' own coordinates read shows, health, food, deaths, inventory) and the newest client screen, reads the team's chat log (`chat.jsonl`) and reads and writes `/team`, and reads the score (`live.json`, `team.json`). Everything it keeps is plain files in its state directory. The director speaks in the game's chat as `<director>` (RCON `tellraw` to every player, which players get as a server message) and adds its lines to the chat log; with `team.director` in the spec the roster names it, and players answer it in chat.
- **Runs are ordinary team runs.** The MCP server writes the spec and starts `liveeval run` as a systemd user unit that holds the set's live lock. One run at a time, at most the configured length.
- **The world lasts.** The director's runs play the template it keeps (`team.save_world_as`, ADR-0048) once it exists, so later objectives build on earlier ones. Inventories are not carried.
- **Memory is OpenClaw's.** Its sessions and its workspace's memory files live in a state directory under `~/lamo`, outside git; its standing orders (`tools/director/workspace/AGENTS.md`) are in git. What it keeps accrues: OpenClaw's session maintenance only reports (it archives or prunes nothing), and the director marks a stale note in place, in its memory and in `/team`, rather than deleting it.
- **It checks in on a schedule** (an OpenClaw cron job): what changed since the last check-in, answers to players, reassignments in chat, fixes to shared programs in `/team/tools`, and a post to the chat when something happened.
- **People talk to it in OpenClaw's terminal UI** (`openclaw tui`) or with one message from the shell (`openclaw agent --message`), both in its main session, where the scheduled check-ins also report. Another chat channel (Telegram, for a phone) is config added beside it, not a change to the director.
- **Model:** Claude Sonnet on the Anthropic route. Aditya, 2026-11-21: no Kimi or Cerebras for the director; Cerebras's queue held its turns for minutes or refused them.
- **Fairness and secrets.** The director reads more than a fair player (positions, screens, inventories), as the evaluator does; what it says in chat is something the players may act on, so a run with a director is not comparable with a run without one. No key and no RCON password reaches the model: the MCP server holds them, and OpenClaw gets only the Anthropic route's pair. OpenClaw's shell, browser and web tools are denied.

## Consequences

- A director run is a demonstration and a way to play with people, not a benchmark.
- OpenClaw needs Node 24 and about 1.5 GB; the MCP server starts once per OpenClaw session, so it keeps nothing in memory.
- The chat lives on hp: talking to the director from elsewhere means a shell on hp, or a channel added later.
