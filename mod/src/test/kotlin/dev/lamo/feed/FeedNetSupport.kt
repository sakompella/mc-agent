package dev.lamo.feed

import java.io.InputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

internal const val TOKEN = "test-feed-token"

internal val http: HttpClient = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()

internal fun request(port: Int, path: String, headers: Map<String, String> = emptyMap(), method: String = "GET"): HttpResponse<String> {
    val builder = HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).method(method, HttpRequest.BodyPublishers.noBody())
    headers.forEach { (name, value) -> builder.header(name, value) }
    return http.send(builder.build(), HttpResponse.BodyHandlers.ofString())
}

internal fun bearer(token: String) = mapOf("Authorization" to "Bearer $token")

/** Opens `/observe` and decodes frames on a thread of its own, so a test can tick the feed on its thread and read what arrives. */
internal class FeedStream(port: Int, token: String = TOKEN) : AutoCloseable {
    private val response: HttpResponse<InputStream> = http.send(
        HttpRequest.newBuilder(URI("http://127.0.0.1:$port/observe")).header("Authorization", "Bearer $token").build(),
        HttpResponse.BodyHandlers.ofInputStream(),
    )
    private val frames = LinkedBlockingQueue<Any>()

    val status: Int get() = response.statusCode()

    init {
        Thread {
            try {
                while (true) frames.add(FeedDecoder.read(response.body()) ?: break)
            } catch (e: Exception) {
                // The stream was closed under us.
            }
            frames.add(Ended)
        }.apply { isDaemon = true }.start()
    }

    object Ended

    /** True once the server has closed the stream. */
    var ended = false
        private set

    /** Reads frames into [viewer] until [done] holds, calling [tick] between polls. Fails after [timeoutMs]. */
    fun pump(viewer: ViewerModel, timeoutMs: Long = 10_000, tick: () -> Unit = {}, done: () -> Boolean) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!done()) {
            check(System.nanoTime() < deadline) { "timed out" }
            tick()
            when (val frame = frames.poll(5, TimeUnit.MILLISECONDS)) {
                null -> {}
                Ended -> ended = true
                else -> viewer.apply(frame as FeedMessage)
            }
            if (ended && !done()) error("the stream ended")
        }
    }

    /** Waits for the server to close the stream, ignoring frames that arrive first. */
    fun awaitEnd(timeoutMs: Long = 10_000) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!ended) {
            check(System.nanoTime() < deadline) { "the stream stayed open" }
            if (frames.poll(5, TimeUnit.MILLISECONDS) === Ended) ended = true
        }
    }

    override fun close() = response.body().close()
}
