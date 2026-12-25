package dev.lamo

import net.minecraft.client.Minecraft
import net.minecraft.client.renderer.entity.NoopRenderer
import net.minecraft.core.BlockPos
import net.minecraft.world.InteractionHand
import net.minecraft.world.effect.MobEffects
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.item.ItemEntity
import net.minecraft.world.entity.player.Player
import net.minecraft.world.item.BoatItem
import net.minecraft.world.item.Item
import net.minecraft.world.item.Items
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.shapes.CollisionContext

/**
 * The crosshair and entities reads of the frame the game just drew, from the same view, fog range and screen masks as the height grid
 * ([HeightGridReader.drawnFrame]). Render thread only. An entity counts only if the player is shown it: not the first-person camera entity, not invisible to
 * the player, and with a renderer that draws something. Entities are placed where the frame drew them, at the frame's partial tick. The crosshair's ray ignores
 * screen masks (the HUD's own crosshair is one) and, like the game's pick, stops only at entities that can be picked, which it looks for only near the ray, and
 * goes through fluids ([Sight.picked]). The math is in `Sight.kt` and `RayCaster.kt`.
 */
internal object SightReader {
    private val crosshairTimer = ReadTimer("Crosshair")
    private val entitiesTimer = ReadTimer("Entities in view")
    private val targets = TargetChanges()

    /** The thing under the crosshair, from the ray through the screen centre as far as the frame draws, or null when there is no read. */
    fun crosshair(mc: Minecraft): CrosshairReport? = crosshairTimer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val ahead = frame.view.direction(0.0, 0.0)
        val eye = frame.view.eye
        val alongRay = AABB(eye.x, eye.y, eye.z, eye.x + ahead.x * frame.range, eye.y + ahead.y * frame.range, eye.z + ahead.z * frame.range).inflate(2.0)
        val pickable = frame.level.getEntities(null, alongRay).filter { drawnToPlayer(mc, frame, it) && it.isPickable && !it.isSpectator }
        val boxes = pickable.map { box(it, frame.partialTick).inflated(it.pickRadius.toDouble()) }
        val world = LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true)
        val picksFluids = InteractionHand.entries.any { picksFluids(frame.player.getItemInHand(it).item) }
        val reachOf = { stop: Stop ->
            when (stop) {
                is Stop.Entity -> frame.player.entityInteractionRange()
                is Stop.Block -> frame.player.blockInteractionRange()
                is Stop.Fluid -> if (picksFluids) frame.player.blockInteractionRange() else 0.0
            }
        }
        Sight.crosshair(
            Sight.picked(world, boxes, eye, ahead, frame.range, picksFluids, reachOf),
            targets,
            nameOf = { stop -> if (stop is Stop.Entity) kind(pickable[stop.index]) else surfaceName(frame.level, stop) },
            reachOf = reachOf,
        )
    }

    /** The items whose use picks a fluid where every other pick goes through it: they fill from it, or go on it. */
    private fun picksFluids(item: Item) = item === Items.BUCKET || item === Items.GLASS_BOTTLE || item === Items.LILY_PAD || item is BoatItem

    /** The game id of the block or fluid [stop] met, as the crosshair names it; null for an entity, and for a block the game does not draw. */
    fun surfaceName(level: Level, stop: Stop): String? =
        when (stop) {
            is Stop.Block -> level.getBlockState(BlockPos(stop.x, stop.y, stop.z)).takeIf(::isDrawn)?.block?.let(GameIds::of)
            is Stop.Fluid -> GameIds.of(if (stop.kind == FluidKind.LAVA) Blocks.LAVA else Blocks.WATER)
            is Stop.Entity -> null
        }

    /** The entities in view of the frame, the largest box first. */
    fun entities(mc: Minecraft): EntitiesReport? = entitiesTimer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val nightVision = frame.player.hasEffect(MobEffects.NIGHT_VISION)
        val darken = frame.level.skyDarken
        val candidates =
            entitiesNear(frame).map { entity ->
                Candidate(
                    kind(entity),
                    box(entity, frame.partialTick),
                    drawnToPlayer(mc, frame, entity),
                    item = { litItemName(frame.level, entity, nightVision, darken) },
                    name = { (entity as? Player)?.gameProfile?.name() },
                    tag = entity.id,
                    nameRange = nameTagRange(entity),
                )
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

    /** How far off the game draws the name tag of [entity], were it a player. */
    fun nameTagRange(entity: Entity): Double = if (entity.isDiscrete) Sight.SNEAKING_NAME_TAG_RANGE else Sight.NAME_TAG_RANGE

    /** The game id of a dropped item's item: never the stack's name, count or components. Null when it is not lit, or not an item. */
    private fun litItemName(level: Level, entity: Entity, nightVision: Boolean, darken: Int): String? {
        val item = (entity as? ItemEntity)?.item ?: return null
        if (!VisibleSurfaces.lit(level.getRawBrightness(entity.blockPosition(), darken), emits = false, nightVision = nightVision)) return null
        return GameIds.of(item.item)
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

    /** The entity's type, by game id: never its custom name, a player's name or what it holds. A player's name has its own field. */
    private fun kind(entity: Entity) = GameIds.of(entity.type)

    /** The entity's bounding box where the frame drew it. */
    private fun box(entity: Entity, partialTick: Float): Box {
        val drawn = entity.boundingBox.move(entity.getPosition(partialTick).subtract(entity.position()))
        return Box(drawn.minX, drawn.minY, drawn.minZ, drawn.maxX, drawn.maxY, drawn.maxZ)
    }
}
