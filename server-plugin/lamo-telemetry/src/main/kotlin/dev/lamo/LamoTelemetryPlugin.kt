package dev.lamo

import java.io.IOException
import java.security.MessageDigest
import java.util.HexFormat
import org.bukkit.Bukkit
import org.bukkit.plugin.java.JavaPlugin

/** Evaluator-only telemetry. It never talks to the player or the agent. */
class LamoTelemetryPlugin : JavaPlugin() {
    private class Running(val recorder: Recorder, val command: LamoCommand)

    private var running: Running? = null

    override fun onEnable() {
        saveDefaultConfig()
        val dataDir = dataFolder.toPath()
        try {
            val tracked = TrackedPlayers.load(config.getStringList("players"), dataDir.resolve("player_name.txt"))
            val sampleEvery = maxOf(1, config.getInt("sample-every-ticks", 1))
            val recorder = Recorder(dataDir, maxOf(1_000, config.getInt("queue-capacity", 200_000)), logger)
            val cost = CaptureCost()
            val telemetry = Telemetry(recorder, tracked, cost)
            val command = LamoCommand(recorder, cost, tracked, sampleEvery, Build(pluginMeta.version, jarSha256(), Bukkit.getVersion()), BukkitWorlds(server), Bukkit::getCurrentTick)
            running = Running(recorder, command)
            val lamo = requireNotNull(getCommand("lamo"))
            lamo.setExecutor(command)
            lamo.tabCompleter = command
            server.pluginManager.registerEvents(telemetry, this)
            server.scheduler.runTaskTimer(this, Runnable { telemetry.sample() }, 1L, sampleEvery.toLong())
            logger.info("tracking ${tracked.names}, sampling every $sampleEvery tick(s), data in $dataDir")
        } catch (e: IOException) {
            logger.severe("telemetry disabled: $e")
            server.pluginManager.disablePlugin(this)
        }
    }

    private fun jarSha256(): String? =
        file.takeIf { it.isFile }?.let { HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(it.readBytes())) }

    override fun onDisable() {
        val session = running ?: return
        try {
            session.command.stop("shutdown")
        } catch (e: IOException) {
            logger.warning("could not close the open run: $e")
        }
        session.recorder.close()
    }
}
