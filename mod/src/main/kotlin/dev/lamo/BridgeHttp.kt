package dev.lamo

import com.google.gson.Gson
import com.sun.net.httpserver.Headers
import com.sun.net.httpserver.HttpExchange
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection.HTTP_ACCEPTED
import java.net.HttpURLConnection.HTTP_BAD_REQUEST
import java.net.HttpURLConnection.HTTP_CONFLICT
import java.net.HttpURLConnection.HTTP_FORBIDDEN
import java.net.HttpURLConnection.HTTP_INTERNAL_ERROR
import java.net.HttpURLConnection.HTTP_NOT_FOUND
import java.net.HttpURLConnection.HTTP_NO_CONTENT
import java.net.HttpURLConnection.HTTP_OK
import java.net.HttpURLConnection.HTTP_UNAUTHORIZED
import java.net.HttpURLConnection.HTTP_UNAVAILABLE
import java.net.HttpURLConnection.HTTP_UNSUPPORTED_TYPE
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.regex.Pattern
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam

internal object BridgeHttp {
    private const val MAX_BODY_BYTES = 8192

    /** HttpURLConnection has no constant for 429. */
    private const val TOO_MANY_REQUESTS = 429
    private const val NO_FRAME = "No recent frame"

    private val gson = Gson()
    private val frameQuery = Regex(FRAME_PARAM)
    private val entitiesQuery = Regex("$FRAME_PARAM(&items=1)?")
    private val aroundQuery = Regex("$FRAME_PARAM(&position=1)?")
    private val chatQuery = Regex("after=(0|[1-9][0-9]{0,17})")
    private val encoders = Semaphore(2)
    private val frameOptions = setOf("format", "width", "height", "size", "quality", "level", "position")

    // java.lang.String.split semantics: trailing empty parts are dropped, so "width=1&" is valid.
    private val queryParts = Pattern.compile("&")

    /** Enough for several slow requests at once, such as a `/frame` waiting for its picture or a `/chat` waiting for the client thread. */
    private const val THREADS = 8
    private const val QUEUED_REQUESTS = 32
    private const val IDLE_THREAD_SECONDS = 30L

    /**
     * The server's executor. A ThreadPoolExecutor starts threads past its core size only once its queue is full, so the core size is the pool: slow requests
     * must not leave `/control/renew` and `/health` waiting in the queue.
     */
    fun executor(): ThreadPoolExecutor =
        ThreadPoolExecutor(
                THREADS,
                THREADS,
                IDLE_THREAD_SECONDS,
                TimeUnit.SECONDS,
                ArrayBlockingQueue(QUEUED_REQUESTS),
                { Thread(it, "lamo-http").apply { isDaemon = true } },
                ThreadPoolExecutor.AbortPolicy(),
            )
            .apply { allowCoreThreadTimeOut(true) }

    fun handle(x: HttpExchange, config: BridgeConfig, control: ControlSession = Lamo.INPUT) {
        val received = System.nanoTime()
        x.responseHeaders.set("X-Control-Boot", control.boot)
        x.responseHeaders.set("X-Control-Now-Ms", System.currentTimeMillis().toString())
        try {
            route(x, config, received, control)
        } catch (e: IllegalArgumentException) {
            Lamo.LOG.warn("Bridge refused: bad-request")
            json(
                x,
                HTTP_BAD_REQUEST,
                mapOf(
                    "error" to (e.message ?: "Invalid request"),
                    "result" to "rejected",
                    "reason" to "bad-request",
                    "boot" to control.boot,
                    "nowMs" to System.currentTimeMillis(),
                ),
            )
        } catch (@Suppress("TooGenericExceptionCaught") e: Exception) { // HTTP boundary: any failure is a 500, never a crashed server thread
            Lamo.LOG.warn("HTTP request failed", e)
            json(x, HTTP_INTERNAL_ERROR, mapOf("error" to "Bridge error"))
        } finally {
            x.close()
        }
    }

    /** A `Server-Timing` header value: each part's duration in ms, to 0.1 ms, e.g. `encode;dur=8.4, serve;dur=9.0`. */
    internal fun serverTiming(vararg parts: Pair<String, Double>) = parts.joinToString(", ") { (name, ms) -> "$name;dur=${"%.1f".format(Locale.ROOT, ms)}" }

    private fun msSince(nanos: Long) = (System.nanoTime() - nanos) / NANOS_PER_MS

    /** [received] is the request's arrival in System.nanoTime; a timed answer reports the time from it to its headers as `serve`. */
    private fun route(x: HttpExchange, config: BridgeConfig, received: Long, control: ControlSession) {
        val refusal = screening(x, config)
        if (refusal != null) {
            fail(x, refusal.first, refusal.second)
            return
        }
        val method = x.requestMethod
        when (x.requestURI.path) {
            "/health" -> getHealth(x, method)
            "/stats" -> getStats(x, method)
            "/stats/reset" -> postStatsReset(x, method)
            "/input" -> postInput(x, method, control)
            "/control/status" -> getControlStatus(x, method, control)
            "/control/acquire",
            "/control/renew",
            "/control/stop",
            "/control/release" -> postControl(x, method, control)
            "/chat" -> chat(x, method)
            "/subtitles" -> getSubtitles(x, method)
            "/game-events" -> getGameEvents(x, method)
            "/screen" -> getScreen(x, method)
            "/height-grid" -> getHeightGrid(x, method)
            "/crosshair" -> getCrosshair(x, method)
            "/entities" -> getEntities(x, method)
            "/visible-surfaces" -> getVisibleSurfaces(x, method)
            "/around" -> getAround(x, method)
            "/screen-cues" -> getScreenCues(x, method)
            "/frame" -> getFrame(x, method, received)
            else -> fail(x, HTTP_NOT_FOUND, "Not found")
        }
    }

    private fun fail(x: HttpExchange, status: Int, message: String) = json(x, status, mapOf("error" to message))

    /** The status and message that turn [x] away before any route sees it, or null when it may pass. */
    private fun screening(x: HttpExchange, config: BridgeConfig): Pair<Int, String>? {
        val headers = x.requestHeaders
        return when {
            !config.allowlist.allows(x.remoteAddress.address) -> HTTP_FORBIDDEN to "Source address not allowed"
            headers.containsKey("Origin") -> HTTP_FORBIDDEN to "Browser origins are not allowed"
            x.requestMethod == "POST" && !"application/json".equals(headers.getFirst("Content-Type"), ignoreCase = true) ->
                HTTP_UNSUPPORTED_TYPE to "Content-Type must be application/json"
            else -> authentication(x, config)
        }
    }

    private fun authentication(x: HttpExchange, config: BridgeConfig): Pair<Int, String>? {
        val headers = x.requestHeaders
        val token = config.token
        if (token.isNotEmpty()) {
            val auth = headers.getFirst("Authorization")
            val authorized = auth != null && MessageDigest.isEqual(auth.toByteArray(), "Bearer $token".toByteArray())
            return if (authorized) null else HTTP_UNAUTHORIZED to "Unauthorized"
        }
        if (!x.localAddress.address.isLoopbackAddress) return null
        val host = headers.getFirst("Host")?.lowercase()
        val allowed = listOf("localhost", "127.0.0.1", "[::1]").map { "$it:${config.port}" }
        return if (host in allowed) null else HTTP_FORBIDDEN to "Invalid loopback Host"
    }

    private fun getHealth(x: HttpExchange, method: String) {
        expect(method, "GET")
        val answer = HealthAnswer.of(Lamo.health, Lamo.tickAgeMs(System.currentTimeMillis()))
        json(x, answer.status, answer.body)
    }

    private fun getStats(x: HttpExchange, method: String) {
        expect(method, "GET")
        json(x, HTTP_OK, stats())
    }

    private fun postStatsReset(x: HttpExchange, method: String) {
        expect(method, "POST")
        Lamo.STATS.reset()
        Lamo.LOOP.reset()
        Lamo.resetDemandStats()
        LimiterStats.reset()
        Lamo.captureCalls.set(0)
        Lamo.capturePixels.set(0)
        Lamo.captureNanos.set(0)
        Lamo.captureMaxNanos.set(0)
        json(x, HTTP_OK, mapOf("ok" to true))
    }

    private fun postInput(x: HttpExchange, method: String, control: ControlSession) {
        expect(method, "POST")
        val receipt = control.admit(ControlWire.input(readBody(x)), System.currentTimeMillis())
        json(x, if (receipt is ControlSession.Receipt.Admitted) HTTP_ACCEPTED else HTTP_CONFLICT, receipt)
    }

    private fun getControlStatus(x: HttpExchange, method: String, control: ControlSession) {
        expect(method, "GET")
        json(x, HTTP_OK, control.status(System.currentTimeMillis()) + Lamo.pace.orEmpty())
    }

    private fun postControl(x: HttpExchange, method: String, control: ControlSession) {
        expect(method, "POST")
        val body = readBody(x)
        val operation = x.requestURI.path.substringAfterLast('/')
        val allowed =
            when (operation) {
                "acquire" -> setOf("leaseMs")
                "renew" -> setOf("session", "leaseId", "leaseMs")
                else -> setOf("session")
            }
        val f = ControlWire.fields(body, allowed).fields
        val now = System.currentTimeMillis()
        val answer =
            when (operation) {
                "acquire" -> control.acquire(now, f["leaseMs"]?.toLong() ?: 1000)
                "renew" ->
                    control.renew(
                        requireNotNull(f["session"]) { "session is missing" },
                        requireNotNull(f["leaseId"]) { "leaseId is missing" },
                        now,
                        f["leaseMs"]?.toLong() ?: 1000,
                    )
                "stop" -> control.stop(requireNotNull(f["session"]) { "session is missing" }, now)
                else -> control.release(requireNotNull(f["session"]) { "session is missing" }, now)
            }
        json(x, HTTP_OK, answer)
    }

    private fun chat(x: HttpExchange, method: String) {
        when (method) {
            "GET" -> send(x, HTTP_OK, ChatBridge.readJson(afterParam(x)))
            "POST" -> chatSend(x)
            else -> throw IllegalArgumentException("Expected GET or POST")
        }
    }

    private fun getSubtitles(x: HttpExchange, method: String) {
        expect(method, "GET")
        val after = afterParam(x)
        SubtitleCapture.lease.want(System.nanoTime())
        json(x, HTTP_OK, SubtitleCapture.buffer.read(after).wire())
    }

    private fun getGameEvents(x: HttpExchange, method: String) {
        expect(method, "GET")
        json(x, HTTP_OK, GameEventCapture.buffer.read(afterParam(x)).wire())
    }

    private fun getScreen(x: HttpExchange, method: String) {
        expect(method, "GET")
        Lamo.awaitFreshFrame()
        val report = Lamo.liveFrame()?.screen
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No recent screen state") else json(x, HTTP_OK, report.wire())
    }

    private fun getHeightGrid(x: HttpExchange, method: String) {
        expect(method, "GET")
        val query = HeightGridQuery.parse(x.requestURI.rawQuery)
        val grid = frameRead(x, Lamo.heightGrids, query.frame)
        if (grid == null) fail(x, HTTP_UNAVAILABLE, "No height grid for that frame")
        else json(x, HTTP_OK, grid.wire(query.names, query.ahead, query.from, query.near))
    }

    private fun getCrosshair(x: HttpExchange, method: String) {
        expect(method, "GET")
        val report = frameRead(x, Lamo.crosshairs)
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No crosshair for that frame") else send(x, HTTP_OK, report.json())
    }

    private fun getEntities(x: HttpExchange, method: String) {
        expect(method, "GET")
        val query = entitiesQuery.matchEntire(x.requestURI.rawQuery ?: "")
        requireNotNull(query) { "Expected frame=<X-Frame-Id of a frame>, then optionally &items=1" }
        val frame = query.groupValues[1].toLong()
        val report = frameRead(x, Lamo.entitiesInView, frame)
        val items = query.groupValues[2].isNotEmpty()
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No entities for that frame") else json(x, HTTP_OK, report.wire(items = items))
    }

    private fun getVisibleSurfaces(x: HttpExchange, method: String) {
        expect(method, "GET")
        val report = frameRead(x, Lamo.visibleSurfaces)
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No visible surfaces for that frame") else json(x, HTTP_OK, report.wire())
    }

    private fun getAround(x: HttpExchange, method: String) {
        expect(method, "GET")
        val query = aroundQuery.matchEntire(x.requestURI.rawQuery ?: "")
        requireNotNull(query) { "Expected frame=<X-Frame-Id of a frame>, then optionally &position=1" }
        val report = frameRead(x, Lamo.around, query.groupValues[1].toLong())
        val position = query.groupValues[2].isNotEmpty()
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No around read for that frame") else json(x, HTTP_OK, report.wire(position = position))
    }

    private fun getScreenCues(x: HttpExchange, method: String) {
        expect(method, "GET")
        val report = frameRead(x, Lamo.screenCues)
        if (report == null) fail(x, HTTP_UNAVAILABLE, "No screen cues for that frame") else json(x, HTTP_OK, report.wire())
    }

    private fun getFrame(x: HttpExchange, method: String, received: Long) {
        expect(method, "GET")
        frame(x, received)
    }

    /** The `after=<seq>` of a chat, subtitle or game-event read: 0 when there is no query. */
    private fun afterParam(x: HttpExchange): Long {
        val query = x.requestURI.rawQuery.orEmpty()
        return if (query.isEmpty()) 0L else requireNotNull(chatQuery.matchEntire(query)) { "Expected after=<seq>" }.groupValues[1].toLong()
    }

    private fun readBody(x: HttpExchange): String {
        val body = x.requestBody.readNBytes(MAX_BODY_BYTES + 1)
        require(body.size <= MAX_BODY_BYTES) { "Body exceeds $MAX_BODY_BYTES bytes" }
        return String(body)
    }

    private fun chatSend(x: HttpExchange) {
        val request = ChatRequest.parse(readBody(x))
        try {
            val duplicate = ChatBridge.sends.send(request)
            json(x, HTTP_OK, mapOf("ok" to true, "id" to request.id, "duplicate" to duplicate))
        } catch (e: ChatUnavailable) {
            json(x, e.status, mapOf("error" to e.message))
        }
    }

    private fun stats(): Map<String, Any> {
        val calls = Lamo.captureCalls.get()
        return Lamo.STATS.snapshot() +
            Lamo.LOOP.snapshot().mapKeys { "loop_${it.key}" } +
            Lamo.demandStats() +
            LimiterStats.snapshot() +
            mapOf(
                "capture_submit_ms" to Lamo.captureSubmitMs,
                "capture_calls" to calls,
                "capture_pixels" to Lamo.capturePixels.get(),
                "capture_submit_mean_ms" to if (calls == 0L) 0.0 else Lamo.captureNanos.get() / NANOS_PER_MS / calls,
                "capture_submit_max_ms" to Lamo.captureMaxNanos.get() / NANOS_PER_MS,
            )
    }

    /** The frame the request's whole query names; 400 when the query is anything else. */
    private fun frameNamed(x: HttpExchange): Long =
        requireNotNull(frameQuery.matchEntire(x.requestURI.rawQuery ?: "")) { "Expected frame=<X-Frame-Id of a frame>" }.groupValues[1].toLong()

    /** The read of the frame the request names, or null while there is none; the request also keeps reads of that kind coming. */
    private fun <T> frameRead(x: HttpExchange, lease: ReadLease<T>, frame: Long = frameNamed(x)): T? {
        val read = lease.request(frame, System.nanoTime()) ?: return null
        x.responseHeaders.set("X-Frame-Id", read.frameId.toString())
        return read.report
    }

    private fun expect(actual: String, expected: String) = require(actual == expected) { "Expected $expected" }

    private fun json(x: HttpExchange, code: Int, value: Any) = send(x, code, gson.toJson(value))

    private fun send(x: HttpExchange, code: Int, text: String) {
        val body = text.toByteArray()
        x.responseHeaders.set("Content-Type", "application/json")
        x.responseHeaders.set("Cache-Control", "no-store")
        x.sendResponseHeaders(code, body.size.toLong())
        x.responseBody.write(body)
    }

    private fun query(text: String?): Map<String, String> {
        val out = HashMap<String, String>()
        if (text != null) {
            for (part in queryParts.split(text)) {
                val pair = part.split("=", limit = 2)
                val name = URLDecoder.decode(pair[0], Charsets.UTF_8)
                require(pair.size == 2 && out.put(name, URLDecoder.decode(pair[1], Charsets.UTF_8)) == null) { "Invalid query" }
            }
        }
        require(frameOptions.containsAll(out.keys)) { "Unknown frame option" }
        return out
    }

    private fun integer(q: Map<String, String>, name: String, fallback: Int, range: IntRange): Int {
        val n = q[name]?.let(Integer::parseInt) ?: fallback
        require(n in range) { "$name out of range" }
        return n
    }

    /** What a `/frame` request asked for: [width] and [height] are the requested size, which `size=source` overrides with the frame's own. */
    private class FrameRequest(
        val format: String,
        val source: Boolean,
        val width: Int,
        val height: Int,
        val quality: Int,
        val level: Int,
        val position: Boolean,
    )

    private fun frameRequest(rawQuery: String?): FrameRequest {
        val q = query(rawQuery)
        val format = q["format"] ?: "jpeg"
        require(format == "jpeg" || format == "png" || format == "none") { "format must be jpeg, png or none" }
        require(format != "none" || ("quality" !in q && "level" !in q)) { "format=none takes no quality or level" }
        val source = q["size"] == "source"
        require(q["size"] == null || source) { "size must be source" }
        require(!source || ("width" !in q && "height" !in q)) { "size=source cannot be combined with width or height" }
        val width = integer(q, "width", 640, 1..1920)
        val height = integer(q, "height", 360, 1..1080)
        val quality = integer(q, "quality", 85, 1..100)
        val level = integer(q, "level", PngEncoder.LEVEL, 0..9)
        require(q["position"] == null || q["position"] == "1") { "position must be 1" }
        return FrameRequest(format, source, width, height, quality, level, q["position"] == "1")
    }

    private fun frame(x: HttpExchange, received: Long) {
        val request = frameRequest(x.requestURI.rawQuery)
        if (request.format == "none") return frameWithoutPixels(x, request, received)
        val start = System.nanoTime()
        Lamo.awaitPicture()
        val waitMs = msSince(start)
        if (!encoders.tryAcquire()) return fail(x, TOO_MANY_REQUESTS, "Encoder busy")
        try {
            // Sample the latest snapshot only after admission. There is no frame queue.
            val f = Lamo.livePicture()
            if (f == null) fail(x, HTTP_UNAVAILABLE, NO_FRAME) else serveFrame(x, f, request, waitMs, received)
        } finally {
            encoders.release()
        }
    }

    /** `format=none`: the newest frame's headers and no body. No pixels are read back or encoded for it, and it takes no encoder slot. */
    private fun frameWithoutPixels(x: HttpExchange, request: FrameRequest, received: Long) {
        val waitMs = Lamo.awaitFreshFrame()
        val meta = Lamo.liveFrame() ?: return fail(x, HTTP_UNAVAILABLE, NO_FRAME)
        val headers = x.responseHeaders
        headers.set("Cache-Control", "no-store")
        setSizeHeaders(headers, meta, request)
        setMetaHeaders(headers, meta, request.position)
        headers.set("Server-Timing", serverTiming("wait" to waitMs, "serve" to msSince(received)))
        x.sendResponseHeaders(HTTP_NO_CONTENT, -1)
    }

    /** The size the request asked for, the frame's own with `size=source`, and the frame's own size. */
    private fun setSizeHeaders(headers: Headers, meta: Lamo.FrameMeta, request: FrameRequest) {
        val size = meta.size
        headers.set("X-Frame-Width", (if (request.source) size.width else request.width).toString())
        headers.set("X-Frame-Height", (if (request.source) size.height else request.height).toString())
        headers.set("X-Source-Width", size.width.toString())
        headers.set("X-Source-Height", size.height.toString())
    }

    private fun serveFrame(x: HttpExchange, f: Lamo.Frame, request: FrameRequest, waitMs: Double, received: Long) {
        val width = if (request.source) f.meta.size.width else request.width
        val height = if (request.source) f.meta.size.height else request.height
        val start = System.nanoTime()
        val scaled = BufferedImage(width, height, BufferedImage.TYPE_INT_RGB)
        val graphics = scaled.createGraphics()
        try {
            graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
            graphics.drawImage(f.image, 0, 0, width, height, null)
        } finally {
            graphics.dispose()
        }
        val scaleMs = msSince(start)
        val encodeStart = System.nanoTime()
        val body = if (request.format == "png") PngEncoder.encode(scaled, request.level) else jpeg(scaled, request.quality)
        val encodeMs = msSince(encodeStart)
        val headers = x.responseHeaders
        headers.set("Content-Type", "image/${request.format}")
        headers.set("Cache-Control", "no-store")
        setSizeHeaders(headers, f.meta, request)
        setMetaHeaders(headers, f.meta, request.position)
        headers.set("X-Readback-Timing", if (Lamo.VULKAN) "submit-to-callback" else "render-thread-cpu")
        headers.set("X-Readback-Ms", f.readbackMs.toString())
        headers.set("X-Encode-Ms", (scaleMs + encodeMs).toString())
        headers.set(
            "Server-Timing",
            serverTiming(
                "wait" to waitMs,
                "readback" to f.readbackMs,
                "convert" to f.convertMs,
                "scale" to scaleMs,
                "encode" to encodeMs,
                "serve" to msSince(received),
            ),
        )
        x.sendResponseHeaders(HTTP_OK, body.size.toLong())
        x.responseBody.write(body)
    }

    /** The headers that say which frame this is and what it was drawn with; `X-Position` only when the request asked for the position. */
    private fun setMetaHeaders(headers: Headers, meta: Lamo.FrameMeta, withPosition: Boolean) {
        headers.set("X-Frame-Id", meta.id.toString())
        headers.set("X-Screen-Id", meta.screenId.toString())
        meta.camera?.let { angles ->
            headers.set("X-Camera-Pitch", angles.pitch.toString())
            headers.set("X-Camera-Yaw", angles.yaw.toString())
        }
        meta.inBlock?.let { headers.set("X-In-Block", it.header) }
        if (withPosition) meta.position?.let { headers.set("X-Position", it.header) }
        headers.set("X-Captured-At-Ms", meta.captured.atMs.toString())
        headers.set("X-Age-Ms", maxOf(0L, System.currentTimeMillis() - meta.captured.atMs).toString())
    }

    private fun jpeg(image: BufferedImage, quality: Int): ByteArray {
        val bytes = ByteArrayOutputStream()
        val writer = ImageIO.getImageWritersByFormatName("jpeg").next()
        try {
            ImageIO.createImageOutputStream(bytes).use { stream ->
                writer.output = stream
                val params = writer.defaultWriteParam
                params.compressionMode = ImageWriteParam.MODE_EXPLICIT
                params.compressionQuality = quality / 100f
                writer.write(null, IIOImage(image, null, null), params)
            }
        } finally {
            writer.dispose()
        }
        return bytes.toByteArray()
    }
}
