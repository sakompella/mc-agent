package dev.lamo.mixin;

import com.mojang.blaze3d.buffers.GpuBufferSlice;
import com.mojang.blaze3d.resource.GraphicsResourceAllocator;
import dev.lamo.HeightGridReader;
import net.minecraft.client.Camera;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.renderer.LevelRenderer;
import org.joml.Matrix4f;
import org.joml.Vector4f;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(LevelRenderer.class)
public class LevelRendererMixin {
 /** GameRenderer.renderLevel passes the final view and projection here: FOV, bobbing, hurt tilt and the portal/nausea warp are applied. */
 @Inject(require=1, method="renderLevel", at=@At("HEAD"))
 private void lamo$viewDrawn(GraphicsResourceAllocator allocator, DeltaTracker deltaTracker, boolean outline, Camera camera, Matrix4f view, Matrix4f projection, Matrix4f cullingProjection, GpuBufferSlice fog, Vector4f fogColor, boolean sky, CallbackInfo ci) {
  HeightGridReader.viewDrawn(camera, view, projection);
 }
}
