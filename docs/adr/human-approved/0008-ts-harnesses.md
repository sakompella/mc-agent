# 0008. TypeScript harnesses on pi-durable, blocking and non-blocking

- Status: superseded by [0020](0020-async-agent-only.md). (Earlier, the line "Python stays the reference" was superseded by [0018](0018-async-ts-harness-is-the-agent.md).)
- Date: 2026-10-09
- Approved by: the user, 2026-10-09 (request parity relaxed to "generally similar" the same day)

## Context

The user asked for a Bun port on `@earendil-works/pi-durable`, and a harness without blocking tool calls in the style of Unreal Agent.

## Decision

Two TS harnesses: blocking (`agent-ts-blocking/`) and async (`agent-ts/`). At each decision, both send a request generally similar to v0.1's (the same prompt files, one frame, the objective, the last 5 steps, a JSON reply, one action). Exact byte parity isn't required. Async keeps background presses, completion events and steering.

## Consequences

Python stays the reference until a TS harness matches it live.

## Evidence

agent-ts/README.md
