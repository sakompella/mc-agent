package dev.lamo

import net.fabricmc.loader.api.FabricLoader
import org.objectweb.asm.tree.ClassNode
import org.spongepowered.asm.mixin.extensibility.IMixinConfigPlugin
import org.spongepowered.asm.mixin.extensibility.IMixinInfo

/**
 * Chooses renderer-specific mixins. Mixin names here must match the config file. Every other mixin applies on both renderers. A VulkanMod mixin that fails
 * require = 1 still fails loudly at load.
 */
class LamoMixinPlugin : IMixinConfigPlugin {
    private val vulkanLoaded = FabricLoader.getInstance().isModLoaded("vulkanmod")

    override fun shouldApplyMixin(targetClassName: String, mixinClassName: String) = appliesToRenderer(mixinClassName, vulkanLoaded)

    override fun onLoad(mixinPackage: String) {}

    override fun getRefMapperConfig(): String? = null

    override fun acceptTargets(myTargets: Set<String>, otherTargets: Set<String>) {}

    override fun getMixins(): List<String>? = null

    override fun preApply(targetClassName: String, targetClass: ClassNode, mixinClassName: String, mixinInfo: IMixinInfo) {}

    override fun postApply(targetClassName: String, targetClass: ClassNode, mixinClassName: String, mixinInfo: IMixinInfo) {}

    companion object {
        private const val MIXIN_PACKAGE = "dev.lamo.mixin."
        private val OPENGL_ONLY = setOf("WindowGlSwapIntervalMixin", "DrawOnDemandMixin", "DrawOnDemandSwapMixin").map { MIXIN_PACKAGE + it }.toSet()
        private val VULKAN_ONLY = setOf(MIXIN_PACKAGE + "WindowVulkanVsyncMixin", MIXIN_PACKAGE + "VulkanGlfwInitMixin")

        internal fun appliesToRenderer(mixinClassName: String, vulkanLoaded: Boolean) =
            when (mixinClassName) {
                in OPENGL_ONLY -> !vulkanLoaded
                in VULKAN_ONLY -> vulkanLoaded
                else -> true
            }
    }
}
