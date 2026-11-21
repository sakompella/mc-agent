package dev.lamo

import kotlin.random.Random
import org.bukkit.GameRules
import org.bukkit.HeightMap
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.block.Block
import org.bukkit.block.BlockFace
import org.bukkit.block.BlockSupport
import org.bukkit.event.EventHandler
import org.bukkit.event.Listener
import org.bukkit.event.entity.EntityPortalEvent
import org.bukkit.event.player.PlayerPortalEvent
import org.bukkit.event.player.PlayerRespawnEvent

/** Where a portal out of a trio's world leads, instead of the server's own Nether, End or main world. */
internal sealed interface PortalExit {
    val world: String

    /** The trio's world of the dimension the server aimed at, at the coordinates it worked out (scaled 8:1 between overworld and Nether). */
    data class Beside(override val world: String) : PortalExit

    /** The trio overworld's spawn, where the End's exit portal leads when the server would send an entity to its main world's spawn. */
    data class Spawn(override val world: String) : PortalExit

    companion object {
        /** Null when [from] is in no trio, or [toward] is no dimension of a trio. */
        fun of(from: String, toward: World.Environment): PortalExit? {
            val origin = TrioWorld.of(from) ?: return null
            val dimension = Dimension.entries.firstOrNull { it.environment == toward } ?: return null
            val world = origin.base.of(dimension)
            return if (origin.dimension == Dimension.THE_END && dimension == Dimension.OVERWORLD) Spawn(world) else Beside(world)
        }
    }
}

/**
 * The world a player leaving [from] (by death, or by the End's exit portal) respawns in instead of [vanilla]: the trio's overworld, unless [vanilla] is in the
 * trio already, as a bed or anchor there is. Null to keep [vanilla].
 */
internal fun respawnWorld(from: String, vanilla: String): String? {
    val trio = TrioWorld.of(from)?.base ?: return null
    return if (TrioWorld.of(vanilla)?.base == trio) null else trio.of(Dimension.OVERWORLD)
}

/**
 * Where a player respawns at a world's spawn, picked as the server picks it: the first column, in a random order, of the square [radius] blocks around ([x],
 * [z]) where [standAt] finds a place to stand. Null when no column has one.
 */
internal fun spreadSpawn(x: Int, z: Int, radius: Int, random: Random, standAt: (x: Int, z: Int) -> Location?): Location? =
    (-radius..radius).flatMap { dx -> (-radius..radius).map { dz -> x + dx to z + dz } }.shuffled(random).firstNotNullOfOrNull { (cx, cz) -> standAt(cx, cz) }

/**
 * A block of a column as the respawn search reads it: what it is, whether its top face is full, whether a player passes through it, and whether it is a fluid.
 */
internal data class ColumnBlock(val material: Material, val sturdyTop: Boolean, val passable: Boolean, val liquid: Boolean) {
    val hurts: Boolean
        get() = material in HURTING
}

/** The blocks that hurt a player standing on or in them, as vanilla's `EntityType.isBlockDangerous` lists them for an entity fire does hurt. */
private val HURTING =
    setOf(
        Material.FIRE,
        Material.SOUL_FIRE,
        Material.LAVA,
        Material.MAGMA_BLOCK,
        Material.CAMPFIRE,
        Material.SOUL_CAMPFIRE,
        Material.LAVA_CAULDRON,
        Material.WITHER_ROSE,
        Material.SWEET_BERRY_BUSH,
        Material.CACTUS,
        Material.POWDER_SNOW,
    )

/**
 * The height a player respawning in a column stands at, or null when the column has no place to stand: on the highest block from [top] down to [minY], above
 * any fluid, with a full top face, and with two passable blocks of no fluid above it, as the server's respawn search; and, unlike it, with none of the three a
 * block that hurts.
 */
internal fun standingHeight(top: Int, minY: Int, blockAt: (y: Int) -> ColumnBlock): Int? {
    val floor = (top downTo minY).asSequence().takeWhile { !blockAt(it).liquid }.firstOrNull { blockAt(it).sturdyTop } ?: return null
    val body = (1..2).map { blockAt(floor + it) }
    return if (body.all { it.passable && !it.liquid } && (body + blockAt(floor)).none { it.hurts }) floor + 1 else null
}

/**
 * Where a player can stand in the column of block [x] [z] of [world] (the respawn search's standing rules, [standingHeight]), or null when the column has no
 * such place.
 */
internal fun standingPlace(world: World, x: Int, z: Int): Location? {
    val y =
        standingHeight(world.getHighestBlockYAt(x, z, HeightMap.MOTION_BLOCKING), world.minHeight) { columnBlock(world.getBlockAt(x, it, z)) } ?: return null
    return Location(world, x + 0.5, y.toDouble(), z + 0.5)
}

private fun columnBlock(block: Block) = ColumnBlock(block.type, block.blockData.isFaceSturdy(BlockFace.UP, BlockSupport.FULL), block.isPassable, block.isLiquid)

/** Keeps players and entities inside their trio: portals lead to its worlds, and respawns land in it. Worlds outside a trio keep the server's behaviour. */
internal class TrioRouting(private val server: Server) : Listener {
    @EventHandler(ignoreCancelled = true)
    fun onPlayerPortal(event: PlayerPortalEvent) {
        val exit = PortalExit.of(event.from.world.name, event.to.world.environment) ?: return
        exitLocation(exit, event.to)?.let { event.to = it } ?: run { event.isCancelled = true }
    }

    @EventHandler(ignoreCancelled = true)
    fun onEntityPortal(event: EntityPortalEvent) {
        val to = event.to ?: return
        val exit = PortalExit.of(event.from.world.name, to.world.environment) ?: return
        exitLocation(exit, to)?.let { event.to = it } ?: run { event.isCancelled = true }
    }

    @EventHandler
    fun onRespawn(event: PlayerRespawnEvent) {
        val world = respawnWorld(event.player.world.name, event.respawnLocation.world.name) ?: return
        server.getWorld(world)?.let { event.respawnLocation = respawnAt(it) }
    }

    private fun respawnAt(world: World): Location {
        val spawn = world.spawnLocation
        val radius = maxOf(0, world.getGameRuleValue(GameRules.RESPAWN_RADIUS) ?: 0)
        return spreadSpawn(spawn.blockX, spawn.blockZ, radius, Random.Default) { x, z -> standingPlace(world, x, z) } ?: spawnOf(world)
    }

    /** Null when the trio's world is not loaded; the portal then does nothing rather than leave the trio. */
    private fun exitLocation(exit: PortalExit, vanilla: Location): Location? {
        val world = server.getWorld(exit.world) ?: return null
        return when (exit) {
            is PortalExit.Beside -> vanilla.clone().also { it.world = world }
            is PortalExit.Spawn -> spawnOf(world)
        }
    }

    /** The middle of the world's spawn block, as the server's spawn location names its corner. */
    private fun spawnOf(world: World): Location = world.spawnLocation.add(0.5, 0.0, 0.5)
}
