package dev.lamo

import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class BridgeExecutorTest {
    @Test
    fun slowRequestsLeaveThreadsForRenewAndHealth() {
        val address = InetAddress.getLoopbackAddress()
        val server = HttpServer.create(InetSocketAddress(address, 0), 0)
        val config = BridgeConfig("127.0.0.1", address, server.address.port, "test-token", 50, SourceAllowlist.parse(null))
        val control = ControlSession()
        val executor = BridgeHttp.executor()
        val slowStarted = CountDownLatch(SLOW)
        val slowMayEnd = CountDownLatch(1)
        server.executor = executor
        server.createContext("/") { BridgeHttp.handle(it, config, control) }
        // Holds its thread as a /frame waiting for its picture or a /chat waiting for the client thread does.
        server.createContext("/slow") { exchange ->
            slowStarted.countDown()
            slowMayEnd.await()
            exchange.sendResponseHeaders(204, -1)
            exchange.close()
        }
        server.start()
        try {
            val client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()
            fun request(path: String) = HttpRequest.newBuilder(URI("http://localhost:${server.address.port}$path")).header("Authorization", "Bearer test-token")
            repeat(SLOW) { client.sendAsync(request("/slow").GET().build(), HttpResponse.BodyHandlers.discarding()) }
            assertTrue(slowStarted.await(5, TimeUnit.SECONDS), "every slow request has a thread")
            val grant = control.acquire(System.currentTimeMillis(), 5000)
            val renew =
                client.sendAsync(
                    request("/control/renew")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("""{"session":"${grant.session}","leaseId":"${grant.lease.id}"}"""))
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
            val health = client.sendAsync(request("/health").GET().build(), HttpResponse.BodyHandlers.ofString())
            val renewed = renew.get(5, TimeUnit.SECONDS)
            assertEquals(200, renewed.statusCode())
            assertTrue(JsonParser.parseString(renewed.body()).asJsonObject.has("lease"), renewed.body())
            assertEquals(200, health.get(5, TimeUnit.SECONDS).statusCode())
        } finally {
            slowMayEnd.countDown()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    private companion object {
        /** Fewer than the pool's threads, and twice the threads a pool with 2 core threads runs until its queue is full. */
        const val SLOW = 4
    }
}
