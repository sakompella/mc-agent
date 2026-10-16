package dev.lamo.feed

import com.google.gson.Gson
import java.io.BufferedInputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.Semaphore

internal interface FeedEndpoints {
    /** Takes over [socket] for `GET /observe` and returns when the viewer is gone. */
    fun observe(socket: Socket)

    fun statsJson(): String
}

/**
 * The feed's own HTTP listener on 127.0.0.1. It is a plain socket server and not `com.sun.net.httpserver`: Lamo sets `sun.net.httpserver.maxRspTime`
 * for the whole JVM, and that server then ends any response after 10 s, which would cut the long-lived `/observe` stream.
 * Same checks as the bridge: no `Origin` header (403), and the bearer token (401), before any route is looked at.
 */
internal class FeedListener(port: Int, token: String, private val endpoints: FeedEndpoints) : AutoCloseable {
    private val expectedAuth = "Bearer $token".toByteArray()
    private val server = ServerSocket(port, BACKLOG, InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
    private val slots = Semaphore(MAX_CONNECTIONS)

    val port: Int get() = server.localPort

    init {
        Thread(::acceptLoop, "lamo-feed-accept").apply { isDaemon = true }.start()
    }

    override fun close() = server.close()

    private fun acceptLoop() {
        while (true) {
            val socket = try {
                server.accept()
            } catch (e: IOException) {
                return
            }
            if (!slots.tryAcquire()) {
                socket.close()
                continue
            }
            Thread({ connection(socket) }, "lamo-feed-connection").apply { isDaemon = true }.start()
        }
    }

    private fun connection(socket: Socket) {
        try {
            serve(socket)
        } catch (e: IOException) {
            // The peer went away.
        } catch (e: RuntimeException) {
            LOG.warn("Viewer feed connection failed", e)
        } finally {
            slots.release()
            socket.close()
        }
    }

    private fun serve(socket: Socket) {
        socket.soTimeout = HEAD_TIMEOUT_MS
        val head = RequestHead.read(socket.getInputStream()) ?: return reply(socket, 400, "Bad request")
        if ("origin" in head.headers) return reply(socket, 403, "Browser origins are not allowed")
        val auth = head.headers["authorization"]
        if (auth == null || !MessageDigest.isEqual(auth.toByteArray(), expectedAuth)) return reply(socket, 401, "Unauthorized")
        when (head.path) {
            "/observe" -> if (head.method == "GET") observe(socket) else reply(socket, 405, "Expected GET")
            "/feed-stats" -> if (head.method == "GET") reply(socket, 200, endpoints.statsJson(), raw = true) else reply(socket, 405, "Expected GET")
            else -> reply(socket, 404, "Not found")
        }
    }

    private fun observe(socket: Socket) {
        socket.soTimeout = 0
        endpoints.observe(socket)
    }

    private fun reply(socket: Socket, code: Int, message: String, raw: Boolean = false) {
        val body = (if (raw) message else Gson().toJson(mapOf("error" to message))).toByteArray()
        val head = "HTTP/1.1 $code ${REASONS.getValue(code)}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n" +
            "Content-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        socket.getOutputStream().apply {
            write(head.toByteArray())
            write(body)
            flush()
        }
    }

    /** The request line and headers of one request. Header names are lower case. */
    internal class RequestHead(val method: String, val path: String, val headers: Map<String, String>) {
        companion object {
            private const val MAX_HEAD_BYTES = 8192

            /** Reads up to the blank line that ends the head; null when it is longer than [MAX_HEAD_BYTES], takes longer than [HEAD_TIMEOUT_MS] in all, is cut short or malformed. */
            fun read(input: InputStream): RequestHead? {
                val deadline = System.nanoTime() + HEAD_TIMEOUT_MS * 1_000_000L
                val buffered = BufferedInputStream(input)
                val text = StringBuilder()
                while (!text.endsWith("\r\n\r\n")) {
                    val b = buffered.read()
                    if (b < 0 || text.length >= MAX_HEAD_BYTES || System.nanoTime() > deadline) return null
                    text.append(b.toChar())
                }
                val lines = text.toString().trimEnd().split("\r\n")
                val request = lines[0].split(" ")
                if (request.size != 3) return null
                val headers = LinkedHashMap<String, String>()
                for (line in lines.drop(1)) {
                    val colon = line.indexOf(':')
                    if (colon <= 0) return null
                    headers.putIfAbsent(line.substring(0, colon).trim().lowercase(), line.substring(colon + 1).trim())
                }
                return RequestHead(request[0], request[1].substringBefore('?'), headers)
            }
        }
    }

    private companion object {
        const val BACKLOG = 4
        const val MAX_CONNECTIONS = 4
        const val HEAD_TIMEOUT_MS = 2000
        val REASONS = mapOf(200 to "OK", 400 to "Bad Request", 401 to "Unauthorized", 403 to "Forbidden", 404 to "Not Found", 405 to "Method Not Allowed")
    }
}
