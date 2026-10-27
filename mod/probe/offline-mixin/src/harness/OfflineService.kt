package harness

import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.URL
import java.util.zip.ZipFile
import org.objectweb.asm.ClassReader
import org.objectweb.asm.tree.ClassNode
import org.spongepowered.asm.launch.platform.container.ContainerHandleVirtual
import org.spongepowered.asm.launch.platform.container.IContainerHandle
import org.spongepowered.asm.mixin.transformer.IMixinTransformer
import org.spongepowered.asm.mixin.transformer.IMixinTransformerFactory
import org.spongepowered.asm.service.IAdviceProvider
import org.spongepowered.asm.service.IClassBytecodeProvider
import org.spongepowered.asm.service.IClassProvider
import org.spongepowered.asm.service.IClassTracker
import org.spongepowered.asm.service.IFeatureValidator
import org.spongepowered.asm.service.IMixinAuditTrail
import org.spongepowered.asm.service.IMixinInternal
import org.spongepowered.asm.service.ITransformerProvider
import org.spongepowered.asm.service.MixinServiceAbstract

/** What the probe feeds the service: class bytes come from these jars, the mixin config from [resources]. */
object OfflineWorld {
    var jars: List<ZipFile> = emptyList()
    val resources = HashMap<String, ByteArray>()
    lateinit var transformer: IMixinTransformer

    fun bytes(internalName: String): ByteArray? {
        val path = internalName.replace('.', '/') + ".class"
        for (jar in jars) {
            val entry = jar.getEntry(path) ?: continue
            return jar.getInputStream(entry).use { it.readAllBytes() }
        }
        return ClassLoader.getSystemResourceAsStream(path)?.use { it.readAllBytes() }
    }
}

/** Minimal Mixin service: class bytes come from [OfflineWorld], nothing is launched. */
class OfflineService : MixinServiceAbstract(), IClassProvider, IClassBytecodeProvider, IClassTracker {
    private val primary = ContainerHandleVirtual("offline")

    override fun getName() = "Offline"

    override fun isValid() = true

    override fun offer(internal: IMixinInternal) {
        super.offer(internal)
        if (internal is IMixinTransformerFactory) OfflineWorld.transformer = internal.createTransformer()
    }

    override fun getClassProvider(): IClassProvider = this

    override fun getBytecodeProvider(): IClassBytecodeProvider = this

    override fun getTransformerProvider(): ITransformerProvider? = null

    override fun getClassTracker(): IClassTracker = this

    override fun getAuditTrail(): IMixinAuditTrail? = null

    override fun getFeatureValidator(): IFeatureValidator = IFeatureValidator.ALLOW_ALL

    override fun getAdviceProvider(): IAdviceProvider = IAdviceProvider.GENERIC

    override fun getPlatformAgents(): Collection<String> = emptyList()

    override fun getPrimaryContainer(): IContainerHandle = primary

    override fun getResourceAsStream(name: String): InputStream? =
        OfflineWorld.resources[name]?.let(::ByteArrayInputStream) ?: OfflineService::class.java.classLoader.getResourceAsStream(name)

    @Suppress("OVERRIDE_DEPRECATION") // IMixinService.getClassPath is deprecated but abstract
    override fun getClassPath(): Array<URL> = emptyArray()

    override fun findClass(name: String): Class<*> = Class.forName(name)

    override fun findClass(name: String, initialize: Boolean): Class<*> = Class.forName(name, initialize, OfflineService::class.java.classLoader)

    override fun findAgentClass(name: String, initialize: Boolean): Class<*> = findClass(name, initialize)

    override fun getClassNode(name: String): ClassNode = getClassNode(name, true, 0)

    override fun getClassNode(name: String, runTransformers: Boolean): ClassNode = getClassNode(name, runTransformers, 0)

    override fun getClassNode(name: String, runTransformers: Boolean, flags: Int): ClassNode {
        val data = OfflineWorld.bytes(name) ?: throw ClassNotFoundException(name)
        return ClassNode().also { ClassReader(data).accept(it, flags) }
    }

    override fun registerInvalidClass(className: String) {}

    override fun isClassLoaded(className: String) = false

    override fun getClassRestrictions(className: String) = ""
}
