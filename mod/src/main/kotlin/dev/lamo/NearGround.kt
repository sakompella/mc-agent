package dev.lamo

import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin

/**
 * One block column near the feet, as the near ground read (ADR-0030) says it: [ground] is the height of the surface the feet would stand on there, from the
 * feet, as the height grid says heights (`0`, `+1`, `-3.5`; `<=-8?` when the column holds no ground that deep), and [fluid] the game id of the first fluid in
 * the column, null when it has none. Nothing else leaves the mod: no coordinates and no block names but a fluid's.
 */
class NearCell(val ground: String, val fluid: String?) {
    init {
        require(GROUND.matches(ground)) { "not a height: $ground" }
        require(fluid == null || Sight.isName(fluid)) { "not a game id: $fluid" }
    }

    fun wire(): Map<String, Any> = if (fluid == null) mapOf("ground" to ground) else mapOf("ground" to ground, "fluid" to fluid)

    private companion object {
        val GROUND = Regex("0|[+-][0-9]{1,3}(\\.5)?|<=-[0-9]{1,3}\\?")
    }
}

/**
 * What GET /height-grid says with `near=1`, whatever the camera's pitch: the column under the feet ([here]) and, in each of the four ways the move keys walk
 * (the camera's yaw, behind it, to its left and to its right), the columns [NearGroundRules.RANKS] blocks ahead along that way, nearest first.
 */
class NearGround(val here: NearCell, val forward: List<NearCell>, val back: List<NearCell>, val left: List<NearCell>, val right: List<NearCell>) {
    init {
        require(listOf(forward, back, left, right).all { it.size == NearGroundRules.RANKS }) { "a way has ${NearGroundRules.RANKS} cells" }
    }

    fun wire(): Map<String, Any> =
        linkedMapOf(
            "here" to here.wire(),
            "forward" to forward.map { it.wire() },
            "back" to back.map { it.wire() },
            "left" to left.map { it.wire() },
            "right" to right.map { it.wire() },
        )
}

/** What the near ground read asks of the world, with no Minecraft type so that its rules can be tested alone. */
interface GroundWorld {
    /** The game id of the fluid in the block, null for none. */
    fun fluid(x: Int, y: Int, z: Int): String?

    /** The height of the top of the block's collision shape within the block, in blocks; null when the block has none. */
    fun top(x: Int, y: Int, z: Int): Double?
}

/** The near ground read's rules. */
object NearGroundRules {
    /** How many blocks along each way the read goes: a step ahead for each. */
    const val RANKS = 3

    /** How many whole blocks below the feet's block a column is searched for ground. */
    const val DEPTH = 8

    /**
     * The near ground of a player whose feet are at [feet] and whose camera faces [yawDeg] (Minecraft's yaw: 0 faces +z and grows turning right). The cell of
     * rank k along a way is the column of the point k blocks from the feet along it, which is where a walk of k blocks ends.
     */
    fun read(world: GroundWorld, feet: Vector3, yawDeg: Double): NearGround {
        val yaw = Math.toRadians(yawDeg)
        val forward = Vector3(-sin(yaw), 0.0, cos(yaw))
        val left = Vector3(cos(yaw), 0.0, sin(yaw))
        return NearGround(
            column(world, feet, feet),
            way(world, feet, forward),
            way(world, feet, -forward),
            way(world, feet, left),
            way(world, feet, -left),
        )
    }

    private fun way(world: GroundWorld, feet: Vector3, direction: Vector3) = (1..RANKS).map { rank -> column(world, feet, feet + direction * rank.toDouble()) }

    /**
     * The column holding [at], searched for ground from the block above the feet's down [DEPTH] blocks below it: the ground is the first block with a collision
     * shape, and the fluid is the first fluid met on the way down, even above that ground.
     */
    private fun column(world: GroundWorld, feet: Vector3, at: Vector3): NearCell {
        val x = floor(at.x).toInt()
        val z = floor(at.z).toInt()
        val start = floor(feet.y).toInt() + 1
        var fluid: String? = null
        for (y in start downTo start - DEPTH - 1) {
            fluid = fluid ?: world.fluid(x, y, z)
            val top = world.top(x, y, z)
            if (top != null) return NearCell(HalfBlocks.nearest(y + top - feet.y).text(), fluid)
        }
        return NearCell("<=-$DEPTH?", fluid)
    }
}
