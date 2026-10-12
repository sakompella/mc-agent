package dev.lamo.mixin;

import com.mojang.blaze3d.vertex.PoseStack;
import dev.lamo.HeightGridReader;
import net.minecraft.client.renderer.SubmitNodeCollector;
import net.minecraft.client.renderer.item.ItemStackRenderState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ItemStackRenderState.class)
public class ItemStackRenderStateMixin {
 @Inject(require=1, method="submit", at=@At("HEAD"))
 private void lamo$itemBounds(PoseStack pose, SubmitNodeCollector collector, int light, int overlay, int outline, CallbackInfo ci) {
  HeightGridReader.handItemDrawn((ItemStackRenderState)(Object)this, pose);
 }
}
