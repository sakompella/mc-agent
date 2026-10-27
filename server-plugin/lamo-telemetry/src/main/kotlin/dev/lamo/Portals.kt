package dev.lamo

import org.bukkit.Location
import org.bukkit.Server
import org.bukkit.World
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
        server.getWorld(world)?.let { event.respawnLocation = spawnOf(it) }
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
