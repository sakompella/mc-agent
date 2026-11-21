package dev.lamo

import java.io.IOException
import java.security.MessageDigest
import java.util.HexFormat
import org.bukkit.Bukkit
import org.bukkit.plugin.java.JavaPlugin

/** Evaluator-only telemetry and task worlds. It never talks to the player or the agent. */
class LamoTelemetryPlugin : JavaPlugin() {
    private class Running(val recorder: Recorder, val command: LamoCommand)

    private var running: Running? = null

    override fun onEnable() {
        val dataDir = dataFolder.toPath()
        try {
            val tracked = TrackedPlayers.load(dataDir.resolve("player_name.txt"))
            val recorder = Recorder(dataDir, QUEUE_CAPACITY, logger)
            val telemetry = Telemetry(recorder, tracked)
            val guard = RespawnGuard()
            val command =
                LamoCommand(
                    recorder,
                    tracked,
                    SAMPLE_EVERY_TICKS,
                    Build(pluginMeta.version, jarSha256(), Bukkit.getVersion()),
                    BukkitWorlds(server),
                    guard,
                    Bukkit::getCurrentTick,
                )
            running = Running(recorder, command)
            val lamo = requireNotNull(getCommand("lamo"))
            lamo.setExecutor(command)
            lamo.tabCompleter = command
            server.pluginManager.registerEvents(telemetry, this)
            server.pluginManager.registerEvents(TrioRouting(server), this)
            server.pluginManager.registerEvents(SafeRespawn(this, recorder, tracked, guard), this)
            server.scheduler.runTaskTimer(this, Runnable { telemetry.sample() }, 1L, SAMPLE_EVERY_TICKS.toLong())
            logger.info("tracking ${tracked.names}, data in $dataDir")
        } catch (e: IOException) {
            logger.severe("telemetry disabled: $e")
            server.pluginManager.disablePlugin(this)
        }
    }

    private fun jarSha256(): String? = file.takeIf { it.isFile }?.let { HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(it.readBytes())) }

    override fun onDisable() {
        val session = running ?: return
        try {
            session.command.stop("shutdown")
        } catch (e: IOException) {
            logger.warning("could not close the open run: $e")
        }
        session.recorder.close()
    }

    private companion object {
        const val SAMPLE_EVERY_TICKS = 1
        const val QUEUE_CAPACITY = 200_000 // records waiting for the writer thread; past this, new ones are dropped and counted, never blocking the server
    }
}
