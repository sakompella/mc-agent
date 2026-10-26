package dev.lamo

import io.papermc.paper.event.player.AsyncChatEvent
import net.kyori.adventure.text.Component
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer
import org.bukkit.Bukkit
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.entity.Player
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.block.BlockBreakEvent
import org.bukkit.event.block.BlockPlaceEvent
import org.bukkit.event.entity.EntityDamageByEntityEvent
import org.bukkit.event.entity.EntityDamageEvent
import org.bukkit.event.entity.PlayerDeathEvent
import org.bukkit.event.inventory.InventoryCloseEvent
import org.bukkit.event.inventory.InventoryOpenEvent
import org.bukkit.event.player.PlayerCommandPreprocessEvent
import org.bukkit.event.player.PlayerGameModeChangeEvent
import org.bukkit.event.player.PlayerJoinEvent
import org.bukkit.event.player.PlayerMoveEvent
import org.bukkit.event.player.PlayerQuitEvent
import org.bukkit.event.player.PlayerRespawnEvent
import org.bukkit.event.player.PlayerTeleportEvent

/**
 * Captures events for the tracked players. Handlers only read values and enqueue them; formatting and file
 * writes happen on the writer thread. Tick samples and block-crossing moves are recorded only while a run is open.
 */
internal class Telemetry(
    private val recorder: Recorder,
    private val tracked: TrackedPlayers,
    private val cost: CaptureCost,
) : Listener {
    private fun trackedPlayer(entity: Any?): Player? = (entity as? Player)?.takeIf { tracked.has(it.name) }

    private fun emit(player: Player, type: String, fields: Map<String, Any?>) {
        recorder.emit(Event(Bukkit.getCurrentTick().toLong(), System.currentTimeMillis(), player.name, type, fields))
    }

    /** Runs on the main thread every sample period. */
    fun sample() {
        if (recorder.activeRun == null) return
        val started = cost.start()
        for (player in Bukkit.getOnlinePlayers()) {
            trackedPlayer(player)?.let { emit(it, Recorder.TICK_SAMPLE, snapshot(it)) }
        }
        cost.stop(started)
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onMove(event: PlayerMoveEvent) {
        if (!event.hasChangedBlock() || recorder.activeRun == null) return
        val player = trackedPlayer(event.player) ?: return
        val started = cost.start()
        val from = event.from
        val to = event.to
        emit(
            player, "move_block",
            mapOf("from" to from.blockCoordinates(), "to" to to.blockCoordinates(), "to_block" to to.world.getBlockAt(to).type),
        )
        cost.stop(started)
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onDamage(event: EntityDamageEvent) {
        val player = trackedPlayer(event.entity) ?: return
        val fields = mapOf("cause" to event.cause, "amount" to event.damage, "final_damage" to event.finalDamage, "cancelled" to event.isCancelled)
        emit(player, "damage", if (event is EntityDamageByEntityEvent) fields + ("damager" to event.damager.type) else fields)
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onDeath(event: PlayerDeathEvent) {
        val player = trackedPlayer(event.entity) ?: return
        emit(
            player, "death",
            mapOf(
                "cause" to player.lastDamageCause?.cause,
                "message" to plain(event.deathMessage()),
                "keep_inventory" to event.keepInventory,
                "at" to player.location.position(),
            ),
        )
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onRespawn(event: PlayerRespawnEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(
            player, "respawn",
            mapOf("reason" to event.respawnReason, "bed" to event.isBedSpawn, "anchor" to event.isAnchorSpawn, "at" to event.respawnLocation.position()),
        )
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onTeleport(event: PlayerTeleportEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "teleport", mapOf("cause" to event.cause, "from" to event.from.position(), "to" to event.to.position()))
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onGameMode(event: PlayerGameModeChangeEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "gamemode", mapOf("mode" to event.newGameMode, "cause" to event.cause))
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onInventoryOpen(event: InventoryOpenEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "inventory_open", mapOf("inventory" to event.inventory.type, "cancelled" to event.isCancelled))
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onInventoryClose(event: InventoryCloseEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "inventory_close", mapOf("inventory" to event.inventory.type, "reason" to event.reason))
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onJoin(event: PlayerJoinEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "join", mapOf("at" to player.location.position(), "mode" to player.gameMode))
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onQuit(event: PlayerQuitEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "quit", mapOf("reason" to event.reason))
    }

    /** Fires off the main thread. Only reads the event and enqueues. During a run every player's chat is kept, so a scored answer can be put after the line it answers. */
    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onChat(event: AsyncChatEvent) {
        val player = event.player
        if (!tracked.has(player.name) && recorder.activeRun == null) return
        emit(player, "chat", mapOf("message" to plain(event.message())))
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onCommand(event: PlayerCommandPreprocessEvent) {
        val player = trackedPlayer(event.player) ?: return
        emit(player, "command", mapOf("command" to event.message))
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBlockBreak(event: BlockBreakEvent) {
        val player = trackedPlayer(event.player) ?: return
        val block = event.block
        emit(player, "block_break", mapOf("block" to block.type, "x" to block.x, "y" to block.y, "z" to block.z))
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBlockPlace(event: BlockPlaceEvent) {
        val player = trackedPlayer(event.player) ?: return
        val block = event.blockPlaced
        emit(
            player, "block_place",
            mapOf("block" to block.type, "x" to block.x, "y" to block.y, "z" to block.z, "replaced" to event.blockReplacedState.type),
        )
    }

    private companion object {
        fun plain(text: Component?): String? = text?.let { PlainTextComponentSerializer.plainText().serialize(it) }

        fun Location.position(): Map<String, Any?> = mapOf("world" to world?.name, "x" to x, "y" to y, "z" to z)

        fun Location.blockCoordinates(): Map<String, Any?> = mapOf("x" to blockX, "y" to blockY, "z" to blockZ)

        /** Player#isOnGround is deprecated because the client reports it. That client-reported value is what we want to record. */
        @Suppress("DEPRECATION")
        fun snapshot(player: Player): Map<String, Any?> {
            val at = player.location
            val world = at.world
            val feet = world.getBlockAt(at.blockX, at.blockY, at.blockZ).type
            val below = world.getBlockAt(at.blockX, at.blockY - 1, at.blockZ).type
            return mapOf(
                "world" to world.name,
                "x" to at.x, "y" to at.y, "z" to at.z,
                "yaw" to at.yaw, "pitch" to at.pitch,
                "on_ground" to player.isOnGround,
                "sprinting" to player.isSprinting,
                "sneaking" to player.isSneaking,
                "feet" to feet,
                "below" to below,
                "in_lava" to player.isInLava,
                "in_water" to player.isInWater,
                "in_fire" to (feet == Material.FIRE || feet == Material.SOUL_FIRE),
                "fire_ticks" to player.fireTicks,
                "health" to player.health,
                "fall_distance" to player.fallDistance,
            )
        }
    }
}
