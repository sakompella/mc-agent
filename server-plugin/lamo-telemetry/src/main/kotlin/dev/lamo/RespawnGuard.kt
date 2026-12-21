package dev.lamo

import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.random.Random
import org.bukkit.Location
import org.bukkit.World
import org.bukkit.entity.Enemy
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.player.PlayerRespawnEvent
import org.bukkit.plugin.Plugin
import org.bukkit.potion.PotionEffect
import org.bukkit.potion.PotionEffectType

/** How far from a respawn spot a hostile mob counts as near, in blocks. */
internal const val HOSTILE_RADIUS = 16.0

/** The longest protection after a respawn the evaluator may ask for, in seconds. */
internal const val MAX_PROTECT_S = 60

/** Resistance V (level 4 counting from 0) takes all damage but the void's and a command's. */
private const val RESISTANCE_V = 4

/**
 * How far from the respawn spot, in blocks, the search looks for a spot with no hostile mob near, nearest ring first, and how many random spots it tries on
 * each ring.
 */
private val RINGS = listOf(24, 48, 96)
private const val SPOTS_PER_RING = 8

/** A place in a world, by where the player's feet would be. */
internal data class Spot(val x: Double, val y: Double, val z: Double) {
    fun distanceTo(other: Spot): Double = hypot(hypot(x - other.x, z - other.z), y - other.y)
}

/** The distance from [spot] to the nearest of [hostiles], infinity when there is none. */
internal fun nearestHostile(spot: Spot, hostiles: List<Spot>): Double = hostiles.minOfOrNull { spot.distanceTo(it) } ?: Double.POSITIVE_INFINITY

/**
 * Where a player respawns given that the server picked [first]: [first] when no hostile mob is within [radius] of it, else the first of [candidates] with none
 * within [radius], else whichever of them all is farthest from the hostile nearest to it.
 */
internal fun safestSpot(first: Spot, candidates: Sequence<Spot>, hostiles: List<Spot>, radius: Double): Spot {
    if (nearestHostile(first, hostiles) > radius) return first
    val others = candidates.toList()
    return others.firstOrNull { nearestHostile(it, hostiles) > radius } ?: (listOf(first) + others).maxBy { nearestHostile(it, hostiles) }
}

/**
 * What the evaluator asks of the respawns of the run that is open: the seconds of Resistance V a tracked player gets after each respawn, 0 for none. Set by
 * `/lamo respawn protect SECONDS` and cleared when a run starts or stops.
 */
internal class RespawnGuard {
    @Volatile var protectSeconds: Int = 0

    /** The protection in ticks at [tickRate] ticks a second, the server's rate at the respawn, so it lasts its seconds at any `/tick rate`. */
    fun protectTicks(tickRate: Float): Int = ceil(protectSeconds * tickRate).toInt()

    fun clear() {
        protectSeconds = 0
    }
}

/**
 * While a run is open, a tracked player who respawns in an overworld does so where no hostile mob is within [HOSTILE_RADIUS] blocks, when the world has such a
 * place within 96 blocks of the spot the server picked, and gets the [RespawnGuard]'s Resistance V. Each respawn of a guarded player is a `respawn_guard`
 * record. It runs after [TrioRouting] has chosen the trio's overworld, and before [Telemetry] records the respawn at its final place.
 */
internal class SafeRespawn(
    private val plugin: Plugin,
    private val recorder: Recorder,
    private val tracked: TrackedPlayers,
    private val guard: RespawnGuard,
    private val random: Random = Random.Default,
) : Listener {
    @EventHandler(priority = EventPriority.HIGH)
    fun onRespawn(event: PlayerRespawnEvent) {
        val player = event.player
        if (recorder.activeRun == null || !tracked.has(player.name)) return
        val first = event.respawnLocation
        val world = first.world ?: return
        val here = first.spot()
        val hostiles =
            if (world.environment == World.Environment.NORMAL) world.getEntitiesByClass(Enemy::class.java).map { it.location.spot() } else emptyList()
        val near = hostiles.count { here.distanceTo(it) <= HOSTILE_RADIUS }
        val spot = if (near == 0) here else safestSpot(here, ringSpots(world, here), hostiles, HOSTILE_RADIUS)
        if (spot != here) event.respawnLocation = Location(world, spot.x, spot.y, spot.z, first.yaw, first.pitch)
        val ticks = guard.protectTicks(plugin.server.serverTickManager.tickRate)
        if (ticks > 0) {
            plugin.server.scheduler.runTask(
                plugin,
                Runnable { if (player.isOnline) player.addPotionEffect(PotionEffect(PotionEffectType.RESISTANCE, ticks, RESISTANCE_V, false, false, true)) },
            )
        }
        recorder.emit(
            Event(
                plugin.server.currentTick.toLong(),
                System.currentTimeMillis(),
                player.name,
                "respawn_guard",
                mapOf("hostiles_near" to near, "moved" to (spot != here), "from" to here.position(), "at" to spot.position(), "protect_ticks" to ticks),
            )
        )
    }

    /** Places to stand on rings round [centre], each of [SPOTS_PER_RING] at a random angle, nearest ring first. */
    private fun ringSpots(world: World, centre: Spot): Sequence<Spot> =
        RINGS.asSequence().flatMap { radius ->
            generateSequence { random.nextDouble() * 2 * PI }
                .take(SPOTS_PER_RING)
                .mapNotNull { angle ->
                    standingPlace(world, (centre.x + radius * cos(angle)).roundToInt(), (centre.z + radius * sin(angle)).roundToInt())
                        ?.takeIf { world.worldBorder.isInside(it) }
                        ?.spot()
                }
        }

    private fun Location.spot() = Spot(x, y, z)

    private fun Spot.position(): Map<String, Any?> = mapOf("x" to x, "y" to y, "z" to z)
}
