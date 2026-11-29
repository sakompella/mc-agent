# 0003. Paper server that plays like vanilla

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09; the 1536 MB heap maximum by Aditya, 2026-11-29

## Context

The user wanted Paper instead of Fabric on the server, behaving like vanilla.

## Decision

Paper 1.21.11 (build 132, sha256 pinned). Gameplay settings match vanilla; exploits stay exploitable; Paper keeps fixes only for plain bugs with no gameplay use, plus crash and DoS protection. Alternate Current redstone. Anti-xray off. bStats on. Aikar's JVM flags with `-Xms256M -Xmx1536M`: a server's live heap is about 250 to 300 MB, about 55 MB more per player (`docs/results/2026-11-22-client-memory.md`), and G1 grows the heap toward its maximum and rarely gives memory back, so a larger maximum only holds unused memory (Aditya, 2026-11-29). Whitelist enforced, offline mode.

## Consequences

Every changed key is recorded with its reason in `server/PAPER_CONFIG.md`.

## Evidence

server/PAPER_CONFIG.md
