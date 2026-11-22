package dev.lamo.mixin

import dev.lamo.HiddenMode
import dev.lamo.Lamo
import dev.lamo.NANOS_PER_MS
import net.minecraft.client.Minecraft
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.Redirect
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable

@Mixin(Minecraft::class)
class MinecraftMixin {
    private var `lamo$displayStart`: Long = 0L

    @Inject(require = 1, method = ["runTick"], at = [At("HEAD")])
    private fun `lamo$frameStart`(render: Boolean, ci: CallbackInfo) {
        Lamo.frameStart()
    }

    @Inject(
        require = 1,
        method = ["runTick"],
        at = [At(value = "INVOKE", target = "Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V")],
    )
    private fun `lamo$capture`(render: Boolean, ci: CallbackInfo) {
        if (render) Lamo.capture()
        `lamo$displayStart` = System.nanoTime()
    }

    @Inject(
        require = 1,
        method = ["runTick"],
        at =
            [
                At(
                    value = "INVOKE",
                    target = "Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V",
                    shift = At.Shift.AFTER,
                )
            ],
    )
    private fun `lamo$displayTime`(render: Boolean, ci: CallbackInfo) {
        Lamo.displayMs = (System.nanoTime() - `lamo$displayStart`) / NANOS_PER_MS
    }

    @Inject(require = 1, method = ["tick"], at = [At("HEAD")])
    private fun `lamo$input`(ci: CallbackInfo) {
        Lamo.tick()
    }

    @Inject(require = 1, method = ["close"], at = [At("HEAD")])
    private fun `lamo$close`(ci: CallbackInfo) {
        Lamo.close()
    }

    // Hidden windows never get OS focus. Report virtual focus so the game does not pause or throttle;
    // InputConstantsMixin keeps the "grabbed" mouse from touching the OS cursor.
    @Inject(require = 1, method = ["isWindowActive"], at = [At("HEAD")], cancellable = true)
    private fun `lamo$virtualFocus`(cir: CallbackInfoReturnable<Boolean>) {
        if (HiddenMode.enabled()) cir.setReturnValue(true)
    }

    // The constructor has two native warning dialogs (tinyfd_messageBox); both would show a window.
    @Redirect(require = 2, method = ["<init>"], at = [At(value = "INVOKE", target = HiddenMode.TINYFD_MESSAGE_BOX)])
    private fun `lamo$noStartupDialogs`(
        title: CharSequence?,
        message: CharSequence?,
        dialogType: CharSequence,
        iconType: CharSequence,
        defaultButton: Boolean,
    ): Boolean = HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton)
}
