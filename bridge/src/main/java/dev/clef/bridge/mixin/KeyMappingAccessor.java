package dev.clef.bridge.mixin;

import net.minecraft.client.KeyMapping;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(KeyMapping.class)
public interface KeyMappingAccessor {
 @Accessor("isDown") void clefSetDown(boolean down);
 @Accessor("clickCount") int clefClicks();
 @Accessor("clickCount") void clefSetClicks(int count);
}
