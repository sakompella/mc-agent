@file:JvmName("Probe")

package harness

import com.google.gson.JsonParser
import java.util.zip.ZipFile
import kotlin.system.exitProcess
import org.objectweb.asm.ClassReader
import org.objectweb.asm.Opcodes
import org.objectweb.asm.Type
import org.objectweb.asm.tree.AbstractInsnNode
import org.objectweb.asm.tree.AnnotationNode
import org.objectweb.asm.tree.ClassNode
import org.objectweb.asm.tree.FieldInsnNode
import org.objectweb.asm.tree.MethodInsnNode
import org.objectweb.asm.tree.MethodNode
import org.objectweb.asm.tree.TypeInsnNode
import org.spongepowered.asm.launch.MixinBootstrap
import org.spongepowered.asm.mixin.MixinEnvironment
import org.spongepowered.asm.mixin.Mixins

private const val MIXIN_DIR = "dev/lamo/mixin/"
private const val MIXIN_ANNOTATION = "Lorg/spongepowered/asm/mixin/Mixin;"

private fun isLamoMember(name: String) = "lamo$" in name || name.startsWith("lamo")

private fun targetsOf(mixin: AnnotationNode): Set<String> =
    mixin.values
        .chunked(2)
        .filter { (key, _) -> key == "value" || key == "targets" }
        .flatMap { (_, list) -> (checkNotNull(list) as List<*>).map { if (it is Type) it.internalName else (checkNotNull(it) as String).replace('.', '/') } }
        .toSet()

/** Every class in the jar's mixin package: its simple name, and the classes it targets (null if it is not a mixin). */
private fun mixinPackage(jarPath: String): Map<String, Set<String>?> =
    ZipFile(jarPath).use { jar ->
        jar.entries()
            .asSequence()
            .filter { it.name.startsWith(MIXIN_DIR) && it.name.endsWith(".class") }
            .associate { entry ->
                val node = ClassNode().also { ClassReader(jar.getInputStream(entry)).accept(it, ClassReader.SKIP_CODE) }
                val mixin = node.invisibleAnnotations?.firstOrNull { it.desc == MIXIN_ANNOTATION }
                entry.name.removePrefix(MIXIN_DIR).removeSuffix(".class") to mixin?.let(::targetsOf)
            }
    }

/** The mixin names the jar's own lamo.mixins.json lists. */
private fun listedMixins(jarPath: String): Set<String> =
    ZipFile(jarPath).use { jar ->
        val config = jar.getInputStream(jar.getEntry("lamo.mixins.json")).reader().use { JsonParser.parseReader(it).asJsonObject }
        config.getAsJsonArray("client").map { it.asString }.toSet()
    }

private fun startMixin(mixinNames: Set<String>): MixinEnvironment {
    val config =
        """{"required":true,"package":"dev.lamo.mixin","compatibilityLevel":"JAVA_21","client":[${mixinNames.joinToString(",") { "\"$it\"" }}],"injectors":{"defaultRequire":1}}"""
    OfflineWorld.resources["offline.mixins.json"] = config.toByteArray()
    System.setProperty("mixin.service", OfflineService::class.java.name)
    MixinBootstrap.init()
    MixinEnvironment.getDefaultEnvironment().setSide(MixinEnvironment.Side.CLIENT)
    Mixins.addConfiguration("offline.mixins.json")
    val gotoPhase = MixinEnvironment::class.java.getDeclaredMethod("gotoPhase", MixinEnvironment.Phase::class.java)
    gotoPhase.isAccessible = true
    gotoPhase.invoke(null, MixinEnvironment.Phase.INIT)
    gotoPhase.invoke(null, MixinEnvironment.Phase.DEFAULT)
    return MixinEnvironment.getCurrentEnvironment()
}

/**
 * Handlers that cancel their method at its head, so the original body never runs: the method calling it must return before calling anything of its own class's
 * world.
 */
private val HEAD_CANCELS = setOf("lamo\$noButtons")

private fun callsHeadCancel(node: ClassNode) =
    node.methods.count { method -> method.instructions.any { it is MethodInsnNode && HEAD_CANCELS.any(it.name::endsWith) } }

private const val CALLBACK_INFO = "org/spongepowered/asm/mixin/injection/callback/CallbackInfo"

/** Names the methods that call a head-cancelling handler but reach a call to something else before their first return. */
private fun cancelsNotAtHead(node: ClassNode): List<String> =
    node.methods
        .filter { method ->
            method.instructions.any { it is MethodInsnNode && HEAD_CANCELS.any(it.name::endsWith) }
        }
        .filter { method ->
            val beforeReturn = method.instructions.takeWhile { it.opcode !in Opcodes.IRETURN..Opcodes.RETURN }
            beforeReturn.any { it is MethodInsnNode && it.owner != node.name && it.owner != CALLBACK_INFO }
        }
        .map { it.name }

/** What one instruction points at: the class [owner], and for a method or field its [name] and [desc]. */
private class Reference(val owner: String, val name: String?, val desc: String?)

private fun referenceOf(insn: AbstractInsnNode): Reference? =
    when (insn) {
        is MethodInsnNode -> Reference(insn.owner, insn.name, insn.desc)
        is FieldInsnNode -> Reference(insn.owner, insn.name, insn.desc)
        is TypeInsnNode -> Reference(insn.desc, null, null)
        else -> null
    }

/** What the handler code Mixin added points at: classes of the mixin package, which do not exist at run time, and members of the target that are not there. */
private class HandlerRefs(val mixinRefs: Set<String>, val unresolved: Set<String>)

private fun isDeclared(node: ClassNode, insn: AbstractInsnNode, name: String, desc: String?) =
    if (insn is MethodInsnNode) node.methods.any { it.name == name && it.desc == desc } else node.fields.any { it.name == name && it.desc == desc }

private fun handlerRefs(node: ClassNode, added: List<MethodNode>, target: String): HandlerRefs {
    val mixinRefs = linkedSetOf<String>()
    val unresolved = linkedSetOf<String>()
    for (method in added) {
        for (insn in method.instructions) {
            val ref = referenceOf(insn) ?: continue
            if (ref.owner.startsWith(MIXIN_DIR)) mixinRefs += "${method.name} -> ${ref.owner}" + ref.name?.let { ".$it" }.orEmpty()
            val name = ref.name
            if (name != null && ref.owner == target && !isDeclared(node, insn, name, ref.desc)) unresolved += "${method.name} -> ${ref.owner}.$name"
        }
    }
    return HandlerRefs(mixinRefs, unresolved)
}

/** Prints what Mixin did to one target. Returns whether it counts as a failure. */
private fun applyTo(env: MixinEnvironment, target: String): Boolean {
    val before = OfflineWorld.bytes(target)
    if (before == null) {
        println("TARGET $target: FAILED class bytes not found")
        return true
    }
    return try {
        val after = checkNotNull(OfflineWorld.transformer).transformClass(env, target.replace('/', '.'), before)
        val node = ClassNode().also { ClassReader(after).accept(it, 0) }
        val added = node.methods.filter { isLamoMember(it.name) }
        val refs = handlerRefs(node, added, target)
        val notAtHead = cancelsNotAtHead(node)
        val unchanged = before.contentEquals(after)
        println(
            "TARGET $target: ${if (unchanged) "FAILED UNCHANGED" else "TRANSFORMED"}" +
                " interfaces=${node.interfaces.filter { it.startsWith("dev/lamo") }}" +
                " addedMethods=${added.map { it.name }} headCancelCalls=${callsHeadCancel(node)} headCancelsNotAtHead=$notAtHead\n    refsToMixinPackageInHandlerCode=${refs.mixinRefs}\n    selfRefsMissingInTarget=${refs.unresolved}"
        )
        unchanged || refs.mixinRefs.isNotEmpty() || refs.unresolved.isNotEmpty() || notAtHead.isNotEmpty()
    } catch (@Suppress("TooGenericExceptionCaught") t: Throwable) { // the probe reports whatever a target throws and goes on to the next
        println("TARGET $target: FAILED ${t.javaClass.name}: ${t.message?.lines()?.firstOrNull().orEmpty()}")
        generateSequence(t.cause) { it.cause }.forEach { println("    caused by ${it.javaClass.name}: ${it.message?.lines()?.firstOrNull().orEmpty()}") }
        true
    }
}

/**
 * usage: Probe lamo.jar minecraft-intermediary.jar [excludedMixinSimpleName]... Applies every mixin in the lamo jar's mixin package to its target class bytes
 * and reports what Mixin did.
 */
fun main(args: Array<String>) {
    val failures = ZipFile(args[0]).use { lamo -> ZipFile(args[1]).use { minecraft -> probe(args, listOf(lamo, minecraft)) } }
    exitProcess(if (failures == 0) 0 else 1)
}

/** Applies the mixins with class bytes read from [jars] and answers the number of failures. */
private fun probe(args: Array<String>, jars: List<ZipFile>): Int {
    OfflineWorld.jars = jars
    val inPackage = mixinPackage(args[0])
    val notMixins = inPackage.filterValues { it == null }.keys
    val unlisted = inPackage.keys - notMixins - listedMixins(args[0])
    val missing = listedMixins(args[0]) - inPackage.keys
    println("classesInMixinPackageThatAreNotMixins=$notMixins mixinsMissingFromConfig=$unlisted configEntriesWithoutClass=$missing")
    val targetsByMixin = inPackage.mapNotNull { (name, targets) -> targets?.let { name to it } }.toMap() - args.drop(2).toSet()
    val env = startMixin(targetsByMixin.keys)
    val targets = targetsByMixin.values.flatten().toSet()
    val failures = targets.count { applyTo(env, it) } + notMixins.size + unlisted.size + missing.size + if (targets.isEmpty()) 1 else 0
    println("mixins=${targetsByMixin.keys}")
    println("targets=${targets.size} failures=$failures")
    return failures
}
