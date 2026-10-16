package dev.lamo.mixin

import net.minecraft.client.Camera
import net.minecraft.client.renderer.GameRenderer
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.gen.Invoker

@Mixin(GameRenderer::class)
interface GameRendererAccessor {
    @Invoker("getFov")
    fun `lamo$handFov`(camera: Camera, tick: Float, world: Boolean): Float
}
