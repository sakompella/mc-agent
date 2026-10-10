package dev.lamo

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class LamoMixinPluginTest {
    @Test
    fun renderersSelectTheirVsyncAndInitHooks() {
        assertTrue(LamoMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", false))
        assertFalse(LamoMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", true))
        for (name in listOf("WindowVulkanVsyncMixin", "VulkanGlfwInitMixin")) {
            assertTrue(LamoMixinPlugin.appliesToRenderer(P + name, true))
            assertFalse(LamoMixinPlugin.appliesToRenderer(P + name, false))
        }
    }

    @Test
    fun safetyHooksAreNeverRendererFiltered() {
        for (vulkan in listOf(true, false)) {
            for (name in listOf("WindowMixin", "WindowSizingMixin", "GlxMixin", "InputConstantsMixin", "MinecraftMixin", "GameNarratorMixin")) {
                assertTrue(LamoMixinPlugin.appliesToRenderer(P + name, vulkan), name)
            }
        }
    }

    private companion object {
        const val P = "dev.lamo.mixin."
    }
}
