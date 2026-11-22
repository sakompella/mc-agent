package dev.lamo

import java.io.IOException
import org.bukkit.command.Command
import org.bukkit.command.CommandSender
import org.bukkit.command.TabExecutor

/** What runs: this plugin's release, the sha256 of the jar it was loaded from (null when it was not loaded from a file), and the server's version. */
internal data class Build(val plugin: String, val pluginSha256: String?, val server: String)

/**
 * `/lamo run start <id> [<player>...]` (the players are tracked too while the run is open, as a team run's are), `run stop`, `run status`, `respawn protect
 * <seconds>` ([RespawnGuard]), and `world create|load|unload` for task worlds ([Worlds]). Every reply is one line of JSON with an `ok` field, so the evaluator
 * can parse what comes back over RCON.
 */
internal class LamoCommand(
    private val recorder: Recorder,
    private val tracked: TrackedPlayers,
    private val sampleEveryTicks: Int,
    private val build: Build,
    private val worlds: Worlds,
    private val guard: RespawnGuard,
    private val currentTick: () -> Int,
) : TabExecutor {
    sealed interface Parsed {
        data class Start(val id: RunId, val players: List<String> = emptyList()) : Parsed

        data object Stop : Parsed

        data object Status : Parsed

        data class Protect(val seconds: Int) : Parsed

        data class CreateWorld(val name: WorldName, val seed: Long) : Parsed

        data class LoadWorld(val name: WorldName) : Parsed

        data class UnloadWorld(val name: WorldName, val save: Boolean) : Parsed

        data class Invalid(val message: String) : Parsed
    }

    override fun onCommand(sender: CommandSender, command: Command, label: String, args: Array<String>): Boolean {
        sender.sendMessage(Json.of(handle(parse(args))))
        return true
    }

    override fun onTabComplete(sender: CommandSender, command: Command, alias: String, args: Array<String>): List<String> =
        when (args.size) {
            1 -> listOf("run", "respawn", "world")
            2 ->
                if (args[0] == "world") listOf("create", "load", "unload")
                else if (args[0] == "respawn") listOf("protect") else listOf("start", "stop", "status")
            else -> emptyList()
        }

    fun handle(parsed: Parsed): Map<String, Any?> =
        try {
            when (parsed) {
                is Parsed.Start -> start(parsed.id, parsed.players)
                Parsed.Stop -> stop("stop")
                Parsed.Status -> status()
                is Parsed.Protect -> protect(parsed.seconds)
                is Parsed.CreateWorld -> worlds.create(parsed.name, parsed.seed)
                is Parsed.LoadWorld -> worlds.load(parsed.name)
                is Parsed.UnloadWorld -> worlds.unload(parsed.name, parsed.save)
                is Parsed.Invalid -> failure(parsed.message)
            }
        } catch (e: IllegalStateException) {
            failure(e.message)
        } catch (e: IOException) {
            failure(e.message)
        }

    /** Also called on plugin shutdown, so a run left open still gets its closing record. */
    fun stop(reason: String): Map<String, Any?> {
        val id = recorder.activeRun ?: return failure("no run is active")
        val now = System.currentTimeMillis()
        recorder.emit(Event(currentTick().toLong(), now, null, "run_stop", mapOf("run" to id.value, "reason" to reason)))
        val summary = recorder.stopRun()
        guard.clear()
        tracked.endRun()
        return mapOf(
            "ok" to true,
            "run" to id.value,
            "file" to "runs/${summary.file.fileName}",
            "events" to summary.events,
            "bytes" to summary.bytes,
            "by_type" to summary.byType,
            "dropped" to recorder.dropped,
            "io_errors" to recorder.ioErrors,
            "server_ms" to now,
            "tick" to currentTick(),
        )
    }

    private fun protect(seconds: Int): Map<String, Any?> {
        if (recorder.activeRun == null) return failure("no run is active")
        guard.protectTicks = seconds * TICKS_PER_SECOND
        return mapOf("ok" to true, "protect_s" to seconds)
    }

    private fun start(id: RunId, players: List<String>): Map<String, Any?> {
        recorder.startRun(id)
        guard.clear()
        tracked.startRun(players)
        val now = System.currentTimeMillis()
        recorder.emit(
            Event(
                currentTick().toLong(),
                now,
                null,
                "run_start",
                mapOf("run" to id.value, "tracked" to tracked.names.sorted(), "sample_every_ticks" to sampleEveryTicks, "plugin_version" to build.plugin),
            )
        )
        return mapOf("ok" to true, "run" to id.value, "file" to "runs/${id.value}.jsonl", "server_ms" to now, "tick" to currentTick())
    }

    private fun status(): Map<String, Any?> {
        val activeRun = recorder.activeRun
        return mapOf(
            "ok" to true,
            "active" to (activeRun != null),
            "run" to activeRun?.value,
            "events" to recorder.runEvents,
            "queued" to recorder.queued,
            "dropped" to recorder.dropped,
            "io_errors" to recorder.ioErrors,
            "tracked" to tracked.names.sorted(),
            "sample_every_ticks" to sampleEveryTicks,
            "plugin_version" to build.plugin,
            "plugin_sha256" to build.pluginSha256,
            "server_version" to build.server,
            "server_ms" to System.currentTimeMillis(),
            "tick" to currentTick(),
        )
    }

    companion object {
        const val USAGE =
            "usage: /lamo run start <id> [<player>...] | run stop | run status | respawn protect <seconds> | world create <name> <seed> | world load <name> | world unload <name> save|discard"
        private const val TICKS_PER_SECOND = 20

        /** `run start <id>`: the three words before the player names. */
        private const val START_ARGS = 3
        private val PLAYER_NAME = Regex("[A-Za-z0-9_]{1,16}")

        fun parse(args: Array<String>): Parsed =
            when {
                args.firstOrNull() == "world" -> parseWorld(args.drop(1))
                args.firstOrNull() == "respawn" -> parseRespawn(args.drop(1))
                args.firstOrNull() != "run" -> Parsed.Invalid(USAGE)
                args.size >= START_ARGS && args[1] == "start" ->
                    try {
                        val players = args.drop(START_ARGS)
                        require(players.all(PLAYER_NAME::matches)) { "a player name must match ${PLAYER_NAME.pattern}" }
                        Parsed.Start(RunId(args[2]), players)
                    } catch (e: IllegalArgumentException) {
                        Parsed.Invalid(e.message.orEmpty())
                    }
                args.size == 2 && args[1] == "stop" -> Parsed.Stop
                args.size == 2 && args[1] == "status" -> Parsed.Status
                else -> Parsed.Invalid(USAGE)
            }

        private fun parseRespawn(args: List<String>): Parsed {
            val seconds = args.getOrNull(1)?.takeIf { args.size == 2 && args[0] == "protect" }?.toIntOrNull()
            return if (seconds != null && seconds in 0..MAX_PROTECT_S) Parsed.Protect(seconds) else Parsed.Invalid(USAGE)
        }

        private fun parseWorld(args: List<String>): Parsed {
            val (verb, rest) = (args.firstOrNull() ?: return Parsed.Invalid(USAGE)) to args.drop(1)
            val shape =
                when (verb) {
                    "create" -> rest.size == 2 && rest[1].toLongOrNull() != null
                    "load" -> rest.size == 1
                    "unload" -> rest.size == 2 && rest[1] in setOf("save", "discard")
                    else -> false
                }
            if (!shape) return Parsed.Invalid(USAGE)
            val name =
                try {
                    WorldName(rest[0])
                } catch (e: IllegalArgumentException) {
                    return Parsed.Invalid(e.message.orEmpty())
                }
            return when (verb) {
                "create" -> Parsed.CreateWorld(name, rest[1].toLong())
                "load" -> Parsed.LoadWorld(name)
                else -> Parsed.UnloadWorld(name, rest[1] == "save")
            }
        }

        private fun failure(message: String?): Map<String, Any?> = mapOf("ok" to false, "error" to message)
    }
}
