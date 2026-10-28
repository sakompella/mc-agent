# 0005. The agent player's name is per set; the default set's is `lamo`

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09
- Amended by the user, 2026-10-22: the name is per set, not fixed to `lamo`.

## Context

The user renamed the bot from ClefBot. On 2026-10-22 he planned several sets on one host, each a server with its own client. The server runs in offline mode, where a name is only a label and a second client with the same name kicks the first.

## Decision

Each set's player has its own name, such as `lamo_a` and `lamo_b`. Minecraft names allow letters, digits and `_`, 3 to 16 characters, so no hyphen. The name identifies the set, not the run: the run id stays the identity in run records and telemetry. Run details stay out of the name, because the agent sees its own name in chat and join lines.

The default set's name is `lamo`, a play on "LM" (language model). It lives in `client/player_name.txt`; another set's name is `MC_PLAYER` in its settings file, `run/sets/NAME.env`. Code reads it from there.

## Consequences

Offline-mode UUIDs come from the name, so renaming makes a new player. Several sets need a name per set in the telemetry plugin, liveeval and `tools/mc.sh`, and a whitelist entry on each server: `tools/mc.sh` and liveeval take it from the set's settings file, `sync-server` gives it to the telemetry plugin, and `tools/src/setup-server.ts` whitelists it.

## Evidence

client/player_name.txt, run/set.env.example, tools/src/site.ts
