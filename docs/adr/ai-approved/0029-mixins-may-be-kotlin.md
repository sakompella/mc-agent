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
- A field in a mixin is a `private var`. Non-private properties make getters and setters that get merged into the target class. A `@Shadow` field is the same: `@Shadow private var width: Int = 0` compiles to a plain private field with no accessors, so it needs no `@JvmField`.
- A mixin with both instance and static handlers is two mixins: the class keeps the instance handlers, and a file facade targeting the same class takes the static ones. Give the facade the same `priority` as the class.
- A handler that needs the target instance casts `this` to the target class (`this as Target`), with `@Suppress("CAST_NEVER_SUCCEEDS")`. Kotlin's `Intrinsics` null checks in merged code are harmless: Fabric Language Kotlin puts the standard library on the classpath.
- The build keeps Loom's default `useLegacyMixinAp = false`. tiny-remapper remaps the mixin annotations in the class files, so there is no refmap, for Kotlin or for Java.

## Consequences

This is "works in this setup", not Kotlin support from Fabric or Mixin. Mixin merges a Kotlin mixin's `kotlin.Metadata` annotation into the target class, so Kotlin reflection on a patched Minecraft class may see the mixin's metadata (from the Mixin source, not tested). The mod does not use Kotlin reflection on Minecraft classes.

`mod/README.md` lost its "mixins stay Java" paragraph in #17. Mixin kinds the prototype did not try needed the build and the offline probe to pass when they were ported. Any of them that couldn't be made to work would have stayed Java and said why.

Amended 2026-10-16 (#17): all 23 Java mixins were ported and none stayed Java. `@ModifyArg`, `@ModifyVariable` (`argsOnly`, `index`), `@Shadow` and a `@Mixin(targets = [...], remap = false)` target by string (`VulkanGlfwInitMixin`) work with the shapes above; `javap` on the remapped jar shows the same annotation values and descriptors as the Java build. The offline probe applies every mixin except `VulkanGlfwInitMixin`, because VulkanMod is not on its classpath. `@Unique` and `@ModifyVariable` without `argsOnly` are not used in this mod, so they are untested. Live check of the ported client: `logs/t17-live-20261016-030516`.

## Evidence

Branch `prototype/kotlin-mixin` (offline probe: `mod/probe/offline-mixin/run.sh`, now the Gradle task `offlineMixinProbe`), and `.audit/ticket-program/reports/kotlin-mixin-probe.md`. Live check run directory: `logs/kotlin-mixin-live-20261015-035302`.
