package dev.lamo.feed

import org.slf4j.Logger
import org.slf4j.LoggerFactory
import java.net.Socket
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicReference

internal val LOG: Logger = LoggerFactory.getLogger("lamo.feed")

/**
 * A running feed: the listener, the viewer connected now (one at a time; a new connection replaces it) and its [FeedSync]. [tick] and the
 * `section*` and `column*` hooks are called by the game; [worlds] gives the client level as a [FeedWorld], or null outside a level, and is
 * called on the client thread only.
 */
internal class FeedRuntime(port: Int, token: String, private val worlds: () -> FeedWorld?, private val clock: () -> Long = System::nanoTime) :
    FeedEndpoints, AutoCloseable {
    private class Session(val client: FeedClient, val world: FeedWorld, val sync: FeedSync) {
        var snapshotReported = false
    }

    private val stats = FeedStats()
    private val events = WorldEvents()
    private val client = AtomicReference<FeedClient?>()
    private var session: Session? = null
    private val listener = FeedListener(port, token, this)

    val port: Int get() = listener.port

    override fun observe(socket: Socket) {
        val new = FeedClient(socket, stats)
        stats.startClient()
        client.getAndSet(new)?.close()
        LOG.info("Viewer connected")
        try {
            new.serve()
        } finally {
            client.compareAndSet(new, null)
            LOG.info("Viewer gone")
        }
    }

    override fun statsJson(): String {
        val current = client.get()
        return stats.json(current != null && !current.closed, current?.queueDepth ?: 0)
    }

    fun sectionDirty(cx: Int, sy: Int, cz: Int) {
        if (client.get() != null) events.sectionDirty(SectionKey(cx, sy, cz))
    }

    fun columnLoaded(cx: Int, cz: Int) {
        if (client.get() != null) events.columnLoaded(ColumnPos(cx, cz))
    }

    fun columnUnloaded(cx: Int, cz: Int) {
        if (client.get() != null) events.columnUnloaded(ColumnPos(cx, cz))
    }

    /** Client thread, once per tick. */
    fun tick() {
        val current = client.get()?.takeUnless { it.closed }
        if (current == null) {
            session = null
            return
        }
        val start = clock()
        try {
            val world = worlds()
            var active = session
            if (world == null) {
                session = null
            } else {
                if (active == null || active.client !== current || active.world !== world) {
                    events.clear()
                    active = Session(current, world, FeedSync(world, current, events, clock))
                    session = active
                }
                active.sync.tick()
                reportSnapshot(active)
                if (active.sync.failed) drop(current, "it fell too far behind")
            }
        } catch (e: Exception) {
            LOG.warn("Viewer feed tick failed", e)
            drop(current, "the tick failed")
        }
        stats.recordTick(clock() - start)
    }

    private fun reportSnapshot(active: Session) {
        val result = active.sync.snapshotResult ?: return
        if (active.snapshotReported) return
        active.snapshotReported = true
        stats.recordSnapshot(result)
        LOG.info("Viewer snapshot: {} sections in {} ms", result.sections, "%.0f".format(result.millis))
    }

    private fun drop(dropped: FeedClient, why: String) {
        stats.clientsDropped.incrementAndGet()
        LOG.warn("Dropping viewer: {}", why)
        dropped.close()
    }

    override fun close() {
        listener.close()
        client.getAndSet(null)?.close()
    }
}

/** The mod's one feed, off until [start] finds a config file. Everything here is a no-op while it is off. */
internal object ViewerFeed {
    @Volatile
    private var runtime: FeedRuntime? = null

    /**
     * Starts the feed when `lamo-viewer-feed.json` is in [configDir]; with no file it does nothing at all. A bad config or a port that will not
     * bind is logged and leaves the feed off. Every start closes the feed that is running, then writes a new token to the config's token file, after the port is bound.
     */
    fun start(
        configDir: Path,
        bridgePort: Int,
        home: Path = Path.of(System.getProperty("user.home")),
        worlds: () -> FeedWorld? = MinecraftWorlds,
    ): FeedRuntime? {
        val config = try {
            FeedConfig.load(configDir, bridgePort, home)
        } catch (e: Exception) {
            LOG.error("Viewer feed disabled: {}", e.toString())
            return null
        } ?: return null
        val token = TokenFile.generate()
        stop()
        var opened: FeedRuntime? = null
        try {
            opened = FeedRuntime(config.port, token, worlds)
            TokenFile.write(config.tokenFile, token)
        } catch (e: Exception) {
            LOG.error("Viewer feed disabled: {}", e.toString())
            opened?.close()
            return null
        }
        runtime = opened
        LOG.info("Viewer feed on 127.0.0.1:{}, token in {}", config.port, config.tokenFile)
        return opened
    }

    @JvmStatic
    fun tick() {
        runtime?.tick()
    }

    fun sectionDirty(cx: Int, sy: Int, cz: Int) {
        runtime?.sectionDirty(cx, sy, cz)
    }

    fun columnLoaded(cx: Int, cz: Int) {
        runtime?.columnLoaded(cx, cz)
    }

    fun columnUnloaded(cx: Int, cz: Int) {
        runtime?.columnUnloaded(cx, cz)
    }

    fun stop() {
        runtime?.close()
        runtime = null
    }
}
