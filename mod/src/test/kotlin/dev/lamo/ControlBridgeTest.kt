package dev.lamo

import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ControlBridgeTest {
    @Test
    fun stopRejectsLateHoldAndForeignSenderThroughHttp() {
        val machine = ControlSession()
        val address = InetAddress.getLoopbackAddress()
        val server = HttpServer.create(InetSocketAddress(address, 0), 0)
        val config = BridgeConfig("127.0.0.1", address, server.address.port, "test-token", 50, SourceAllowlist.parse(null))
        server.createContext("/") { BridgeHttp.handle(it, config, machine) }
        server.start()
        try {
            val client = HttpClient.newHttpClient()
            fun post(path: String, body: String): Pair<Int, com.google.gson.JsonObject> {
                val request = HttpRequest.newBuilder(URI("http://localhost:${server.address.port}$path"))
                    .header("Content-Type", "application/json").header("Authorization", "Bearer test-token")
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build()
                val response = client.send(request, HttpResponse.BodyHandlers.ofString())
                return response.statusCode() to JsonParser.parseString(response.body()).asJsonObject
            }
            val (code, grant) = post("/control/acquire", "{}")
            assertEquals(200, code)
            val session = grant["session"].asString
            val generation = grant["generation"].asLong
            fun hold(sessionId: String, id: String) = """{"session":"$sessionId","generation":$generation,"sequence":1,"commandId":"$id","deadlineMs":${System.currentTimeMillis() + 10000},"input":{"hold":["forward"],"hold_ms":250}}"""
            assertEquals(202, post("/input", hold(session, "first")).first)
            post("/control/stop", """{"session":"$session"}""")
            assertEquals("stale-generation", post("/input", hold(session, "renewal")).second["reason"].asString)
            assertEquals("foreign-session", post("/input", hold("second-sender", "foreign")).second["reason"].asString)
            assertEquals("no-session", post("/input", """{"hold":["forward"]}""").second["reason"].asString)
            var releases = 0
            machine.tick(System.currentTimeMillis(), { releases++ }, { fail("old hold applied after stop") }, { emptyList() })
            assertEquals(1, releases)
            assertEquals("revoked", (machine.status(0)["commands"] as List<*>).filterIsInstance<ControlSession.Record>().first().state)
            assertEquals(400, post("/input", """{"session":"$session","session":"duplicate"}""").first)
            assertEquals(400, post("/input", """{"session":"$session","input":{"hold":[],"hold":[]}}""").first)
        } finally {
            server.stop(0)
        }
    }
}
