package dev.clef.bridge.mixin;
import dev.clef.bridge.ClefBridge;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Minecraft.class)
public class MinecraftMixin {
 @Inject(method="runTick", at=@At("HEAD"))
 private void clef$frameStart(boolean render, CallbackInfo ci) { ClefBridge.frameStart(); }
 @Inject(method="runTick", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V"))
 private void clef$capture(boolean render, CallbackInfo ci) { if(render) ClefBridge.capture(); }
 @Inject(method="tick", at=@At("HEAD"))
 private void clef$input(CallbackInfo ci) { ClefBridge.tick(); }
 @Inject(method="close", at=@At("HEAD"))
 private void clef$close(CallbackInfo ci) { ClefBridge.close(); }
}
