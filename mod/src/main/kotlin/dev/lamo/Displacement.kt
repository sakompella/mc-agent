package dev.lamo

/**
 * Where the player's feet are, in blocks. It stays inside the mod: only a hold's displacement and the in-block part leave it, and the position from the world
 * spawn when a run's spec asks (ADR-0030).
 */
internal data class Feet(val x: Double, val y: Double, val z: Double) {
    fun distanceTo(other: Feet) = Math.sqrt((x - other.x) * (x - other.x) + (y - other.y) * (y - other.y) + (z - other.z) * (z - other.z))
}

/** How far the player's feet moved from a hold's start until the player was at rest after its release, in blocks to a tenth. */
data class Displacement(val dx: Double, val dy: Double, val dz: Double) {
    companion object {
        internal fun between(from: Feet, to: Feet) = Displacement(tenths(to.x - from.x), tenths(to.y - from.y), tenths(to.z - from.z))

        private fun tenths(blocks: Double) = Math.round(blocks * 10) / 10.0
    }
}

/**
 * Where the player's feet are from the world spawn, in blocks to a tenth: x and z count from the middle of the spawn block, so a player standing there reads 0,
 * y, 0, and y is the world's height. Sent only when a frame request asks for it (`position=1`, a run whose spec has `agent.coordinates`): ADR-0030 keeps the
 * position out of other runs.
 */
@ConsistentCopyVisibility
data class Position private constructor(val x: Double, val y: Double, val z: Double) {
    /** The `X-Position` header: x, y and z, comma-separated. */
    val header: String
        get() = "$x,$y,$z"

    companion object {
        internal fun of(feet: Feet, spawnX: Int, spawnZ: Int) = Position(tenth(feet.x - (spawnX + 0.5)), tenth(feet.y), tenth(feet.z - (spawnZ + 0.5)))

        private fun tenth(blocks: Double) = Math.round(blocks * 10) / 10.0
    }
}

/** Where the player's feet are within their block: each coordinate mod 1, to a hundredth, from 0 to 0.99. */
@ConsistentCopyVisibility
data class InBlock private constructor(val x: Double, val y: Double, val z: Double) {
    /** The `X-In-Block` header: x, y and z, comma-separated. */
    val header: String
        get() = "$x,$y,$z"

    companion object {
        internal fun of(feet: Feet) = InBlock(part(feet.x), part(feet.y), part(feet.z))

        /** Rounded before it is taken mod 1, so a coordinate a hair below a whole block reads 0, not 1. */
        private fun part(blocks: Double) = Math.floorMod(Math.round(blocks * 100), 100L) / 100.0
    }
}
