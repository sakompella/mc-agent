package dev.clef.bridge.mixin;

import dev.clef.bridge.HiddenMode;
import net.minecraft.client.GameNarrator;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/** checkStatus shows a native dialog when the narrator fails to start. */
@Mixin(GameNarrator.class)
public abstract class GameNarratorMixin {
 @Redirect(method = "checkStatus", at = @At(value = "INVOKE", target = HiddenMode.TINYFD_MESSAGE_BOX), require = 1)
 private boolean clef$noNarratorDialog(CharSequence title, CharSequence message, CharSequence dialogType, CharSequence iconType, boolean defaultButton) {
  return HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton);
 }
}
