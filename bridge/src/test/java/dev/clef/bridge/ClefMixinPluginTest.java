package dev.clef.bridge;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class ClefMixinPluginTest {
 private static final String P = "dev.clef.bridge.mixin.";
 @Test void renderersSelectTheirVsyncAndInitHooks() {
  assertTrue(ClefMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", false));
  assertFalse(ClefMixinPlugin.appliesToRenderer(P + "WindowGlSwapIntervalMixin", true));
  for (String name : new String[]{"WindowVulkanVsyncMixin", "VulkanGlfwInitMixin"}) {
   assertTrue(ClefMixinPlugin.appliesToRenderer(P + name, true));
   assertFalse(ClefMixinPlugin.appliesToRenderer(P + name, false));
  }
 }
 @Test void safetyHooksAreNeverRendererFiltered() {
  for (boolean vulkan : new boolean[]{true, false}) {
   for (String name : new String[]{"WindowMixin", "WindowSizingMixin", "GlxMixin", "InputConstantsMixin", "MinecraftMixin", "GameNarratorMixin"}) {
    assertTrue(ClefMixinPlugin.appliesToRenderer(P + name, vulkan), name);
   }
  }
 }
}
