# 0025. Kotlin for the client mod and server plugins

- Status: accepted
- Date: 2026-10-15
- Approved by: the user, 2026-10-15

## Context

The client mod (`mod/`) is Kotlin apart from its mixins. The only server plugin, `server-plugin/lamo-telemetry` (ADR-0010), is Java. Two JVM languages means two sets of style, build setup and review habits for code that does similar work.

## Decision

JVM code in this project is Kotlin. New code is written in Kotlin, and existing Java is replaced with Kotlin as far as it can be: the `lamo-telemetry` plugin (issue #2), the timing probes in `tools/probe/`, and the mod's mixins. A file stays Java only where Kotlin can't be made to work (Mixin is the likely case), and that file says why.

## Consequences

The plugin port must keep the scoring data ADR-0010 relies on byte-compatible, or `liveeval` changes with it.
