package dev.clef.bridge.mixin;
import net.minecraft.client.KeyMapping;
import com.mojang.blaze3d.platform.InputConstants;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
@Mixin(KeyMapping.class)
public interface KeyMappingAccessor {
 @Accessor("key") InputConstants.Key clef$key();
 @Accessor("isDown") void clef$down(boolean down);
 @Accessor("clickCount") int clef$clicks();
 @Accessor("clickCount") void clef$clicks(int count);
}
