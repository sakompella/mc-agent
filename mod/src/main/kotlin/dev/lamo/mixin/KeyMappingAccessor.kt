package dev.lamo.mixin

import net.minecraft.client.KeyMapping
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.gen.Accessor

@Mixin(KeyMapping::class)
interface KeyMappingAccessor {
    @Accessor("isDown")
    fun lamoSetDown(down: Boolean)

    @Accessor("clickCount")
    fun lamoClicks(): Int

    @Accessor("clickCount")
    fun lamoSetClicks(count: Int)
}
