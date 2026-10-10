package dev.lamo.mixin;

import net.minecraft.client.KeyMapping;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(KeyMapping.class)
public interface KeyMappingAccessor {
 @Accessor("isDown") void lamoSetDown(boolean down);
 @Accessor("clickCount") int lamoClicks();
 @Accessor("clickCount") void lamoSetClicks(int count);
}
