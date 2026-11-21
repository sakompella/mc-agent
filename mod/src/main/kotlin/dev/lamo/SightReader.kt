package dev.lamo

import net.minecraft.client.Minecraft
import net.minecraft.client.renderer.entity.NoopRenderer
import net.minecraft.core.BlockPos
import net.minecraft.world.effect.MobEffects
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.item.ItemEntity
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.shapes.CollisionContext

/**
 * The crosshair and entities reads of the frame the game just drew, from the same view, fog range and screen masks as the height grid
 * ([HeightGridReader.drawnFrame]). Render thread only. An entity counts only if the player is shown it: not the first-person camera entity, not invisible to
 * the player, and with a renderer that draws something. Entities are placed where the frame drew them, at the frame's partial tick. The crosshair's ray ignores
 * screen masks (the HUD's own crosshair is one) and, like the game's pick, stops only at entities that can be picked, which it looks for only near the ray. The
 * math is in `Sight.kt` and `RayCaster.kt`.
 */
internal object SightReader {
    private val crosshairTimer = ReadTimer("Crosshair")
    private val entitiesTimer = ReadTimer("Entities in view")

    /** The thing under the crosshair, from the ray through the screen centre as far as the frame draws, or null when there is no read. */
    fun crosshair(mc: Minecraft): CrosshairReport? = crosshairTimer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val ahead = frame.view.direction(0.0, 0.0)
        val eye = frame.view.eye
        val alongRay = AABB(eye.x, eye.y, eye.z, eye.x + ahead.x * frame.range, eye.y + ahead.y * frame.range, eye.z + ahead.z * frame.range).inflate(2.0)
        val pickable = frame.level.getEntities(null, alongRay).filter { drawnToPlayer(mc, frame, it) && it.isPickable && !it.isSpectator }
        val boxes = pickable.map { box(it, frame.partialTick).inflated(it.pickRadius.toDouble()) }
        val sample = RayCaster.cast(LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true), boxes, eye, ahead, frame.range)
        Sight.crosshair(
            sample,
            nameOf = { stop -> if (stop is Stop.Entity) kind(pickable[stop.index]) else surfaceName(frame.level, stop) },
            reachOf = { stop -> if (stop is Stop.Entity) frame.player.entityInteractionRange() else frame.player.blockInteractionRange() },
        )
    }

    /** The display name of the block or fluid [stop] met, as the crosshair names it; null for an entity, and for a block the game does not draw. */
    fun surfaceName(level: Level, stop: Stop): String? =
        when (stop) {
            is Stop.Block -> level.getBlockState(BlockPos(stop.x, stop.y, stop.z)).takeIf(::isDrawn)?.block?.name?.string
            is Stop.Fluid -> (if (stop.kind == FluidKind.LAVA) Blocks.LAVA else Blocks.WATER).name.string
            is Stop.Entity -> null
        }

    /** The entities in view of the frame, the largest box first. */
    fun entities(mc: Minecraft): EntitiesReport? = entitiesTimer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val nightVision = frame.player.hasEffect(MobEffects.NIGHT_VISION)
        val darken = frame.level.skyDarken
        val candidates =
            entitiesNear(frame).map {
                Candidate(kind(it), box(it, frame.partialTick), drawnToPlayer(mc, frame, it)) { litItemName(frame.level, it, nightVision, darken) }
            }
        Sight.entities(
            frame.view,
            LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true),
            frame.mask,
            candidates,
            frame.range,
            mc.mainRenderTarget.width,
            mc.mainRenderTarget.height,
        )
    }

    /**
     * The display name of a dropped item's item, from the item's default stack: never the stack's name, count or components. Null when it is not lit, or not an
     * item.
     */
    private fun litItemName(level: Level, entity: Entity, nightVision: Boolean, darken: Int): String? {
        val item = (entity as? ItemEntity)?.item ?: return null
        if (!VisibleSurfaces.lit(level.getRawBrightness(entity.blockPosition(), darken), emits = false, nightVision = nightVision)) return null
        return item.item.defaultInstance.itemName.string
    }

    private fun entitiesNear(frame: HeightGridReader.DrawnFrame): List<Entity> {
        val eye = frame.view.eye
        val r = frame.range
        return frame.level.getEntities(null, AABB(eye.x - r, eye.y - r, eye.z - r, eye.x + r, eye.y + r, eye.z + r).inflate(2.0))
    }

    private fun drawnToPlayer(mc: Minecraft, frame: HeightGridReader.DrawnFrame, entity: Entity): Boolean {
        val eye = frame.view.eye
        return !(mc.options.cameraType.isFirstPerson && entity === frame.camera) &&
            !entity.isInvisibleTo(frame.player) &&
            entity.shouldRender(eye.x, eye.y, eye.z) &&
            mc.entityRenderDispatcher.getRenderer(entity) !is NoopRenderer
    }

    /** The entity's type, by display name: never its custom name, a player's name or what it holds. */
    private fun kind(entity: Entity) = entity.type.description.string

    /** The entity's bounding box where the frame drew it. */
    private fun box(entity: Entity, partialTick: Float): Box {
        val drawn = entity.boundingBox.move(entity.getPosition(partialTick).subtract(entity.position()))
        return Box(drawn.minX, drawn.minY, drawn.minZ, drawn.maxX, drawn.maxY, drawn.maxZ)
    }
}
