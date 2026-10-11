package dev.lamo.mixin;

import dev.lamo.HeightGridReader;
import java.nio.ByteBuffer;
import net.minecraft.client.renderer.fog.FogRenderer;
import org.joml.Vector4f;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(FogRenderer.class)
public class FogRendererMixin {
 /** setupFog writes the world's fog here once per frame, before the world is drawn (the constructor writes an empty buffer once). */
 @Inject(require=1, method="updateBuffer", at=@At("HEAD"))
 private void lamo$fogSet(ByteBuffer buffer, int offset, Vector4f color, float environmentalStart, float environmentalEnd, float renderDistanceStart, float renderDistanceEnd, float skyEnd, float cloudEnd, CallbackInfo ci) {
  HeightGridReader.fogSet(environmentalEnd, renderDistanceEnd);
 }
}
