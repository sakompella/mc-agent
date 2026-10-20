# 0025. Kotlin for the client mod and server plugins

- Status: accepted
- Date: 2026-10-15
- Approved by: the user, 2026-10-15; updated 2026-10-19 with the mixin finding of ADR-0025, approved by the user

## Context

The client mod (`mod/`) was Kotlin apart from its mixins, and the only server plugin, `server-plugin/lamo-telemetry` (ADR-0010), was Java. Two JVM languages means two sets of style, build setup and review habits for code that does similar work.

Fabric's Kotlin guide says mixin classes cannot be Kotlin files, and Mixin documents no Kotlin support. A prototype (branch `prototype/kotlin-mixin`, `.audit/ticket-program/reports/kotlin-mixin-probe.md`) ported five mixins of different kinds: the mod built, an offline Mixin run applied them all, and the live client started, served frames and walked on `/input`.

## Decision

JVM code in this project is Kotlin, the mod's mixins included. New code is written in Kotlin. A file may stay Java only where Kotlin can't be made to work, and that file says why; today no file needs to.

Kotlin mixins follow the rules in `mod/README.md` ("Kotlin mixins"), which keep them in the shapes Mixin accepts: for example, a mixin for static targets is a file facade with only private functions, never a `companion object`.

## Consequences

- All Java is gone: the 23 mixins (#17), the `lamo-telemetry` plugin (#2) and the timing probes in `tools/probe/`. The plugin port kept the scoring data ADR-0010 relies on byte-compatible.
- Kotlin mixins work in this setup, not with support from Fabric or Mixin. `./gradlew offlineMixinProbe` (part of `check`) applies every mixin except the VulkanMod one without the game, so a break shows in the build. Mixin merges a Kotlin mixin's `kotlin.Metadata` into the target class, so Kotlin reflection on a patched Minecraft class may see it; the mod does not use Kotlin reflection on Minecraft classes.
- `@Unique` and `@ModifyVariable` without `argsOnly` are unused here and so untested.

## Evidence

ADR-0025 (merged into this one), `.audit/ticket-program/reports/kotlin-mixin-probe.md`, live checks `logs/kotlin-mixin-live-20261015-035302` and `logs/t17-live-20261016-030516`.
