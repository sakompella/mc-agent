# 0025. Kotlin for the client mod and server plugins

- Status: accepted
- Date: 2026-10-12
- Approved by: the user, 2026-10-12

## Context

The client mod (`mod/`) is Kotlin. The only server plugin, `server-plugin/lamo-telemetry` (ADR-0010), is Java. Two JVM languages means two sets of style, build setup and review habits for code that does similar work.

## Decision

New JVM code for this project is Kotlin, in the client mod and in Paper server plugins. Mixin classes stay Java, because Mixin requires it. `lamo-telemetry` gets ported to Kotlin (issue #2); until then it stays as it is.

## Consequences

The plugin port must keep the scoring data ADR-0010 relies on byte-compatible, or `liveeval` changes with it.
