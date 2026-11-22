package dev.lamo.mixin

import com.llamalad7.mixinextras.injector.ModifyExpressionValue
import com.llamalad7.mixinextras.injector.v2.WrapWithCondition
import com.mojang.blaze3d.pipeline.RenderTarget
import com.mojang.blaze3d.systems.CommandEncoder
import com.mojang.blaze3d.textures.GpuTexture
import dev.lamo.Lamo
import net.minecraft.client.Minecraft
import org.objectweb.asm.Opcodes
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At

/**
 * OpenGL only (see LamoMixinPlugin). A loop cycle that does not draw keeps the last frame: the main render target is not cleared, nothing is rendered into it
 * and it is not blitted; [DrawOnDemandSwapMixin] skips the buffer swap. Dynamic FPS skips frames the same way.
 */
@Mixin(Minecraft::class)
class DrawOnDemandMixin {
    @WrapWithCondition(
        require = 1,
        method = ["runTick"],
        at =
            [
                At(
                    value = "INVOKE",
                    target =
                        "Lcom/mojang/blaze3d/systems/CommandEncoder;clearColorAndDepthTextures" +
                            "(Lcom/mojang/blaze3d/textures/GpuTexture;ILcom/mojang/blaze3d/textures/GpuTexture;D)V",
                )
            ],
    )
    private fun `lamo$drawDecision`(encoder: CommandEncoder, color: GpuTexture, clearColor: Int, depth: GpuTexture, clearDepth: Double): Boolean =
        Lamo.decideDraw()

    @ModifyExpressionValue(
        require = 1,
        method = ["runTick"],
        at = [At(value = "FIELD", target = "Lnet/minecraft/client/Minecraft;noRender:Z", opcode = Opcodes.GETFIELD)],
    )
    private fun `lamo$skipRender`(noRender: Boolean): Boolean = noRender || !Lamo.drawThisCycle

    @WrapWithCondition(require = 1, method = ["runTick"], at = [At(value = "INVOKE", target = "Lcom/mojang/blaze3d/pipeline/RenderTarget;blitToScreen()V")])
    private fun `lamo$skipBlit`(target: RenderTarget): Boolean = Lamo.drawThisCycle
}
