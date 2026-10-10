package dev.clef.bridge

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ClefMixinPluginTest {
    @Test
    fun renderersSelectTheirVsyncAndInitHooks() {
        assertTrue(ClefMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", false))
        assertFalse(ClefMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", true))
        for (name in listOf("WindowVulkanVsyncMixin", "VulkanGlfwInitMixin")) {
            assertTrue(ClefMixinPlugin.appliesToRenderer(P + name, true))
            assertFalse(ClefMixinPlugin.appliesToRenderer(P + name, false))
        }
    }

    @Test
    fun safetyHooksAreNeverRendererFiltered() {
        for (vulkan in listOf(true, false)) {
            for (name in listOf("WindowMixin", "WindowSizingMixin", "GlxMixin", "InputConstantsMixin", "MinecraftMixin", "GameNarratorMixin")) {
                assertTrue(ClefMixinPlugin.appliesToRenderer(P + name, vulkan), name)
            }
        }
    }

    private companion object {
        const val P = "dev.clef.bridge.mixin."
    }
}
