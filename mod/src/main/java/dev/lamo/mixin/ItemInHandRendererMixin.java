package dev.lamo.mixin;

import com.mojang.blaze3d.vertex.PoseStack;
import dev.lamo.HeightGridReader;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.client.renderer.ItemInHandRenderer;
import net.minecraft.client.renderer.SubmitNodeCollector;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ItemInHandRenderer.class)
public class ItemInHandRendererMixin {
 @Inject(require=1, method="renderHandsWithItems", at=@At("HEAD"))
 private void lamo$handDrawn(float tick, PoseStack pose, SubmitNodeCollector collector, LocalPlayer player, int light, CallbackInfo ci) {
  HeightGridReader.beginHands(tick);
 }
 @Inject(require=1, method="renderHandsWithItems", at=@At("RETURN"))
 private void lamo$handsDone(float tick, PoseStack pose, SubmitNodeCollector collector, LocalPlayer player, int light, CallbackInfo ci) {
  HeightGridReader.endHands();
 }

 @Inject(require=1, method="renderMap", at=@At("HEAD"))
 private void lamo$mapDrawn(PoseStack pose, SubmitNodeCollector collector, int light, net.minecraft.world.item.ItemStack item, CallbackInfo ci) {
  HeightGridReader.fullScreenOverlayDrawn();
 }
}
