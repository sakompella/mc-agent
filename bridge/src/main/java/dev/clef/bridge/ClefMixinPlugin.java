package dev.clef.bridge;

import net.fabricmc.loader.api.FabricLoader;
import org.objectweb.asm.tree.ClassNode;
import org.spongepowered.asm.mixin.extensibility.IMixinConfigPlugin;
import org.spongepowered.asm.mixin.extensibility.IMixinInfo;

import java.util.List;
import java.util.Set;

/**
 * Chooses renderer-specific mixins. Mixin names here must match the config file. Every other mixin
 * applies on both renderers. A VulkanMod mixin that fails require = 1 still fails loudly at load.
 */
public final class ClefMixinPlugin implements IMixinConfigPlugin {
    private static final String MIXIN_PACKAGE = "dev.clef.bridge.mixin.";
    private static final Set<String> OPENGL_ONLY = Set.of(MIXIN_PACKAGE + "WindowGlSwapIntervalMixin");
    private static final Set<String> VULKAN_ONLY = Set.of(
        MIXIN_PACKAGE + "WindowVulkanVsyncMixin",
        MIXIN_PACKAGE + "VulkanGlfwInitMixin");

    private final boolean vulkanLoaded = FabricLoader.getInstance().isModLoaded("vulkanmod");

    @Override
    public boolean shouldApplyMixin(String targetClassName, String mixinClassName) {
        return appliesToRenderer(mixinClassName, vulkanLoaded);
    }

    static boolean appliesToRenderer(String mixinClassName, boolean vulkanLoaded) {
        if (OPENGL_ONLY.contains(mixinClassName)) return !vulkanLoaded;
        if (VULKAN_ONLY.contains(mixinClassName)) return vulkanLoaded;
        return true;
    }

    @Override public void onLoad(String mixinPackage) {}
    @Override public String getRefMapperConfig() { return null; }
    @Override public void acceptTargets(Set<String> myTargets, Set<String> otherTargets) {}
    @Override public List<String> getMixins() { return null; }
    @Override public void preApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {}
    @Override public void postApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {}
}
