package dev.lamo.feed

import dev.hegel.Generators.binary
import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket

class FeedListenerTest {
    private val endpoints = object : FeedEndpoints {
        override fun observe(socket: Socket) = socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".toByteArray())

        override fun statsJson() = "{}"
    }
    private val listener = FeedListener(0, TOKEN, endpoints)

    @AfterEach
    fun close() = listener.close()

    private fun status(path: String, headers: Map<String, String>, method: String = "GET") = request(listener.port, path, headers, method).statusCode()

    @Test
    fun withoutTheRightTokenEveryPathIsUnauthorizedBeforeAnyRouteIsLookedAt() {
        for (path in listOf("/observe", "/feed-stats", "/nope")) {
            for (headers in listOf(emptyMap(), bearer("wrong"), bearer(TOKEN.dropLast(1)), bearer("$TOKEN!"), mapOf("Authorization" to TOKEN), mapOf("Authorization" to "Basic $TOKEN"))) {
                assertEquals(401, status(path, headers), "$path $headers")
            }
        }
    }

    @Test
    fun aBrowserOriginIsForbiddenEvenWithTheRightToken() {
        for (path in listOf("/observe", "/feed-stats", "/nope")) {
            assertEquals(403, status(path, bearer(TOKEN) + ("Origin" to "http://localhost:3000")), path)
            assertEquals(403, status(path, bearer("wrong") + ("Origin" to "null")), path)
        }
    }

    @Test
    fun withTheTokenOnlyTheTwoRoutesExistAndOnlyForGet() {
        assertEquals(200, status("/feed-stats", bearer(TOKEN)))
        assertEquals(200, status("/observe", bearer(TOKEN)))
        assertEquals(200, status("/feed-stats?x=1", bearer(TOKEN)))
        assertEquals(404, status("/stats", bearer(TOKEN)))
        assertEquals(404, status("/frame", bearer(TOKEN)))
        assertEquals(404, status("/", bearer(TOKEN)))
        assertEquals(405, status("/observe", bearer(TOKEN), method = "POST"))
        assertEquals(405, status("/feed-stats", bearer(TOKEN), method = "DELETE"))
    }

    @Test
    fun aMalformedOrOversizedRequestGetsA400AndNothingElse() {
        for (raw in listOf("GARBAGE\r\n\r\n", "GET /observe\r\n\r\n", "GET /observe HTTP/1.1\r\nno-colon\r\n\r\n", "GET /observe HTTP/1.1\r\nX: " + "a".repeat(9000) + "\r\n\r\n")) {
            Socket("127.0.0.1", listener.port).use { socket ->
                socket.getOutputStream().write(raw.toByteArray())
                val reply = socket.getInputStream().readAllBytes().toString(Charsets.ISO_8859_1)
                assertTrue(reply.startsWith("HTTP/1.1 400 "), raw.take(40))
            }
        }
    }

    @Test
    fun clientsThatTrickleTheirHeadDoNotHoldTheSlotsFromTheViewer() {
        val trickling = List(4) { Socket("127.0.0.1", listener.port) }
        try {
            val end = System.nanoTime() + 3_000_000_000L
            while (System.nanoTime() < end) {
                trickling.forEach { runCatching { it.getOutputStream().apply { write('G'.code); flush() } } }
                Thread.sleep(50)
            }
            assertEquals(200, status("/feed-stats", bearer(TOKEN)))
        } finally {
            trickling.forEach(Socket::close)
        }
    }

    @Test
    fun theListenerAnswersOnLoopbackOnly() {
        val other = NetworkInterface.getNetworkInterfaces().asSequence().filter { it.isUp && !it.isLoopback }.flatMap { it.inetAddresses.asSequence() }
            .firstOrNull { it is java.net.Inet4Address }
        assumeTrue(other != null, "no non-loopback IPv4 address on this machine")
        val refused = runCatching { Socket().use { it.connect(InetSocketAddress(other, listener.port), 1000) } }
        assertTrue(refused.isFailure, "connected on $other")
    }

    @HegelTest
    fun anyBytesAreReadAsAHeadOrRefusedNeverThrow(tc: TestCase) {
        FeedListener.RequestHead.read(ByteArrayInputStream(tc.draw(binary())))
    }

    @HegelTest
    fun aWellFormedHeadIsReadBackWithLowerCaseNamesAndTheFirstOfRepeatedOnes(tc: TestCase) {
        val method = tc.draw(sampledFrom("GET", "POST", "PUT"))
        val path = tc.draw(fromRegex("/[a-z/-]{0,20}"))
        val query = tc.draw(sampledFrom("", "?a=1", "?"))
        val headers = tc.draw(lists(dev.hegel.Generators.tuples(fromRegex("[A-Za-z][A-Za-z0-9-]{0,15}"), fromRegex("[!-~]([ -~]{0,20}[!-~])?"))).maxSize(8))
        val text = "$method $path$query HTTP/1.1\r\n" + headers.joinToString("") { "${it.value1()}: ${it.value2()}\r\n" } + "\r\n"
        val head = checkNotNull(FeedListener.RequestHead.read(ByteArrayInputStream(text.toByteArray())))
        assertEquals(method, head.method)
        assertEquals(path, head.path)
        assertEquals(headers.reversed().associate { it.value1().lowercase() to it.value2() }.keys, head.headers.keys)
        for ((name, value) in headers.reversed().associate { it.value1().lowercase() to it.value2() }) {
            assertEquals(headers.first { it.value1().lowercase() == name }.value2(), head.headers.getValue(name), value)
        }
    }

    @Test
    fun aHeadCutShortIsNotARequest() {
        assertNull(FeedListener.RequestHead.read(ByteArrayInputStream("GET / HTTP/1.1\r\nA: b\r\n".toByteArray())))
    }
}
