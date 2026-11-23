package dev.lamo

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class LamoMixinPluginTest {
    @Test
    fun renderersSelectTheirVsyncAndInitHooks() {
        for (name in listOf("WindowGlSwapIntervalMixin", "DrawOnDemandMixin", "DrawOnDemandSwapMixin")) {
            assertTrue(LamoMixinPlugin.appliesToRenderer(P + name, false))
            assertFalse(LamoMixinPlugin.appliesToRenderer(P + name, true))
        }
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

    @Test
    fun switchesAreOffUnlessExactlyTrue() {
        assertTrue(LamoMixinPlugin.parseSwitch("p", "true"))
        assertFalse(LamoMixinPlugin.parseSwitch("p", "false"))
        assertFalse(LamoMixinPlugin.parseSwitch("p", null))
        assertThrows(IllegalArgumentException::class.java) { LamoMixinPlugin.parseSwitch("p", "TRUE") }
    }

    private companion object {
        const val P = "dev.lamo.mixin."
    }
}
