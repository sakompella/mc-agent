# 0003. Paper server that plays like vanilla

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

The user wanted Paper instead of Fabric on the server, behaving like vanilla.

## Decision

Paper 1.21.11 (build 132, sha256 pinned). Gameplay settings match vanilla; exploits stay exploitable; Paper keeps fixes only for plain bugs with no gameplay use, plus crash and DoS protection. Alternate Current redstone. Anti-xray off. bStats on. Aikar's JVM flags with `-Xms256M -Xmx3G`. Whitelist enforced, offline mode.

## Consequences

Every changed key is recorded with its reason in `server/PAPER_CONFIG.md`.

## Evidence

server/PAPER_CONFIG.md
