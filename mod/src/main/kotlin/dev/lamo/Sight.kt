package dev.lamo

import com.google.gson.GsonBuilder
import kotlin.math.floor
import kotlin.math.max

private val KEEPING_NULLS = GsonBuilder().serializeNulls().create()

/**
 * What GET /crosshair may say (ADR-0030, crosshair target). This class is its whole allow-list: the name of what is drawn under the
 * crosshair, or null for sky and nothing drawn, and its distance in whole blocks only up to [Sight.NEAR].
 */
class CrosshairReport(val name: String?, val blocks: Int?) {
    init {
        require(name == null || Sight.isName(name)) { "not a display name: $name" }
        require(blocks == null || (name != null && blocks in 1..Sight.NEAR)) { "a distance is whole blocks from 1 to ${Sight.NEAR}, and only for a name" }
    }

    fun wire(): Map<String, Any?> = buildMap {
        put("name", name)
        blocks?.let { put("blocks", it) }
    }

    /** The body as sent: `{"name":null}` keeps its null, which the game's shared Gson would leave out. */
    fun json(): String = KEEPING_NULLS.toJson(wire())
}

/** Where an entity is across the screen, in fifths of its width. */
enum class Across(val text: String) {
    FAR_LEFT("far left"), LEFT("left"), CENTRE("centre"), RIGHT("right"), FAR_RIGHT("far right");

    companion object {
        /** [x] is a normalized device coordinate, -1 at the left edge to 1 at the right. */
        fun at(x: Double) = entries[floor((x + 1) / 2 * entries.size).toInt().coerceIn(0, entries.size - 1)]
    }
}

/** Where an entity is down the screen, in thirds of its height. */
enum class Height(val text: String) {
    HIGH("high"), MIDDLE("middle"), LOW("low");

    companion object {
        /** [y] is a normalized device coordinate, 1 at the top edge to -1 at the bottom. */
        fun at(y: Double) = entries[floor((1 - y) / 2 * entries.size).toInt().coerceIn(0, entries.size - 1)]
    }
}

/** One entity in view: its kind (the entity type's display name), where it is on the screen and its distance in whole blocks up to [Sight.NEAR]. */
class SightedEntity(val kind: String, val across: Across, val height: Height, val blocks: Int?) {
    init {
        require(Sight.isName(kind)) { "not a display name: $kind" }
        require(blocks == null || blocks in 1..Sight.NEAR) { "a distance is whole blocks from 1 to ${Sight.NEAR}" }
    }

    fun wire(): Map<String, Any> = buildMap {
        put("kind", kind)
        put("across", across.text)
        put("height", height.text)
        blocks?.let { put("blocks", it) }
    }
}

/** What GET /entities may say (ADR-0030, entities in view): at most [Sight.MAX_ENTITIES] entities, nearest first. The whole allow-list. */
class EntitiesReport(val entities: List<SightedEntity>) {
    init {
        require(entities.size <= Sight.MAX_ENTITIES) { "at most ${Sight.MAX_ENTITIES} entities" }
    }

    fun wire(): Map<String, Any> = mapOf("entities" to entities.map { it.wire() })
}

/** An entity the game might draw: its kind, its box as drawn this frame, and whether the player is shown it at all (not invisible, rendered). */
class Candidate(val kind: String, val box: Box, val drawn: Boolean)

/**
 * The crosshair and entities reads, from what the frame draws and nothing else. The math uses no Minecraft type so it can be tested alone;
 * [SightReader] is the glue.
 */
object Sight {
    /** Past this many whole blocks a read gives no distance (ADR-0030; about three times a player's build reach). */
    const val NEAR = 12

    const val MAX_ENTITIES = 8

    /** An English display name, nothing else: no digit, coordinate or punctuation can ride along. */
    private val NAME = Regex("[A-Za-z][A-Za-z '-]{0,47}")

    /** How much shorter than the whole distance a line of sight is checked, so a point on a face against a wall is not hidden by that wall. */
    private const val CLEARANCE = 1e-3

    fun isName(text: String) = NAME.matches(text)

    /** [distance] rounded to whole blocks, at least 1, or null beyond [NEAR]. */
    fun wholeBlocks(distance: Double): Int? = max(1, floor(distance + 0.5).toInt()).takeIf { it <= NEAR }

    /**
     * What is under the crosshair: [sample] is the ray through the centre of the screen, as far as the frame draws, and [nameOf] gives the
     * display name of what stopped it. Null when that name is not a plain display name (say, in a language with accents): no read.
     */
    fun crosshair(sample: RaySample, nameOf: (Stop) -> String?): CrosshairReport? {
        val stop = sample.stop ?: return CrosshairReport(null, null)
        val name = nameOf(stop)?.takeIf(::isName) ?: return null
        return CrosshairReport(name, wholeBlocks(sample.length))
    }

    /**
     * The entities in view, nearest first. An entity is in view when some sample point on its box is on the screen, not under [mask], and
     * in line of sight from the eye: not behind a block of [world] that occludes or collides ([BlockView.sightBlocker]). Where it is on the screen is the centre of the extent of
     * those visible points. Entities beyond [range] (how far the frame draws) and entities the player is not shown are left out.
     */
    fun entities(view: FrameView, world: VoxelWorld, mask: ScreenMask, candidates: List<Candidate>, range: Double): EntitiesReport {
        val blockers = VoxelWorld { x, y, z -> world.at(x, y, z).sightBlocker }
        val seen = candidates.filter { it.drawn && isName(it.kind) }.mapNotNull { candidate ->
            val distance = (candidate.box.centre() - view.eye).length()
            if (distance > range) return@mapNotNull null
            val shown = samples(candidate.box).mapNotNull { point ->
                view.onScreen(point)?.takeIf { !mask.covers(it) && inLineOfSight(blockers, view.eye, point) }
            }
            if (shown.isEmpty()) null
            else SightedEntity(
                candidate.kind,
                Across.at((shown.minOf { it.first } + shown.maxOf { it.first }) / 2),
                Height.at((shown.minOf { it.second } + shown.maxOf { it.second }) / 2),
                wholeBlocks(distance),
            ) to distance
        }
        return EntitiesReport(seen.sortedBy { it.second }.take(MAX_ENTITIES).map { it.first })
    }

    /** Corners, edge middles, face centres and centre of [box]: where an entity is looked for on the screen. */
    private fun samples(box: Box): List<Vector3> {
        val xs = listOf(box.minX, (box.minX + box.maxX) / 2, box.maxX)
        val ys = listOf(box.minY, (box.minY + box.maxY) / 2, box.maxY)
        val zs = listOf(box.minZ, (box.minZ + box.maxZ) / 2, box.maxZ)
        return xs.flatMap { x -> ys.flatMap { y -> zs.map { z -> Vector3(x, y, z) } } }
    }

    private fun inLineOfSight(blockers: VoxelWorld, eye: Vector3, point: Vector3): Boolean {
        val toPoint = point - eye
        val distance = toPoint.length()
        if (distance < CLEARANCE) return true
        return RayCaster.cast(blockers, emptyList(), eye, toPoint * (1 / distance), distance - CLEARANCE).end == RayEnd.Clear
    }
}
