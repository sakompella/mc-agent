# 0029. Mixins may be Kotlin

- Status: accepted
- Date: 2026-10-15
- Approved by: Agent, 2026-10-15 (not yet approved by the user)

## Context

ADR-0025 keeps a file in Java only where Kotlin can't be made to work, and names Mixin as the likely case. `mod/README.md` says mixins stay Java because the Fabric wiki's Kotlin page says "You cannot use kotlin files for mixins". Nobody had tried it in this mod.

The prototype on branch `prototype/kotlin-mixin` ported five mixins to Kotlin: `GameNarratorMixin` (`@Redirect`), `MinecraftMixin` (six `@Inject`, a cancellable `CallbackInfoReturnable`, a private field, a `@Redirect` with `require = 2` on `<init>`), `InputConstantsMixin` (static targets), `KeyMappingAccessor` (`@Accessor`) and `GameRendererAccessor` (`@Invoker`). The mod builds. The remapped jar has intermediary names in the Kotlin mixins' annotations, the same as in the Java ones. An offline Mixin run over the remapped jar applies all of them. The live client loaded that jar: it started (so every `require` count was met), served frames and height grids, and walked forward on a `/input` hold.

## Decision

Mixins in `mod/` may be written in Kotlin, and #17 ports them. They follow these rules:

- A mixin with instance injectors is a `class` (or `abstract class`) whose handlers are `private fun`.
- A mixin whose targets are static is a file facade: `@file:JvmName("<Name>")`, `@file:Mixin(<Target>::class)`, and only `private` top-level functions. Mixin rejects `companion object` and `object` with `@JvmStatic`, because each adds a non-private static field (`Companion`, `INSTANCE`).
- An accessor or invoker is a plain `interface` with abstract functions and an explicit name in `@Accessor("...")` or `@Invoker("...")`. It has no default methods and no companion.
- A field in a mixin is a `private var`. Non-private properties make getters and setters that get merged into the target class.
- The build keeps Loom's default `useLegacyMixinAp = false`. tiny-remapper remaps the mixin annotations in the class files, so there is no refmap, for Kotlin or for Java.

## Consequences

This is "works in this setup", not Kotlin support from Fabric or Mixin. Mixin merges a Kotlin mixin's `kotlin.Metadata` annotation into the target class, so Kotlin reflection on a patched Minecraft class may see the mixin's metadata (from the Mixin source, not tested). The mod does not use Kotlin reflection on Minecraft classes.

`mod/README.md` loses its "mixins stay Java" paragraph when #17 lands. Mixin kinds the prototype did not try (`@ModifyArg`, `@ModifyVariable`, `@Shadow`, `@Unique`, `remap = false` targets in VulkanMod) need the build and the offline probe to pass when they are ported. Any of them that can't be made to work stays Java and says why.

## Evidence

Branch `prototype/kotlin-mixin` (offline probe: `mod/probe/offline-mixin/run.sh`), and `.audit/ticket-program/reports/kotlin-mixin-probe.md`. Live check run directory: `logs/kotlin-mixin-live-20261015-035302`.
