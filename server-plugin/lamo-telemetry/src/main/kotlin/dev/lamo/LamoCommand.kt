package dev.lamo

import java.io.IOException
import org.bukkit.command.Command
import org.bukkit.command.CommandSender
import org.bukkit.command.TabExecutor

/**
 * `/lamo run start <id>`, `run stop` and `run status`. Every reply is one line of JSON with an `ok` field, so the
 * evaluator can parse what comes back over RCON.
 */
/** What runs: this plugin's release, the sha256 of the jar it was loaded from (null when it was not loaded from a file), and the server's version. */
internal data class Build(val plugin: String, val pluginSha256: String?, val server: String)

internal class LamoCommand(
    private val recorder: Recorder,
    private val cost: CaptureCost,
    private val tracked: TrackedPlayers,
    private val sampleEveryTicks: Int,
    private val build: Build,
    private val currentTick: () -> Int,
) : TabExecutor {
    sealed interface Parsed {
        data class Start(val id: RunId) : Parsed

        data object Stop : Parsed

        data object Status : Parsed

        data class Invalid(val message: String) : Parsed
    }

    override fun onCommand(sender: CommandSender, command: Command, label: String, args: Array<String>): Boolean {
        sender.sendMessage(Json.of(handle(parse(args))))
        return true
    }

    override fun onTabComplete(sender: CommandSender, command: Command, alias: String, args: Array<String>): List<String> =
        when (args.size) {
            1 -> listOf("run")
            2 -> listOf("start", "stop", "status")
            else -> emptyList()
        }

    fun handle(parsed: Parsed): Map<String, Any?> =
        try {
            when (parsed) {
                is Parsed.Start -> start(parsed.id)
                Parsed.Stop -> stop("stop")
                Parsed.Status -> status()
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
        return mapOf(
            "ok" to true,
            "run" to id.value,
            "file" to "runs/${summary.file.fileName}",
            "events" to summary.events,
            "bytes" to summary.bytes,
            "by_type" to summary.byType,
            "dropped" to recorder.dropped,
            "io_errors" to recorder.ioErrors,
            "capture" to cost.snapshot(),
            "server_ms" to now,
            "tick" to currentTick(),
        )
    }

    private fun start(id: RunId): Map<String, Any?> {
        recorder.startRun(id)
        cost.reset()
        val now = System.currentTimeMillis()
        recorder.emit(
            Event(
                currentTick().toLong(), now, null, "run_start",
                mapOf("run" to id.value, "tracked" to tracked.names.sorted(), "sample_every_ticks" to sampleEveryTicks, "plugin_version" to build.plugin),
            ),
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
            "capture" to cost.snapshot(),
            "plugin_version" to build.plugin,
            "plugin_sha256" to build.pluginSha256,
            "server_version" to build.server,
            "server_ms" to System.currentTimeMillis(),
            "tick" to currentTick(),
        )
    }

    companion object {
        const val USAGE = "usage: /lamo run start <id> | run stop | run status"

        fun parse(args: Array<String>): Parsed =
            when {
                args.firstOrNull() != "run" -> Parsed.Invalid(USAGE)
                args.size == 3 && args[1] == "start" ->
                    try {
                        Parsed.Start(RunId(args[2]))
                    } catch (e: IllegalArgumentException) {
                        Parsed.Invalid(e.message.orEmpty())
                    }
                args.size == 2 && args[1] == "stop" -> Parsed.Stop
                args.size == 2 && args[1] == "status" -> Parsed.Status
                else -> Parsed.Invalid(USAGE)
            }

        private fun failure(message: String?): Map<String, Any?> = mapOf("ok" to false, "error" to message)
    }
}
