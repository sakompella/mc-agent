package dev.lamo

import java.io.BufferedWriter
import java.io.IOException
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.APPEND
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.util.TreeMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong
import java.util.logging.Logger

/**
 * Buffered, asynchronous JSONL output. Callers only enqueue events. One writer thread formats and writes them. While a run is open, every event goes to
 * `runs/<id>.jsonl`. Otherwise only discrete events (not tick samples) go to `idle.jsonl`, which rolls over at [IDLE_MAX_BYTES].
 */
internal class Recorder(dataDir: Path, private val capacity: Int, private val log: Logger) : AutoCloseable {
    /** A stopped run's file and what it holds, and the events of the run that were dropped or failed to be written. */
    data class RunSummary(val file: Path, val events: Long, val bytes: Long, val byType: Map<String, Long>, val dropped: Long, val ioErrors: Long)

    private sealed interface Item

    private class Line(val event: Event) : Item

    private class Open(val file: Path, val done: CompletableFuture<Unit>) : Item

    private class Close(val done: CompletableFuture<RunSummary>) : Item

    private data object Shutdown : Item

    /** The open run's file. Only the writer thread touches it. */
    private class OpenRun(val file: Path, val writer: BufferedWriter) {
        val byType = TreeMap<String, Long>()
        var count = 0L
    }

    /** Only the writer thread touches these. */
    private class Sinks {
        var run: OpenRun? = null
        var idle: BufferedWriter? = null
        var idleBytes = 0L
        var lastFlushMs = System.currentTimeMillis()
    }

    private val runsDir = dataDir.resolve("runs")
    private val idleFile = dataDir.resolve("idle.jsonl")
    private val queue = LinkedBlockingQueue<Item>()
    private val droppedRecords = AtomicLong()
    private val ioErrorCount = AtomicLong()
    private val runEventCount = AtomicLong()
    private val writer: Thread

    @Volatile
    var activeRun: RunId? = null
        private set

    val queued: Long
        get() = queue.size.toLong()

    val dropped: Long
        get() = droppedRecords.get()

    val ioErrors: Long
        get() = ioErrorCount.get()

    val runEvents: Long
        get() = runEventCount.get()

    init {
        Files.createDirectories(runsDir)
        writer =
            Thread(::writeLoop, "lamo-telemetry-writer").apply {
                isDaemon = true
                start()
            }
    }

    fun runFile(id: RunId): Path = runsDir.resolve("${id.value}.jsonl")

    /** Never blocks. When the writer is far behind, the event is dropped and counted, unless it marks a run's start or stop. */
    fun emit(event: Event) {
        if (queue.size >= capacity && event.type !in RUN_MARKERS) {
            droppedRecords.incrementAndGet()
            return
        }
        queue.add(Line(event))
    }

    /** Opens the run file. Fails if a run is open or the id was used before, so a run file is never overwritten. */
    fun startRun(id: RunId) {
        val active = activeRun
        check(active == null) { "run ${active?.value} is already active" }
        val file = runFile(id)
        check(!Files.exists(file)) { "run id ${id.value} was used before" }
        val done = CompletableFuture<Unit>()
        queue.add(Open(file, done))
        done.awaitWriter()
        droppedRecords.set(0)
        ioErrorCount.set(0)
        activeRun = id
    }

    /** Returns after the run file is flushed and closed. */
    fun stopRun(): RunSummary {
        checkNotNull(activeRun) { "no run is active" }
        activeRun = null
        val done = CompletableFuture<RunSummary>()
        queue.add(Close(done))
        return done.awaitWriter()
    }

    override fun close() {
        queue.add(Shutdown)
        try {
            writer.join(TimeUnit.SECONDS.toMillis(CONTROL_TIMEOUT_S))
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun <T> CompletableFuture<T>.awaitWriter(): T =
        try {
            get(CONTROL_TIMEOUT_S, TimeUnit.SECONDS)
        } catch (@Suppress("SwallowedException") e: ExecutionException) { // its cause is what gets thrown; the wrapper adds nothing
            throw e.cause as? IOException ?: IOException(e.cause)
        } catch (e: TimeoutException) {
            giveUp(IOException("writer thread did not answer in $CONTROL_TIMEOUT_S s", e))
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            giveUp(IOException("interrupted", e))
        }

    /** Fails with [failure] unless the writer answered first. The writer then finds its answer refused, and undoes what it did for it. */
    private fun <T> CompletableFuture<T>.giveUp(failure: IOException): T {
        completeExceptionally(failure)
        return awaitWriter()
    }

    private fun writeLoop() {
        val sinks = Sinks()
        try {
            while (true) {
                val item = queue.poll(FLUSH_MS, TimeUnit.MILLISECONDS)
                if (item == null) {
                    flush(sinks)
                    continue
                }
                try {
                    when (item) {
                        is Line -> write(sinks, item.event)
                        is Open -> openRun(sinks, item)
                        is Close -> closeRun(sinks, item)
                        Shutdown -> {
                            sinks.run?.writer.closeQuietly()
                            sinks.idle.closeQuietly()
                            return
                        }
                    }
                } catch (e: IOException) {
                    failed(e)
                }
                if (System.currentTimeMillis() - sinks.lastFlushMs >= FLUSH_MS) {
                    flush(sinks)
                }
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun failed(e: IOException) {
        if (ioErrorCount.getAndIncrement() == 0L) {
            log.warning("telemetry write failed: $e")
        }
    }

    private fun write(sinks: Sinks, event: Event) {
        val line = Json.line(event)
        val run = sinks.run
        if (run != null) {
            run.writer.write(line)
            run.writer.write('\n'.code)
            run.byType.merge(event.type, 1L) { a, b -> a + b }
            run.count++
            runEventCount.set(run.count)
        } else if (event.type != TICK_SAMPLE) {
            writeIdle(sinks, line)
        }
    }

    private fun writeIdle(sinks: Sinks, line: String) {
        val idle =
            sinks.idle
                ?: run {
                    sinks.idleBytes = if (Files.exists(idleFile)) Files.size(idleFile) else 0
                    Files.newBufferedWriter(idleFile, UTF_8, CREATE, APPEND).also { sinks.idle = it }
                }
        idle.write(line)
        idle.write('\n'.code)
        sinks.idleBytes += line.length + 1
        if (sinks.idleBytes > IDLE_MAX_BYTES) {
            idle.close()
            sinks.idle = null
            Files.move(idleFile, idleFile.resolveSibling("idle.1.jsonl"), REPLACE_EXISTING)
        }
    }

    private fun openRun(sinks: Sinks, open: Open) {
        // A run's Close comes before the next Open, so no run should be open here; if one is, its writer must not leak.
        sinks.run?.writer.closeQuietly()
        sinks.run = null
        try {
            val run = OpenRun(open.file, Files.newBufferedWriter(open.file, UTF_8, CREATE_NEW, WRITE))
            if (open.done.complete(Unit)) {
                sinks.run = run
                runEventCount.set(0)
            } else {
                // startRun gave up waiting, so no run is active: its file goes, and its id stays free.
                run.writer.close()
                Files.delete(open.file)
            }
        } catch (e: IOException) {
            if (!open.done.completeExceptionally(e)) failed(e)
        }
    }

    private fun closeRun(sinks: Sinks, close: Close) {
        val run = checkNotNull(sinks.run)
        try {
            run.writer.close()
            close.done.complete(RunSummary(run.file, run.count, Files.size(run.file), run.byType.toMap(), droppedRecords.get(), ioErrorCount.get()))
        } catch (e: IOException) {
            close.done.completeExceptionally(e)
        } finally {
            sinks.run = null
        }
    }

    private fun flush(sinks: Sinks) {
        sinks.lastFlushMs = System.currentTimeMillis()
        try {
            sinks.run?.writer?.flush()
            sinks.idle?.flush()
        } catch (e: IOException) {
            failed(e)
        }
    }

    /** The server is shutting down, or the run it ends was already lost; nothing useful is left to do with a close error. */
    private fun BufferedWriter?.closeQuietly() {
        try {
            this?.close()
        } catch (_: IOException) {}
    }

    companion object {
        const val TICK_SAMPLE = "tick"
        private val RUN_MARKERS = setOf("run_start", "run_stop")
        const val IDLE_MAX_BYTES = 10L shl 20
        private const val FLUSH_MS = 200L
        private const val CONTROL_TIMEOUT_S = 5L
    }
}
