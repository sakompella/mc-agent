package dev.lamo.mixin;

import net.minecraft.client.Camera;
import net.minecraft.client.renderer.GameRenderer;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(GameRenderer.class)
public interface GameRendererAccessor {
 /** The vertical field of view the world is drawn with, sprint and effects included (what renderLevel passes: useFovSetting = true). */
 @Invoker("getFov") float lamoFov(Camera camera, float partialTick, boolean useFovSetting);
}
