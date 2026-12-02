# 0012. Hidden Fabric client with a bridge mod

- Status: accepted
- Approved: the user, 2026-10-29

## Context

The agent needs the screen's state as text, frames and input, without a visible window or OS-level input. It plays from text first (ADR-0047).

## Decision

Fabric 1.21.11 with Sodium and Lithium, plus the `lamo` mod, which reads what the screen shows, captures frames and applies input inside the game. A guard process enforces that the window stays hidden.

Minecraft stays on 1.21.11. The 26.x releases need Java 25 and a port of the mod, and give the project nothing it needs. Paper ships no security fixes for 1.21.11; the server stays on it by choice.

## Consequences

Sodium and Lithium were chosen by a renderer benchmark: at the 30 FPS cap they paced frames like VulkanMod at the same CPU, uncapped they had about 6 to 7 times its render headroom, and a set of extra performance mods gave no measurable gain.
