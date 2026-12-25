package dev.lamo

import com.google.gson.Gson
import com.mojang.blaze3d.platform.NativeImage
import com.mojang.blaze3d.systems.RenderSystem
import com.sun.net.httpserver.HttpServer
import dev.lamo.mixin.KeyMappingAccessor
import java.awt.image.BufferedImage
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.MessageDigest
import java.util.HexFormat
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.imageio.ImageIO
import net.fabricmc.api.ClientModInitializer
import net.fabricmc.loader.api.FabricLoader
import net.fabricmc.loader.api.metadata.ModOrigin
import net.minecraft.client.KeyMapping
import net.minecraft.client.Minecraft
import net.minecraft.client.Screenshot
import net.minecraft.client.gui.screens.DeathScreen
import net.minecraft.client.input.MouseButtonEvent
import net.minecraft.client.input.MouseButtonInfo
import net.minecraft.client.player.LocalPlayer
import org.lwjgl.system.SharedLibrary
import org.slf4j.Logger
import org.slf4j.LoggerFactory

object Lamo : ClientModInitializer {
    internal val LOG: Logger = LoggerFactory.getLogger("lamo")
    internal val JSON = Gson()
    /** Drawn frames. [LOOP] counts every loop cycle, drawn or not. */
    internal val STATS = FrameStats()
    internal val LOOP = FrameStats()
    internal val INPUT = ControlSession(log = { LOG.warn("Control refused: {}", it) })

    /** The number of the open screen, for frames and clicks. Client thread only. */
    private val screens = ScreenIdentity()
    internal val VULKAN = FabricLoader.getInstance().isModLoaded("vulkanmod")
    internal val convert: ExecutorService = Executors.newSingleThreadExecutor { daemon(it, "lamo-convert") }
    /** A frame's pixels are being read back and converted: set on the render thread, cleared once the picture is published or the readback failed. */
    internal val busy = AtomicBoolean()

    /** Somebody asked for pixels: the next capture reads its frame's pixels back, and clears this. */
    private val pixelsWanted = AtomicBoolean()
    internal val capturePixels = AtomicLong()
    internal val captureCalls = AtomicLong()
    internal val captureNanos = AtomicLong()
    internal val captureMaxNanos = AtomicLong()

    /** The newest captured frame, published as it is captured. */
    @Volatile internal var newest: FrameMeta? = null

    /** The newest frame captured with its pixels, published once they are read back and converted. */
    @Volatile internal var newestPicture: Frame? = null
    @Volatile internal var health: Map<String, Any> = mapOf("ok" to false)

    /** The client's pace at its latest tick: frames drawn per second and the time since the tick before, in ms. Null before two ticks. */
    @Volatile internal var pace: Map<String, Int>? = null
    @Volatile private var lastTickAt: Long? = null

    /** Client ticks since the bridge started. A frame keeps the count it was captured at: a tick and a frame drawn before it can share a millisecond. */
    private val ticks = AtomicLong()

    /** Whether this loop cycle draws a frame. Render thread only. */
    @JvmField var drawThisCycle = true
    private val mod by lazy { FabricLoader.getInstance().getModContainer("lamo").orElseThrow() }
    private val modVersion: String by lazy { mod.metadata.version.friendlyString }

    /** The sha256 of the jar this mod was loaded from; null when it was not loaded from one jar, as in a development run. */
    private val modSha256: String? by lazy {
        mod.origin
            .takeIf { it.kind == ModOrigin.Kind.PATH }
            ?.paths
            ?.singleOrNull()
            ?.takeIf { Files.isRegularFile(it) }
            ?.let { HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(it))) }
    }

    /**
     * The reads of the newest captured frames, one list and one lease per kind, oldest first. The render thread adds reads of a kind while a client has asked
     * for that kind lately; HTTP threads only ask, and get a read only for the frame it was computed for.
     */
    internal val heightGrids = ReadLease<HeightGridReport>("Height grid")
    internal val crosshairs = ReadLease<CrosshairReport>("Crosshair")
    internal val entitiesInView = ReadLease<EntitiesReport>("Entities in view")
    internal val visibleSurfaces = ReadLease<SurfacesReport>("Visible surfaces")
    internal val around = ReadLease<AroundReport>("Around")
    internal val screenCues = ReadLease<ScreenCuesReport>("Screen cues")

    @Volatile internal var captureSubmitMs = 0.0

    @JvmField @Volatile var displayMs = 0.0

    private val holds = HoldExpiry<Action>(System.currentTimeMillis())
    private val taps = HashSet<Action>()
    private var lastCapture = 0L
    private var frameId = 0L
    private var rendererDescription: String? = null
    private var screenReadFailed = false

    /** [demand] is null when every loop cycle draws: with `render_on_demand` off, and on VulkanMod, whose frame path the skips are not made for. */
    private class Running(val config: BridgeConfig, val server: HttpServer, val http: ExecutorService, val demand: RenderDemand?)

    @Volatile private var running: Running? = null

    private val demand
        get() = running?.demand

    private const val FRESH_FRAME_WAIT_NANOS = 100_000_000L

    /** How long a request for pixels waits for the picture of the frame it was given, past the wait for a fresh frame: a draw, a readback and a conversion. */
    private const val PICTURE_WAIT_NANOS = 250_000_000L

    /** Whether any kind of read is wanted: screen masks are collected for the frame while one is. */
    internal fun readsWanted(now: Long) =
        heightGrids.wanted(now) ||
            crosshairs.wanted(now) ||
            entitiesInView.wanted(now) ||
            visibleSurfaces.wanted(now) ||
            around.wanted(now) ||
            screenCues.wanted(now)

    /**
     * What a frame was captured with besides its pixels. [screenId] is the [ScreenIdentity] number of the screen the frame was drawn with and [screen] what
     * that screen showed, null when it could not be read. [camera] is where its camera pointed, null with no world, and [inBlock] where the player's feet were
     * within their block at the latest client tick, null without a player; [position] is where they were from the world spawn, kept in every frame and sent
     * only to a request that asks for it (`position=1`). [size] is the frame's own.
     */
    internal class FrameMeta(
        val id: Long,
        val captured: Captured,
        val size: FrameSize,
        val screenId: Long,
        val screen: ScreenReport?,
        val camera: CameraAngles?,
        val inBlock: InBlock?,
        val position: Position?,
    )

    /** When a frame was captured: the epoch time in ms, and the number of client ticks before it. */
    internal class Captured(val atMs: Long, val tick: Long)

    /** A frame's size in pixels. */
    internal class FrameSize(val width: Int, val height: Int)

    /** [convertMs] is the time to turn the read pixels into [image]. */
    internal class Frame(val meta: FrameMeta, val readbackMs: Double, val convertMs: Double, val image: BufferedImage)

    private fun daemon(runnable: Runnable, name: String) = Thread(runnable, name).apply { isDaemon = true }

    override fun onInitializeClient() {
        System.setProperty("java.awt.headless", "true")
        System.setProperty("sun.net.httpserver.maxReqTime", "10")
        System.setProperty("sun.net.httpserver.maxRspTime", "10")
        // The JDK server writes response headers and body as two small segments. Without TCP_NODELAY the body waits
        // for the peer's delayed ACK, about 40 ms on Linux, on every small response (measured on a Linux host and over ssh).
        System.setProperty("sun.net.httpserver.nodelay", "true")
        ImageIO.setUseCache(false)
        try {
            val config = BridgeConfig.load(FabricLoader.getInstance().configDir.resolve(BridgeConfig.FILE), JSON)
            val server = HttpServer.create(InetSocketAddress(config.bindAddress, config.port), 16)
            val http = BridgeHttp.executor()
            server.executor = http
            server.createContext("/") { BridgeHttp.handle(it, config) }
            server.start()
            running = Running(config, server, http, config.renderOnDemand?.takeUnless { VULKAN }?.let(::RenderDemand))
            TickWatchdog.start { lastTickAt }
            LOG.info("Listening on {}:{}", config.bind, config.port)
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // the bridge failing to start must not stop the game
            LOG.error("Bridge disabled: {}", e.toString())
        }
    }

    private fun rendererInfo(): String {
        rendererDescription?.let {
            return it
        }
        val gpu = RenderSystem.getDevice()
        var description = "${gpu.backendName} / ${gpu.renderer} / ${gpu.vendor} / ${gpu.version}"
        if (VULKAN) {
            try {
                val device = Class.forName("net.vulkanmod.vulkan.device.DeviceManager").getField("device").get(null)
                description += " / driver " + device.javaClass.getField("driverVersion").get(device)
                val provider = Class.forName("org.lwjgl.vulkan.VK").getMethod("getFunctionProvider").invoke(null)
                if (provider is SharedLibrary) description += " / " + provider.name
            } catch (e: ReflectiveOperationException) {
                LOG.debug("Vulkan driver detail unavailable", e)
            }
        }
        LOG.info("Renderer: {}", description)
        rendererDescription = description
        return description
    }

    @JvmStatic
    fun frameStart() {
        HeightGridReader.frameStarted()
        CueHooks.frameStarted(screenCues.wanted(System.nanoTime()))
        if (running != null) LOOP.record(System.nanoTime())
    }

    /** The loop rate `render_on_demand` sets, or null when every cycle draws at the options' frame cap. */
    @JvmStatic fun loopFps(): Int? = demand?.settings?.loopFps

    /** Decides, after the cycle's ticks and before its clear, whether this cycle draws. */
    @JvmStatic
    fun decideDraw(): Boolean {
        val onDemand = demand
        drawThisCycle = onDemand == null || onDemand.decide(System.nanoTime(), screens.observe(Minecraft.getInstance().screen)) != null
        return drawThisCycle
    }

    /**
     * Waits up to [FRESH_FRAME_WAIT_NANOS] for a frame captured at or after the latest client tick, so a reader never gets a frame from before an input the
     * client has applied. Returns the time waited in ms. Only when frames are drawn on demand; HTTP threads.
     */
    internal fun awaitFreshFrame(): Double {
        val onDemand = demand ?: return 0.0
        val tick = ticks.get().takeIf { it > 0 } ?: return 0.0
        val waited = awaitFrameAfterTick(tick, { newest?.captured?.tick }, onDemand::want, FRESH_FRAME_WAIT_NANOS)
        if (waited > 0) onDemand.waited(waited)
        return waited / NANOS_PER_MS
    }

    /**
     * Waits until the newest picture shows the newest frame after [awaitFreshFrame], whose wait it includes, or [PICTURE_WAIT_NANOS] passed; the caller then
     * takes [livePicture]. Captures read pixels back only when a request like this asks for them. HTTP threads.
     */
    internal fun awaitPicture() {
        pixelsWanted.set(true)
        awaitFreshFrame()
        val target = newest?.id ?: return
        // A picture of the newest frame needs no other: a waiter that still lacks one asks again below.
        if (pictured(target)) pixelsWanted.set(false)
        val start = System.nanoTime()
        while (!pictured(target) && System.nanoTime() - start < PICTURE_WAIT_NANOS) {
            // Without a readback in flight, no capture so far has the pixels: ask for them with the next one.
            if (!busy.get() && !pictured(target)) {
                pixelsWanted.set(true)
                demand?.want()
            }
            Thread.sleep(1)
        }
    }

    /** The newest frame, or null before the first and once it is stale: a client that is stuck shows nothing, not what it showed last. */
    internal fun liveFrame(): FrameMeta? = newest?.takeUnless { isStaleFrame(it.captured.atMs, System.currentTimeMillis()) }

    /** The newest picture, by the rule of [liveFrame]. */
    internal fun livePicture(): Frame? = newestPicture?.takeUnless { isStaleFrame(it.meta.captured.atMs, System.currentTimeMillis()) }

    private fun pictured(frame: Long) = (newestPicture?.meta?.id ?: 0) >= frame

    /**
     * The time from the latest client tick to [now], in ms, for `/health`: the render loop's [health] stays as it was when the client thread stalls. Null
     * before the first tick.
     */
    internal fun tickAgeMs(now: Long): Long? = lastTickAt?.let { now - it }

    internal fun demandStats(): Map<String, Any> = demand?.snapshot().orEmpty()

    internal fun resetDemandStats() {
        demand?.reset()
    }

    @JvmStatic
    fun capture() {
        val config = running?.config ?: return
        val mc = Minecraft.getInstance()
        if (!VULKAN) pollReadback()
        refreshHealth(mc)
        if (drawThisCycle) frameDrawn(mc, config)
    }

    private fun pollReadback() {
        try {
            GlFrameCapture.poll()
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // a failed readback is logged and the next frame tries again
            busy.set(false)
            LOG.warn("PBO readback failed", e)
        }
    }

    private fun refreshHealth(mc: Minecraft) {
        try {
            val limits = mc.framerateLimitTracker
            health =
                mapOf(
                    "ok" to true,
                    "minecraft_version" to "1.21.11",
                    "mod_version" to modVersion,
                    "renderer" to rendererInfo(),
                    "window_width" to mc.window.width,
                    "window_height" to mc.window.height,
                    "fps" to drawnFps(),
                    "loop_fps" to mc.fps,
                    "throttle_reason" to limits.throttleReason.toString(),
                    "fps_limit" to limits.framerateLimit,
                    "display_ms" to displayMs,
                ) + lookSettings(mc.options.fov().get(), mc.options.gamma().get()) + listOfNotNull(modSha256?.let { "mod_sha256" to it })
        } catch (ignored: Exception) {
            // Renderer startup may not be complete.
        }
    }

    /** A frame was drawn this cycle: it counts, and is captured when one is due and no readback is in flight. */
    private fun frameDrawn(mc: Minecraft, config: BridgeConfig) {
        val now = System.nanoTime()
        STATS.record(now)
        SubtitleCapture.frameDrawn(mc, now)
        val onDemand = demand
        if (onDemand == null && now - lastCapture < config.captureIntervalMs * NANOS_PER_MS.toLong()) return
        // Only this thread sets busy, so the flag cannot be taken between this check and captureFrame.
        if (busy.get()) {
            onDemand?.want()
            return
        }
        lastCapture = now
        captureFrame(mc, now)
    }

    /** Publishes the frame drawn this cycle, its reads and its meta, and starts reading its pixels back when somebody asked for pixels. */
    private fun captureFrame(mc: Minecraft, now: Long) {
        val capturedAt = System.currentTimeMillis()
        val id = ++frameId
        INPUT.framed(ControlSession.FrameStamp(id, capturedAt))
        val screenId = screens.observe(mc.screen)
        val screen = readScreen(mc, screenId)
        val camera = mc.level?.let { mc.gameRenderer.mainCamera.let { view -> CameraAngles.of(view.xRot(), view.yRot()) } }
        val inBlock = mc.player?.let { InBlock.of(Feet(it.x, it.y, it.z)) }
        val position = mc.player?.let { player -> mc.level?.respawnData?.pos()?.let { Position.of(Feet(player.x, player.y, player.z), it.x, it.z) } }
        publishReads(id)
        val target = mc.mainRenderTarget
        val meta = FrameMeta(id, Captured(capturedAt, ticks.get()), FrameSize(target.width, target.height), screenId, screen, camera, inBlock, position)
        newest = meta
        try {
            if (pixelsWanted.getAndSet(false)) readPixels(mc, meta, now)
        } finally {
            val duration = System.nanoTime() - now
            captureSubmitMs = duration / NANOS_PER_MS
            captureNanos.addAndGet(duration)
            captureMaxNanos.accumulateAndGet(duration, Math::max)
            captureCalls.incrementAndGet()
        }
    }

    /** Starts reading back the pixels of the frame [meta] names, which publishes its picture once they are converted. */
    private fun readPixels(mc: Minecraft, meta: FrameMeta, now: Long) {
        busy.set(true)
        capturePixels.incrementAndGet()
        try {
            if (!VULKAN) {
                GlFrameCapture.submit(meta)
            } else {
                Screenshot.takeScreenshot(mc.mainRenderTarget) { image ->
                    val readback = (System.nanoTime() - now) / NANOS_PER_MS
                    try {
                        convert.execute { convert(image, meta, readback) }
                    } catch (ignored: RejectedExecutionException) {
                        image.close()
                        busy.set(false)
                    }
                }
            }
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // a failed capture is logged and the next frame tries again
            busy.set(false)
            LOG.warn("Capture failed", e)
        }
    }

    private fun convert(image: NativeImage, meta: FrameMeta, readback: Double) {
        try {
            image.use { native ->
                val start = System.nanoTime()
                // getPixels returns a fresh ARGB array, so the image may own native.
                val copy = FramePixels.image(native.pixels, native.width, native.height)
                newestPicture = Frame(meta, readback, (System.nanoTime() - start) / NANOS_PER_MS, copy)
            }
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // a failed conversion is logged and the next frame tries again
            LOG.warn("Frame conversion failed", e)
        } finally {
            busy.set(false)
        }
    }

    private fun keyFor(action: Action): KeyMapping? {
        val o = Minecraft.getInstance().options
        return when (action) {
            Action.FORWARD -> o.keyUp
            Action.BACK -> o.keyDown
            Action.LEFT -> o.keyLeft
            Action.RIGHT -> o.keyRight
            Action.JUMP -> o.keyJump
            Action.SNEAK -> o.keyShift
            Action.SPRINT -> o.keySprint
            Action.ATTACK -> o.keyAttack
            Action.USE -> o.keyUse
            Action.INVENTORY -> o.keyInventory
            Action.DROP -> o.keyDrop
            Action.HOTBAR_1,
            Action.HOTBAR_2,
            Action.HOTBAR_3,
            Action.HOTBAR_4,
            Action.HOTBAR_5,
            Action.HOTBAR_6,
            Action.HOTBAR_7,
            Action.HOTBAR_8,
            Action.HOTBAR_9 -> o.keyHotbarSlots[action.ordinal - Action.HOTBAR_1.ordinal]
            Action.CLOSE_SCREEN,
            Action.RESPAWN -> null
        }
    }

    private fun down(action: Action, value: Boolean) {
        keyFor(action)?.let { (it as KeyMappingAccessor).lamoSetDown(value) }
    }

    @Suppress("ElseCaseInsteadOfExhaustiveWhen") // the twenty key actions share one branch
    private fun press(action: Action) {
        val mc = Minecraft.getInstance()
        when (action) {
            Action.CLOSE_SCREEN -> mc.screen?.onClose()
            Action.RESPAWN -> {
                val player = mc.player
                if (mc.screen is DeathScreen && player != null) {
                    player.respawn()
                    mc.setScreen(null)
                }
            }
            else -> {
                if (mc.screen != null || mc.player == null) return
                down(action, true)
                val accessor = checkNotNull(keyFor(action)) as KeyMappingAccessor
                accessor.lamoSetClicks(accessor.lamoClicks() + 1)
            }
        }
    }

    @JvmStatic
    fun tick() {
        if (running == null) return
        val now = System.currentTimeMillis()
        lastTickAt?.let { pace = mapOf("fps" to drawnFps(), "tickIntervalMs" to (now - it).toInt()) }
        lastTickAt = now
        ticks.incrementAndGet()
        val mc = Minecraft.getInstance()
        GameEventCapture.tick(mc)
        Reconnector.tick(mc, now)
        // Notice screens that open and close between frames, so a click on the older one is refused.
        screens.observe(mc.screen)
        for (action in taps) if (action !in holds.held) down(action, false)
        taps.clear()
        INPUT.tick(
            now,
            releaseKeys = { releaseHeldAndTapped() },
            apply = { request -> applyInput(request, now) },
            heldKeys = { heldNames(now) },
            feet = mc.player?.let { Feet(it.x, it.y, it.z) },
        )
        val noScreen = mc.screen == null
        for (action in holds.held) down(action, noScreen)
    }

    private fun releaseHeldAndTapped() {
        for (action in holds.held + taps) down(action, false)
        holds.releaseAll()
        taps.clear()
    }

    private fun heldNames(now: Long): List<String> {
        for (action in holds.expire(now)) down(action, false)
        return (holds.held + taps).map { it.wire }.sorted()
    }

    private fun applyInput(request: InputRequest, now: Long): ControlSession.Application {
        holds.noteInput(now)
        demand?.inputApplied()
        if (request.releaseAll) {
            for (action in holds.held) down(action, false)
            holds.releaseAll()
        }
        for (action in request.release) {
            holds.release(action)
            taps.remove(action)
            down(action, false)
        }
        for (action in request.hold) if (holds.hold(action, now, request.holdMs)) press(action)
        for (action in request.tap) {
            press(action)
            taps.add(action)
        }
        val turn = request.look?.let { Turn.applied(it, Minecraft.getInstance().player?.let(::PlayerTurn)) }
        return request.click?.let(::click)?.let(ControlSession.Application::Refused) ?: ControlSession.Application.Applied(turn)
    }

    private fun drawnFps() = demand?.drawnPerSecond ?: Minecraft.getInstance().fps

    private class PlayerTurn(private val player: LocalPlayer) : Turnable {
        override val yaw
            get() = player.yRot

        override val pitch
            get() = player.xRot

        override fun turn(mouseYaw: Double, mousePitch: Double) = player.turn(mouseYaw, mousePitch)
    }

    /** Presses and releases the click's point on the open screen as a mouse would, or refuses it (the reason) and does nothing; see [GuiClick.decide]. */
    private fun click(click: ClickRequest): ControlSession.Refusal? {
        val mc = Minecraft.getInstance()
        val screen = mc.screen
        val open = screens.observe(screen)
        val kind = screen?.let { ScreenReader.kindOf(it.javaClass) } ?: ScreenKind.OTHER
        val decision =
            GuiClick.decide(click, open.takeIf { screen != null }, kind, mc.window.guiScaledWidth, mc.window.guiScaledHeight) { index ->
                screen?.let { ContainerSlots.center(it, index) }
            }
        val press =
            when (decision) {
                is GuiClick.Decision.Refused -> {
                    if (decision.reason == ControlSession.Refusal.SCREEN_NOT_CLICKABLE) LOG.info("Click refused: the {} screen takes no clicks", kind.wire)
                    return decision.reason
                }
                is GuiClick.Decision.Press -> decision.press
            }
        if (screen == null) return ControlSession.Refusal.STALE_SCREEN
        val event = MouseButtonEvent(press.x, press.y, MouseButtonInfo(press.button, press.modifiers))
        try {
            screen.mouseClicked(event, false)
        } catch (@Suppress("TooGenericExceptionCaught") e: RuntimeException) { // a screen click handler may throw anything; the click is refused as stale
            LOG.warn("Click failed", e)
            return ControlSession.Refusal.STALE_SCREEN
        }
        // The press has landed and may have moved an item, so a failing release still counts the click as applied.
        try {
            // A press that opened or closed a screen has no release on the screen it left, and the new one never saw the press.
            if (mc.screen === screen) screen.mouseReleased(event)
        } catch (@Suppress("TooGenericExceptionCaught") e: RuntimeException) { // a failing release is logged; the press already landed
            LOG.warn("Click release failed", e)
        }
        return null
    }

    private fun readScreen(mc: Minecraft, screenId: Long): ScreenReport? =
        try {
            ScreenReader.read(mc, screenId).also { screenReadFailed = false }
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // a failing screen read is logged once and reads as no screen
            if (!screenReadFailed) LOG.warn("Screen read failed", e)
            screenReadFailed = true
            null
        }

    /** Computes the reads of the frame [id], drawn this render pass, on the render thread that drew it, for the kinds somebody asked for. */
    private fun publishReads(id: Long) {
        val now = System.nanoTime()
        val mc = Minecraft.getInstance()
        publish(heightGrids, id, now) { HeightGridReader.read(mc) }
        publish(crosshairs, id, now) { SightReader.crosshair(mc) }
        publish(entitiesInView, id, now) { SightReader.entities(mc) }
        publish(visibleSurfaces, id, now) { SurfacesReader.read(mc) }
        publish(around, id, now) { AroundReader.read(mc) }
        publish(screenCues, id, now) { ScreenCuesReader.read(mc) }
    }

    private fun <T> publish(lease: ReadLease<T>, id: Long, now: Long, compute: () -> T?) {
        if (!lease.wanted(now)) {
            lease.lapse()
            return
        }
        try {
            val report = compute() ?: return
            lease.add(FrameRead(id, now, report))
            lease.failureLogged = false
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // a failing read is logged once per lease and does not stop the others
            if (!lease.failureLogged) LOG.warn("{} failed", lease.name, e)
            lease.failureLogged = true
        }
    }

    @JvmStatic
    fun close() {
        HiddenFrameLimiter.close()
        HiddenMode.endRenderActivity()
        if (!VULKAN) GlFrameCapture.close()
        running?.let { live ->
            live.server.stop(0)
            live.http.shutdownNow()
        }
        running = null
        convert.shutdownNow()
    }
}
