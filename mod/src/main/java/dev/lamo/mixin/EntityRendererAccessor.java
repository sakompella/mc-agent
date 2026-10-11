package dev.lamo.mixin;

import net.minecraft.client.renderer.entity.EntityRenderer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.phys.AABB;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Invoker;

/** Dispatches to each renderer's bounds override, not just Entity.getBoundingBox(). */
@Mixin(EntityRenderer.class)
public interface EntityRendererAccessor {
 @Invoker("getBoundingBoxForCulling")
 AABB lamo$cullingBounds(Entity entity);
}
