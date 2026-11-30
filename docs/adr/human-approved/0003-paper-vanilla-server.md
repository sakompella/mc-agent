# 0003. Paper server that plays like vanilla

- Status: accepted
- Approved: the user, 2026-11-29

## Context

The server runs Paper instead of Fabric, and should behave like vanilla.

## Decision

Paper 1.21.11 (build 132, sha256 pinned). Gameplay settings match vanilla; exploits stay exploitable; Paper keeps fixes only for plain bugs with no gameplay use, plus crash and DoS protection. Alternate Current redstone. Anti-xray off. bStats on. Whitelist enforced, offline mode.

The JVM runs Aikar's flags with `-Xms256M -Xmx1536M`. A server's live heap is about 250 to 300 MB, plus about 55 MB per player (`docs/results/2026-11-22-client-memory.md`), and G1 grows the heap toward its maximum and rarely gives memory back, so a larger maximum only holds unused memory.

## Consequences

Every changed key is recorded with its reason in `server/PAPER_CONFIG.md`.
