package dev.clef.lamo;

import io.papermc.paper.event.player.AsyncChatEvent;
import java.util.Map;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.entity.EntityDamageByEntityEvent;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.inventory.InventoryCloseEvent;
import org.bukkit.event.inventory.InventoryOpenEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerGameModeChangeEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerMoveEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.entity.HumanEntity;

/**
 * Captures events for the tracked players. Handlers only read values and enqueue them; formatting and file
 * writes happen on the writer thread. Tick samples and block-crossing moves are recorded only while a run is open.
 */
final class Telemetry implements Listener {
    private final Recorder recorder;
    private final TrackedPlayers tracked;
    private final CaptureCost cost;

    Telemetry(Recorder recorder, TrackedPlayers tracked, CaptureCost cost) {
        this.recorder = recorder;
        this.tracked = tracked;
        this.cost = cost;
    }

    private boolean tracks(Object entity) {
        return entity instanceof Player player && tracked.has(player.getName());
    }

    private void emit(Player player, String type, Map<String, Object> fields) {
        recorder.emit(new Event(Bukkit.getCurrentTick(), System.currentTimeMillis(), player.getName(), type, fields));
    }

    private static String plain(Component text) {
        return text == null ? null : PlainTextComponentSerializer.plainText().serialize(text);
    }

    /** Runs on the main thread every sample period. */
    void sample() {
        if (recorder.activeRun() == null) {
            return;
        }
        long started = cost.start();
        for (Player player : Bukkit.getOnlinePlayers()) {
            if (tracks(player)) {
                emit(player, Recorder.TICK_SAMPLE, snapshot(player));
            }
        }
        cost.stop(started);
    }

    /** Player#isOnGround is deprecated because the client reports it. That client-reported value is what we want to record. */
    @SuppressWarnings("deprecation")
    private static Map<String, Object> snapshot(Player player) {
        Location at = player.getLocation();
        var world = at.getWorld();
        int bx = at.getBlockX();
        int by = at.getBlockY();
        int bz = at.getBlockZ();
        Material feet = world.getBlockAt(bx, by, bz).getType();
        Material below = world.getBlockAt(bx, by - 1, bz).getType();
        return Fields.of(
                "world", world.getName(),
                "x", at.getX(), "y", at.getY(), "z", at.getZ(),
                "yaw", at.getYaw(), "pitch", at.getPitch(),
                "on_ground", player.isOnGround(),
                "sprinting", player.isSprinting(),
                "sneaking", player.isSneaking(),
                "feet", feet,
                "below", below,
                "in_lava", player.isInLava(),
                "in_water", player.isInWater(),
                "in_fire", feet == Material.FIRE || feet == Material.SOUL_FIRE,
                "fire_ticks", player.getFireTicks(),
                "health", player.getHealth(),
                "fall_distance", player.getFallDistance());
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onMove(PlayerMoveEvent event) {
        if (!event.hasChangedBlock() || recorder.activeRun() == null || !tracks(event.getPlayer())) {
            return;
        }
        long started = cost.start();
        Location from = event.getFrom();
        Location to = event.getTo();
        emit(event.getPlayer(), "move_block", Fields.of(
                "from", Fields.of("x", from.getBlockX(), "y", from.getBlockY(), "z", from.getBlockZ()),
                "to", Fields.of("x", to.getBlockX(), "y", to.getBlockY(), "z", to.getBlockZ()),
                "to_block", to.getWorld().getBlockAt(to).getType()));
        cost.stop(started);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onDamage(EntityDamageEvent event) {
        if (!tracks(event.getEntity())) {
            return;
        }
        Map<String, Object> fields = Fields.of(
                "cause", event.getCause(),
                "amount", event.getDamage(),
                "final_damage", event.getFinalDamage(),
                "cancelled", event.isCancelled());
        if (event instanceof EntityDamageByEntityEvent byEntity) {
            fields.put("damager", byEntity.getDamager().getType());
        }
        emit((Player) event.getEntity(), "damage", fields);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onDeath(PlayerDeathEvent event) {
        Player player = event.getEntity();
        if (!tracks(player)) {
            return;
        }
        EntityDamageEvent last = player.getLastDamageCause();
        emit(player, "death", Fields.of(
                "cause", last == null ? null : last.getCause(),
                "message", plain(event.deathMessage()),
                "keep_inventory", event.getKeepInventory(),
                "at", Fields.position(player.getLocation())));
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onRespawn(PlayerRespawnEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "respawn", Fields.of(
                    "reason", event.getRespawnReason(),
                    "bed", event.isBedSpawn(),
                    "anchor", event.isAnchorSpawn(),
                    "at", Fields.position(event.getRespawnLocation())));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onTeleport(PlayerTeleportEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "teleport", Fields.of(
                    "cause", event.getCause(),
                    "from", Fields.position(event.getFrom()),
                    "to", Fields.position(event.getTo())));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onGameMode(PlayerGameModeChangeEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "gamemode", Fields.of("mode", event.getNewGameMode(), "cause", event.getCause()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onInventoryOpen(InventoryOpenEvent event) {
        HumanEntity who = event.getPlayer();
        if (tracks(who)) {
            emit((Player) who, "inventory_open", Fields.of("inventory", event.getInventory().getType(), "cancelled", event.isCancelled()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onInventoryClose(InventoryCloseEvent event) {
        HumanEntity who = event.getPlayer();
        if (tracks(who)) {
            emit((Player) who, "inventory_close", Fields.of("inventory", event.getInventory().getType(), "reason", event.getReason()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onJoin(PlayerJoinEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "join", Fields.of("at", Fields.position(event.getPlayer().getLocation()), "mode", event.getPlayer().getGameMode()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    void onQuit(PlayerQuitEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "quit", Fields.of("reason", event.getReason()));
        }
    }

    /** Fires off the main thread. Only reads the event and enqueues. */
    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onChat(AsyncChatEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "chat", Fields.of("message", plain(event.message())));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onCommand(PlayerCommandPreprocessEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "command", Fields.of("command", event.getMessage()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onBlockBreak(BlockBreakEvent event) {
        if (tracks(event.getPlayer())) {
            emit(event.getPlayer(), "block_break", Fields.of("block", event.getBlock().getType(), "x", event.getBlock().getX(), "y", event.getBlock().getY(), "z", event.getBlock().getZ()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    void onBlockPlace(BlockPlaceEvent event) {
        if (tracks(event.getPlayer())) {
            var block = event.getBlockPlaced();
            emit(event.getPlayer(), "block_place", Fields.of("block", block.getType(), "x", block.getX(), "y", block.getY(), "z", block.getZ(), "replaced", event.getBlockReplacedState().getType()));
        }
    }
}
