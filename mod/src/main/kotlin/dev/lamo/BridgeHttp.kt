package dev.lamo

import com.google.gson.Gson
import com.sun.net.httpserver.HttpExchange
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Semaphore
import java.util.regex.Pattern
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam

internal object BridgeHttp {
    private const val MAX_BODY_BYTES = 8192

    private val gson = Gson()
    private val frameQuery = Regex(FRAME_PARAM)
    private val entitiesQuery = Regex("$FRAME_PARAM(&items=1)?")
    private val aroundQuery = Regex("$FRAME_PARAM(&position=1)?")
    private val chatQuery = Regex("after=(0|[1-9][0-9]{0,17})")
    private val encoders = Semaphore(2)
    private val frameOptions = setOf("format", "width", "height", "size", "quality", "level", "position")

    // java.lang.String.split semantics: trailing empty parts are dropped, so "width=1&" is valid.
    private val queryParts = Pattern.compile("&")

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
                400,
                mapOf(
                    "error" to (e.message ?: "Invalid request"),
                    "result" to "rejected",
                    "reason" to "bad-request",
                    "boot" to control.boot,
                    "nowMs" to System.currentTimeMillis(),
                ),
            )
        } catch (e: Exception) {
            Lamo.LOG.warn("HTTP request failed", e)
            json(x, 500, mapOf("error" to "Bridge error"))
        } finally {
            x.close()
        }
    }

    /** A `Server-Timing` header value: each part's duration in ms, to 0.1 ms, e.g. `encode;dur=8.4, serve;dur=9.0`. */
    internal fun serverTiming(vararg parts: Pair<String, Double>) = parts.joinToString(", ") { (name, ms) -> "$name;dur=${"%.1f".format(Locale.ROOT, ms)}" }

    private fun msSince(nanos: Long) = (System.nanoTime() - nanos) / 1e6

    /** [received] is the request's arrival in System.nanoTime; a timed answer reports the time from it to its headers as `serve`. */
    private fun route(x: HttpExchange, config: BridgeConfig, received: Long, control: ControlSession) {
        val headers = x.requestHeaders
        if (!config.allowlist.allows(x.remoteAddress.address)) return json(x, 403, mapOf("error" to "Source address not allowed"))
        if (headers.containsKey("Origin")) return json(x, 403, mapOf("error" to "Browser origins are not allowed"))
        if (x.requestMethod == "POST" && !"application/json".equals(headers.getFirst("Content-Type"), ignoreCase = true)) {
            return json(x, 415, mapOf("error" to "Content-Type must be application/json"))
        }
        val token = config.token
        if (token.isNotEmpty()) {
            val auth = headers.getFirst("Authorization")
            if (auth == null || !MessageDigest.isEqual(auth.toByteArray(), "Bearer $token".toByteArray())) {
                return json(x, 401, mapOf("error" to "Unauthorized"))
            }
        } else if (x.localAddress.address.isLoopbackAddress) {
            val host = headers.getFirst("Host")?.lowercase()
            val allowed = listOf("localhost", "127.0.0.1", "[::1]").map { "$it:${config.port}" }
            if (host !in allowed) return json(x, 403, mapOf("error" to "Invalid loopback Host"))
        }
        val method = x.requestMethod
        when (x.requestURI.path) {
            "/health" -> {
                expect(method, "GET")
                json(x, 200, Lamo.health)
            }
            "/stats" -> {
                expect(method, "GET")
                json(x, 200, stats())
            }
            "/stats/reset" -> {
                expect(method, "POST")
                Lamo.STATS.reset()
                Lamo.LOOP.reset()
                Lamo.resetDemandStats()
                LimiterStats.reset()
                Lamo.captureCalls.set(0)
                Lamo.captureNanos.set(0)
                Lamo.captureMaxNanos.set(0)
                json(x, 200, mapOf("ok" to true))
            }
            "/input" -> {
                expect(method, "POST")
                val body = x.requestBody.readNBytes(MAX_BODY_BYTES + 1)
                require(body.size <= MAX_BODY_BYTES) { "Body exceeds $MAX_BODY_BYTES bytes" }
                val receipt = control.admit(ControlWire.input(String(body)), System.currentTimeMillis())
                json(x, if (receipt is ControlSession.Receipt.Admitted) 202 else 409, receipt)
            }
            "/control/status" -> {
                expect(method, "GET")
                json(x, 200, control.status(System.currentTimeMillis()) + (Lamo.pace ?: emptyMap()))
            }
            "/control/acquire",
            "/control/renew",
            "/control/stop",
            "/control/release" -> {
                expect(method, "POST")
                val body = x.requestBody.readNBytes(MAX_BODY_BYTES + 1)
                require(body.size <= MAX_BODY_BYTES) { "Body exceeds $MAX_BODY_BYTES bytes" }
                val operation = x.requestURI.path.substringAfterLast('/')
                val allowed =
                    when (operation) {
                        "acquire" -> setOf("leaseMs")
                        "renew" -> setOf("session", "leaseId", "leaseMs")
                        else -> setOf("session")
                    }
                val f = ControlWire.fields(String(body), allowed).fields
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
                json(x, 200, answer)
            }
            "/chat" ->
                when (method) {
                    "GET" -> {
                        val query = x.requestURI.rawQuery.orEmpty()
                        val after = if (query.isEmpty()) 0L else requireNotNull(chatQuery.matchEntire(query)) { "Expected after=<seq>" }.groupValues[1].toLong()
                        send(x, 200, ChatBridge.readJson(after))
                    }
                    "POST" -> chatSend(x)
                    else -> throw IllegalArgumentException("Expected GET or POST")
                }
            "/subtitles" -> {
                expect(method, "GET")
                val query = x.requestURI.rawQuery.orEmpty()
                val after = if (query.isEmpty()) 0L else requireNotNull(chatQuery.matchEntire(query)) { "Expected after=<seq>" }.groupValues[1].toLong()
                SubtitleCapture.lease.want(System.nanoTime())
                json(x, 200, SubtitleCapture.buffer.read(after).wire())
            }
            "/game-events" -> {
                expect(method, "GET")
                val query = x.requestURI.rawQuery.orEmpty()
                val after = if (query.isEmpty()) 0L else requireNotNull(chatQuery.matchEntire(query)) { "Expected after=<seq>" }.groupValues[1].toLong()
                json(x, 200, GameEventCapture.buffer.read(after).wire())
            }
            "/screen" -> {
                expect(method, "GET")
                Lamo.awaitFreshFrame()
                val report = Lamo.newest?.screen ?: return json(x, 503, mapOf("error" to "No screen state yet"))
                json(x, 200, report.wire())
            }
            "/height-grid" -> {
                expect(method, "GET")
                val query = HeightGridQuery.parse(x.requestURI.rawQuery)
                val grid = frameRead(x, Lamo.heightGrids, query.frame) ?: return json(x, 503, mapOf("error" to "No height grid for that frame"))
                json(x, 200, grid.wire(query.names, query.ahead, query.from))
            }
            "/crosshair" -> {
                expect(method, "GET")
                val report = frameRead(x, Lamo.crosshairs) ?: return json(x, 503, mapOf("error" to "No crosshair for that frame"))
                send(x, 200, report.json())
            }
            "/entities" -> {
                expect(method, "GET")
                val query = entitiesQuery.matchEntire(x.requestURI.rawQuery ?: "")
                requireNotNull(query) { "Expected frame=<X-Frame-Id of a frame>, then optionally &items=1" }
                val frame = query.groupValues[1].toLong()
                val report = frameRead(x, Lamo.entitiesInView, frame) ?: return json(x, 503, mapOf("error" to "No entities for that frame"))
                json(x, 200, report.wire(items = query.groupValues[2].isNotEmpty()))
            }
            "/visible-surfaces" -> {
                expect(method, "GET")
                val report = frameRead(x, Lamo.visibleSurfaces) ?: return json(x, 503, mapOf("error" to "No visible surfaces for that frame"))
                json(x, 200, report.wire())
            }
            "/around" -> {
                expect(method, "GET")
                val query = aroundQuery.matchEntire(x.requestURI.rawQuery ?: "")
                requireNotNull(query) { "Expected frame=<X-Frame-Id of a frame>, then optionally &position=1" }
                val report = frameRead(x, Lamo.around, query.groupValues[1].toLong()) ?: return json(x, 503, mapOf("error" to "No around read for that frame"))
                json(x, 200, report.wire(position = query.groupValues[2].isNotEmpty()))
            }
            "/screen-cues" -> {
                expect(method, "GET")
                val report = frameRead(x, Lamo.screenCues) ?: return json(x, 503, mapOf("error" to "No screen cues for that frame"))
                json(x, 200, report.wire())
            }
            "/frame" -> {
                expect(method, "GET")
                frame(x, received)
            }
            else -> json(x, 404, mapOf("error" to "Not found"))
        }
    }

    private fun chatSend(x: HttpExchange) {
        val body = x.requestBody.readNBytes(MAX_BODY_BYTES + 1)
        require(body.size <= MAX_BODY_BYTES) { "Body exceeds $MAX_BODY_BYTES bytes" }
        val request = ChatRequest.parse(String(body))
        try {
            val duplicate = ChatBridge.sends.send(request)
            json(x, 200, mapOf("ok" to true, "id" to request.id, "duplicate" to duplicate))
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
                "capture_submit_mean_ms" to if (calls == 0L) 0.0 else Lamo.captureNanos.get() / 1e6 / calls,
                "capture_submit_max_ms" to Lamo.captureMaxNanos.get() / 1e6,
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

    private fun frame(x: HttpExchange, received: Long) {
        val q = query(x.requestURI.rawQuery)
        val format = q["format"] ?: "jpeg"
        require(format == "jpeg" || format == "png") { "format must be jpeg or png" }
        val source = q["size"] == "source"
        require(q["size"] == null || source) { "size must be source" }
        require(!source || ("width" !in q && "height" !in q)) { "size=source cannot be combined with width or height" }
        val requestedWidth = integer(q, "width", 640, 1..1920)
        val requestedHeight = integer(q, "height", 360, 1..1080)
        val quality = integer(q, "quality", 85, 1..100)
        val level = integer(q, "level", PngEncoder.LEVEL, 0..9)
        require(q["position"] == null || q["position"] == "1") { "position must be 1" }
        val waitMs = Lamo.awaitFreshFrame()
        if (!encoders.tryAcquire()) return json(x, 429, mapOf("error" to "Encoder busy"))
        try {
            // Sample the latest snapshot only after admission. There is no frame queue.
            val f = Lamo.newest ?: return json(x, 503, mapOf("error" to "No frame yet"))
            val width = if (source) f.image.width else requestedWidth
            val height = if (source) f.image.height else requestedHeight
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
            val body = if (format == "png") PngEncoder.encode(scaled, level) else jpeg(scaled, quality)
            val encodeMs = msSince(encodeStart)
            val headers = x.responseHeaders
            headers.set("Content-Type", "image/$format")
            headers.set("Cache-Control", "no-store")
            headers.set("X-Frame-Width", width.toString())
            headers.set("X-Frame-Height", height.toString())
            headers.set("X-Source-Width", f.image.width.toString())
            headers.set("X-Source-Height", f.image.height.toString())
            headers.set("X-Frame-Id", f.id.toString())
            headers.set("X-Screen-Id", f.screenId.toString())
            f.camera?.let {
                headers.set("X-Camera-Pitch", it.pitch.toString())
                headers.set("X-Camera-Yaw", it.yaw.toString())
            }
            f.inBlock?.let { headers.set("X-In-Block", it.header) }
            if (q["position"] == "1") f.position?.let { headers.set("X-Position", it.header) }
            headers.set("X-Captured-At-Ms", f.capturedAt.toString())
            headers.set("X-Age-Ms", maxOf(0L, System.currentTimeMillis() - f.capturedAt).toString())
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
            x.sendResponseHeaders(200, body.size.toLong())
            x.responseBody.write(body)
        } finally {
            encoders.release()
        }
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
