@file:JvmName("WindowBootCrashMixin")
@file:Mixin(value = [Window::class], priority = 1100)

package dev.lamo.mixin

import com.mojang.blaze3d.platform.Window
import dev.lamo.HiddenMode
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Redirect

/*
 * Split out of WindowMixin: a static handler for a static target (bootCrash) can only be a
 * file-facade mixin (ADR-0029), and WindowMixin is a class. The priority is WindowMixin's 1100, where
 * this redirect lived, so its order against VulkanMod's Window mixin is unchanged.
 */

// Vanilla shows a native dialog before throwing WindowInitFailed; log to stderr instead.
@Redirect(method = ["bootCrash"], at = [At(value = "INVOKE", target = HiddenMode.TINYFD_MESSAGE_BOX)], require = 1)
private fun `lamo$noBootCrashDialog`(
    title: CharSequence?,
    message: CharSequence?,
    dialogType: CharSequence,
    iconType: CharSequence,
    defaultButton: Boolean,
): Boolean = HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton)
