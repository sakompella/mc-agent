# 0005. The agent player is `lamo`

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

The user renamed the bot from ClefBot.

## Decision

The player is `lamo`, a play on "LM" (language model). The name lives only in `client/player_name.txt`; code reads it from there.

## Consequences

Offline-mode UUIDs come from the name, so renaming makes a new player.

## Evidence

client/player_name.txt
