package dev.lamo

import com.google.gson.GsonBuilder
import kotlin.math.floor
import kotlin.math.max

private val KEEPING_NULLS = GsonBuilder().serializeNulls().create()

/**
 * What GET /crosshair may say (ADR-0030, crosshair target). This class is its whole allow-list: the game id of what is drawn under the crosshair, or null for
 * sky and nothing drawn, its distance in whole blocks only up to [Sight.NEAR], whether it is within the player's reach, where the game outlines a block and an
 * attack or use lands, and for a block or fluid the [TargetChanges] count.
 */
class CrosshairReport(val name: String?, val blocks: Int?, val inReach: Boolean? = null, val targetChanges: Int? = null) {
    init {
        require(name == null || Sight.isName(name)) { "not a game id: $name" }
        require(blocks == null || (name != null && blocks in 1..Sight.NEAR)) { "a distance is whole blocks from 1 to ${Sight.NEAR}, and only for a name" }
        require(inReach == null || name != null) { "only something named is in reach or not" }
        require(targetChanges == null || name != null) { "only something named is another block than before" }
    }

    fun wire(): Map<String, Any?> = buildMap {
        put("name", name)
        blocks?.let { put("blocks", it) }
        inReach?.let { put("in_reach", it) }
        targetChanges?.let { put("target_changes", it) }
    }

    /** The body as sent: `{"name":null}` keeps its null, which the game's shared Gson would leave out. */
    fun json(): String = KEEPING_NULLS.toJson(wire())
}

/**
 * Counts how often the block under the crosshair became another one, so that a block that breaks shows also when the next one has its name and whole distance.
 * The count says only that the block changed, nothing of where either is.
 */
class TargetChanges {
    private var last: Stop? = null
    private var changes = 0

    /** The count with [stop] under the crosshair; null for an entity or nothing, which leave the count to the next block. */
    fun count(stop: Stop?): Int? {
        if (stop == null || stop is Stop.Entity) return null
        if (stop != last) changes++
        last = stop
        return changes
    }
}

/**
 * The part of the frame an entity's seen points span: fractions of the frame's width and height from its top left, as a click names a point. How big it is
 * gives the entity's apparent size.
 */
class ScreenBox(val left: Double, val top: Double, val right: Double, val bottom: Double) {
    init {
        require(left in 0.0..right && right <= 1.0 && top in 0.0..bottom && bottom <= 1.0) { "not a box inside the frame: $left $top $right $bottom" }
    }

    fun wire(): Map<String, Double> = mapOf("left" to left, "top" to top, "right" to right, "bottom" to bottom)
}

/** The [Candidate.tag] and [SightedEntity.tag] of an entity nobody needs to find again. */
const val NO_TAG = -1

/**
 * One entity in view: its kind (the entity type's id without the namespace), the box of the frame its seen part spans, and [blocks], its distance from the eye
 * in whole blocks, only up to [Sight.NEAR]. A dropped item may also carry [item], the id of its item, never the stack's own name, count or components. Another
 * player may carry [name], the profile name its name tag shows; no other entity has a name here, not even a mob's custom name. [tag] is the [Candidate]'s, for
 * the mod to find an entity again in the report (the one that hit the player); it is never sent.
 */
class SightedEntity(val kind: String, val box: ScreenBox, val item: String? = null, val blocks: Int? = null, val name: String? = null, val tag: Int = NO_TAG) {
    init {
        require(Sight.isName(kind)) { "not a game id: $kind" }
        require(item == null || (kind == Sight.ITEM_KIND && Sight.isName(item))) { "only a dropped item has an item id, and it is a game id: $item" }
        require(name == null || (kind == Sight.PLAYER_KIND && Sight.isPlayerName(name))) { "only a player has a name, and it is a profile name: $name" }
        require(blocks == null || blocks in 1..Sight.NEAR) { "a distance is whole blocks from 1 to ${Sight.NEAR}: $blocks" }
    }

    /** The item name goes out only when [items] asks for it. */
    fun wire(items: Boolean = false): Map<String, Any> = buildMap {
        put("kind", kind)
        put("box", box.wire())
        if (items) item?.let { put("item", it) }
        blocks?.let { put("blocks", it) }
        name?.let { put("name", it) }
    }
}

/** What GET /entities may say (ADR-0030, entities in view): at most [Sight.MAX_ENTITIES] entities, the largest box first. The whole allow-list. */
class EntitiesReport(val entities: List<SightedEntity>) {
    init {
        require(entities.size <= Sight.MAX_ENTITIES) { "at most ${Sight.MAX_ENTITIES} entities" }
    }

    fun wire(items: Boolean = false): Map<String, Any> = mapOf("entities" to entities.map { it.wire(items) })
}

/**
 * An entity the game might draw: its kind, its box as drawn this frame, and whether the player is shown it at all (not invisible, rendered). For a dropped
 * item, [item] gives the game id of its item when the item is lit; it is asked only for an item big enough on screen to name. For a player, [name] gives its
 * profile name; it is asked only within [nameRange], how far off the game draws its name tag.
 */
class Candidate(
    val kind: String,
    val box: Box,
    val drawn: Boolean,
    val item: () -> String? = { null },
    val name: () -> String? = { null },
    val tag: Int = NO_TAG,
    val nameRange: Double = Sight.NAME_TAG_RANGE,
)

/**
 * The crosshair and entities reads, from what the frame draws and nothing else. The math uses no Minecraft type so it can be tested alone; [SightReader] is the
 * glue.
 */
object Sight {
    /** Past this many whole blocks the crosshair gives no distance (ADR-0030; about three times a player's build reach). */
    const val NEAR = 12

    const val MAX_ENTITIES = 8
    const val MIN_ENTITY_PIXELS = 8.0

    /** The kind of a dropped item, as the entity type's id names it. */
    const val ITEM_KIND = "item"

    /** The kind of a player, as the entity type's id names it. */
    const val PLAYER_KIND = "player"

    /** The game draws a player's name tag only within this many blocks of the eye. */
    const val NAME_TAG_RANGE = 64.0

    /** The same for a player who sneaks. */
    const val SNEAKING_NAME_TAG_RANGE = 32.0

    /**
     * A dropped item is named only when its visible box spans this many source-frame pixels on its smaller side: a stack's model is a 16 by 16 sprite or a
     * small block, which the frame draws legibly at about that size and not at the entities read's 8.
     */
    const val MIN_ITEM_PIXELS = 12.0

    /**
     * A vanilla game id without its namespace, nothing else: lower-case letters, digits (`music_disc_5`) and underscores, so no coordinate or punctuation can
     * ride along.
     */
    private val NAME = Regex("[a-z][a-z0-9_]{0,47}")

    /** A player's profile name: 1 to 16 letters, digits and underscores. */
    private val PLAYER_NAME = Regex("[A-Za-z0-9_]{1,16}")

    /** How much shorter than the whole distance a line of sight is checked, so a point on a face against a wall is not hidden by that wall. */
    private const val CLEARANCE = 1e-3

    fun isName(text: String) = NAME.matches(text)

    fun isPlayerName(text: String) = PLAYER_NAME.matches(text)

    /** [distance] rounded to whole blocks, at least 1, or null beyond [NEAR]. */
    fun wholeBlocks(distance: Double): Int? = max(1, floor(distance + 0.5).toInt()).takeIf { it <= NEAR }

    /**
     * The ray of the game's pick: it goes through fluids to the block or entity behind, when that is within reach, unless what the player holds picks fluids
     * ([picksFluids]). With nothing in reach behind it is the ray as the player sees it, which stops at the fluid.
     */
    fun picked(
        world: VoxelWorld,
        entities: List<Box>,
        eye: Vector3,
        ahead: Vector3,
        range: Double,
        picksFluids: Boolean,
        reachOf: (Stop) -> Double,
    ): RaySample {
        val seen = RayCaster.cast(world, entities, eye, ahead, range)
        if (picksFluids || seen.stop !is Stop.Fluid) return seen
        val behind = RayCaster.cast({ x, y, z -> world.at(x, y, z).withoutFluid }, entities, eye, ahead, range)
        val stop = behind.stop
        return if (stop != null && behind.length <= reachOf(stop)) behind else seen
    }

    /**
     * What is under the crosshair: [sample] is the ray through the centre of the screen, as far as the frame draws, [nameOf] gives the game id of what stopped
     * it, [reachOf] the player's interaction range for it, in blocks (the game's block or entity range), and [targets] counts the blocks it was on. Null when
     * that name is not a plain game id (say, a modded one): no read.
     */
    fun crosshair(sample: RaySample, targets: TargetChanges, nameOf: (Stop) -> String?, reachOf: (Stop) -> Double): CrosshairReport? {
        val stop = sample.stop ?: return CrosshairReport(null, null)
        val name = nameOf(stop)?.takeIf(::isName) ?: return null
        return CrosshairReport(name, wholeBlocks(sample.length), inReach = sample.length <= reachOf(stop), targetChanges = targets.count(stop))
    }

    /**
     * The entities in view, the largest box first. An entity is in view when some sample point on its box is on the screen, not under [mask], and in line of
     * sight from the eye: not behind a block of [world] that occludes or collides ([BlockView.sightBlocker]), nor behind the box of another entity the player
     * is shown. Its box spans those visible points. Entities beyond [range] (how far the frame draws) and entities the player is not shown are left out, as is
     * one whose visible box is under [MIN_ENTITY_PIXELS] on its smaller side in the source frame. A dropped item whose box is under [MIN_ITEM_PIXELS] stays a
     * plain `Item`. A player within its [Candidate.nameRange] carries its name.
     */
    fun entities(view: FrameView, world: VoxelWorld, mask: ScreenMask, candidates: List<Candidate>, range: Double, width: Int, height: Int): EntitiesReport {
        val blockers = VoxelWorld { x, y, z -> world.at(x, y, z).sightBlocker }
        val drawn = candidates.filter { it.drawn }
        val seen =
            drawn
                .filter { isName(it.kind) && (it.box.centre() - view.eye).length() <= range }
                .mapNotNull { candidate ->
                    val others = drawn.filter { it !== candidate }.map { it.box }
                    val shown = visiblePoints(candidate, others, view, blockers, mask)
                    if (shown.isEmpty()) null else sighted(candidate, shown, (candidate.box.centre() - view.eye).length(), width, height)
                }
        return EntitiesReport(seen.sortedByDescending { (it.box.right - it.box.left) * (it.box.bottom - it.box.top) }.take(MAX_ENTITIES))
    }

    /** The sample points of [candidate]'s box that are on the screen, not under [mask], and in line of sight past [others] and [blockers]. */
    private fun visiblePoints(candidate: Candidate, others: List<Box>, view: FrameView, blockers: VoxelWorld, mask: ScreenMask) =
        samples(candidate.box).mapNotNull { point ->
            view.onScreen(point)?.takeIf { !mask.covers(it) && inLineOfSight(blockers, others, view.eye, point) }
        }

    /** The entity the [shown] points make, or null when its box is under [MIN_ENTITY_PIXELS] on its smaller side in a frame [width] by [height]. */
    private fun sighted(candidate: Candidate, shown: List<Pair<Double, Double>>, distance: Double, width: Int, height: Int): SightedEntity? {
        val box = spanning(shown)
        val pixels = minOf((box.right - box.left) * width, (box.bottom - box.top) * height)
        if (pixels < MIN_ENTITY_PIXELS) return null
        return SightedEntity(
            candidate.kind,
            box,
            if (pixels >= MIN_ITEM_PIXELS) candidate.item()?.takeIf(::isName) else null,
            wholeBlocks(distance),
            if (candidate.kind == PLAYER_KIND && distance <= candidate.nameRange) candidate.name()?.takeIf(::isPlayerName) else null,
            candidate.tag,
        )
    }

    /** The box spanning [points], each in normalized device coordinates (x -1 at the left edge, y 1 at the top). */
    private fun spanning(points: List<Pair<Double, Double>>) =
        ScreenBox(
            (points.minOf { it.first } + 1) / 2,
            (1 - points.maxOf { it.second }) / 2,
            (points.maxOf { it.first } + 1) / 2,
            (1 - points.minOf { it.second }) / 2,
        )

    /** Corners, edge middles, face centres and centre of [box]: where an entity is looked for on the screen. */
    private fun samples(box: Box): List<Vector3> {
        val xs = listOf(box.minX, (box.minX + box.maxX) / 2, box.maxX)
        val ys = listOf(box.minY, (box.minY + box.maxY) / 2, box.maxY)
        val zs = listOf(box.minZ, (box.minZ + box.maxZ) / 2, box.maxZ)
        return xs.flatMap { x -> ys.flatMap { y -> zs.map { z -> Vector3(x, y, z) } } }
    }

    private fun inLineOfSight(blockers: VoxelWorld, entities: List<Box>, eye: Vector3, point: Vector3): Boolean {
        val toPoint = point - eye
        val distance = toPoint.length()
        if (distance < CLEARANCE) return true
        return RayCaster.cast(blockers, entities, eye, toPoint * (1 / distance), distance - CLEARANCE).end == RayEnd.Clear
    }
}
