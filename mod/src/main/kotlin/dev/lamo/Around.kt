package dev.lamo

/**
 * Where a thing is, seen from the eye: its distance in blocks to a tenth, the camera [yaw] and [pitch] that put the crosshair on [point], the place in the
 * world that was seen, and [at], where the thing is from the world spawn (a block's own coordinates, an entity's feet to a tenth), which leaves the mod only
 * when a request asks for it (`position=1`, a run whose spec has `agent.coordinates`).
 */
class AroundSpot(val blocks: Double, val yaw: Int, val pitch: Int, val at: Vector3) {
    init {
        require(blocks >= 0 && blocks <= Around.RADIUS + 1) { "not a distance within the radius: $blocks" }
        require(yaw in -180..180 && pitch in -90..90) { "not a turn: $yaw $pitch" }
    }

    internal fun wire(position: Boolean): Map<String, Any> = buildMap {
        put("blocks", blocks)
        put("turn", mapOf("yaw" to yaw, "pitch" to pitch))
        if (position) put("at", mapOf("x" to at.x, "y" to at.y, "z" to at.z))
    }
}

/** A block or fluid with an unobstructed line of sight from the eye: its game id and where it is. */
class AroundBlock(val name: String, val spot: AroundSpot) {
    init {
        require(Sight.isName(name)) { "not a game id: $name" }
    }

    fun wire(position: Boolean): Map<String, Any> = mapOf("name" to name) + spot.wire(position)
}

/** An entity with an unobstructed line of sight from the eye: its type's game id, a player's profile name, a dropped item's item id. */
class AroundEntity(val kind: String, val spot: AroundSpot, val name: String? = null, val item: String? = null) {
    init {
        require(Sight.isName(kind)) { "not a game id: $kind" }
        require(name == null || Sight.isPlayerName(name)) { "not a player name: $name" }
        require(item == null || Sight.isName(item)) { "not a game id: $item" }
    }

    fun wire(position: Boolean): Map<String, Any> = buildMap {
        put("kind", kind)
        name?.let { put("name", it) }
        item?.let { put("item", it) }
        putAll(spot.wire(position))
    }
}

/**
 * What GET /around may say (relaxed sight, `agent.sight: "around"`): the blocks and entities in every direction that have a line of sight from the player's
 * eyes within [Around.RADIUS] blocks, nearest first, at most [Around.PER_ID] of each block id (at least [Around.SPACING] blocks apart) and [Around.MAX_IDS]
 * ids, at most [Around.PER_KIND] of each entity kind and [Around.MAX_KINDS] kinds. The whole allow-list.
 */
class AroundReport(val blocks: List<AroundBlock>, val entities: List<AroundEntity>) {
    init {
        require(blocks.groupBy { it.name }.let { ids -> ids.size <= Around.MAX_IDS && ids.values.all { it.size <= Around.PER_ID } }) { "too many blocks" }
        require(entities.groupBy { it.kind }.let { kinds -> kinds.size <= Around.MAX_KINDS && kinds.values.all { it.size <= Around.PER_KIND } }) {
            "too many entities"
        }
    }

    fun wire(position: Boolean): Map<String, Any> = mapOf("blocks" to blocks.map { it.wire(position) }, "entities" to entities.map { it.wire(position) })
}

/** A block the scan found near the eye: its game id and place, and its squared distance from the eye. */
class BlockCandidate(val name: String, val x: Int, val y: Int, val z: Int, val distanceSquared: Double) {
    fun isAt(otherX: Int, otherY: Int, otherZ: Int) = x == otherX && y == otherY && z == otherZ
}

/** The around read's rules, with no Minecraft type so that they can be tested alone. */
object Around {
    /** How far the eye sees in every direction, in blocks. */
    const val RADIUS = 48.0

    /** How far above and below the eye the scan looks, in blocks: farther up is sky, and farther down is not in sight from the surface. */
    const val VERTICAL = 32.0

    /** The most ids of blocks, and kinds of entities, one answer names. */
    const val MAX_IDS = 64
    const val MAX_KINDS = 16

    /** The most places of one block id, and entities of one kind, one answer names. */
    const val PER_ID = 3
    const val PER_KIND = 4

    /** The nearest blocks of one id that the scan tries a line of sight for, and the least distance between two places of one id that are named. */
    const val CANDIDATES_PER_ID = 32
    const val SPACING = 3.0

    /** [CANDIDATES_PER_ID] of a fluid: over flat ground a lake's shore hides its nearest water, dozens of blocks of it when the lake is wide and far. */
    const val FLUID_CANDIDATES = 128

    /**
     * The places of one block id: of [candidates], nearest first, those [sees] gives a point to, skipping a candidate within [SPACING] blocks of one named, at
     * most [PER_ID].
     */
    fun places(candidates: List<BlockCandidate>, sees: (BlockCandidate) -> Vector3?): List<Pair<BlockCandidate, Vector3>> {
        val named = ArrayList<Pair<BlockCandidate, Vector3>>()
        for (candidate in candidates.sortedBy { it.distanceSquared }) {
            val crowded = named.any { (other, _) ->
                square(other.x - candidate.x) + square(other.y - candidate.y) + square(other.z - candidate.z) < SPACING * SPACING
            }
            if (named.size < PER_ID && !crowded) sees(candidate)?.let { point -> named.add(candidate to point) }
        }
        return named
    }

    /** The ids named, those with the nearest place first, at most [MAX_IDS]; then all their places, nearest first. */
    fun <T> nearestIds(byId: Map<String, List<T>>, distance: (T) -> Double): List<T> {
        val nearestFirst = byId.values.filter { it.isNotEmpty() }.sortedBy { places -> places.minOf(distance) }
        return nearestFirst.take(MAX_IDS).flatten().sortedBy(distance)
    }

    /**
     * The camera turn, in whole degrees, from facing [forward] to facing [direction]: positive yaw is right and positive pitch is down, as for the visible
     * surfaces.
     */
    fun turn(forward: Vector3, direction: Vector3): Pair<Int, Int> {
        val (yawForward, pitchForward) = VisibleSurfaces.angles(forward)
        val (yaw, pitch) = VisibleSurfaces.angles(direction)
        val halfTurn = HALF_TURN_DEGREES.toInt()
        val quarterTurn = QUARTER_TURN_DEGREES.toInt()
        return Math.round(VisibleSurfaces.wrap(yaw - yawForward)).toInt().coerceIn(-halfTurn, halfTurn) to
            Math.round(pitch - pitchForward).toInt().coerceIn(-quarterTurn, quarterTurn)
    }

    /** The spot of [point] seen from [eye] with the camera facing [forward]; [at] is where it is from the spawn. */
    fun spot(eye: Vector3, forward: Vector3, point: Vector3, at: Vector3): AroundSpot {
        val to = point - eye
        val (yaw, pitch) = turn(forward, to.normalized())
        return AroundSpot(tenth(to.length()), yaw, pitch, at)
    }

    fun tenth(blocks: Double) = Math.round(blocks * 10) / 10.0

    private fun square(v: Int) = (v * v).toDouble()
}
