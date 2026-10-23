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
            val malformed = post("/input", """{"hold":["flyy"]}""")
            assertEquals(400, malformed.first)
            assertEquals("unknown input name in hold: flyy", malformed.second["error"].asString)
            val overflow = post("/input", """{"hold_ms":99999999999999999999}""")
            assertEquals(400, overflow.first)
            assertTrue(overflow.second["error"].asString.startsWith("invalid JSON: Expected a long"))
            fun get(path: String): com.google.gson.JsonObject {
                val request = HttpRequest.newBuilder(URI("http://localhost:${server.address.port}$path"))
                    .header("Authorization", "Bearer test-token").GET().build()
                val response = client.send(request, HttpResponse.BodyHandlers.ofString())
                assertEquals(200, response.statusCode())
                assertEquals(machine.boot, response.headers().firstValue("X-Control-Boot").orElseThrow())
                assertTrue(response.headers().firstValue("X-Control-Now-Ms").orElseThrow().toLong() > 0)
                return JsonParser.parseString(response.body()).asJsonObject
            }
            assertTrue(get("/control/status")["session"] == null)
            val missingSession = post("/control/stop", "{}")
            assertEquals(400, missingSession.first)
            assertEquals("session is missing", missingSession.second["error"].asString)
            val missingLease = post("/control/renew", """{"session":"test"}""")
            assertEquals(400, missingLease.first)
            assertEquals("leaseId is missing", missingLease.second["error"].asString)
            val legacy = post("/input", """{"hold":["forward"]}""")
            assertEquals(202, legacy.first)
            assertEquals(1L, legacy.second["seq"].asLong)
            assertEquals(0L, get("/input")["applied_seq"].asLong)
            machine.tick(System.currentTimeMillis(), {}, { assertEquals(listOf(Action.FORWARD), it.hold); true }, { listOf("forward") })
            assertEquals(1L, get("/input")["applied_seq"].asLong)
            val (code, grant) = post("/control/acquire", "{}")
            assertEquals(200, code)
            val session = grant["session"].asString
            val generation = grant["generation"].asLong
            val leaseId = grant["lease"].asJsonObject["id"].asString
            assertEquals(session, get("/control/status")["session"].asString)
            val renewed = post("/control/renew", """{"session":"$session","leaseId":"$leaseId","leaseMs":5000}""")
            assertEquals(200, renewed.first)
            assertNotEquals(leaseId, renewed.second["lease"].asJsonObject["id"].asString)
            assertEquals("bad-request", post("/control/renew", """{"session":"$session","leaseId":"$leaseId"}""").second["reason"].asString)
            assertEquals("foreign-session", post("/control/release", """{"session":"foreign"}""").second["reason"].asString)
            fun hold(sessionId: String, id: String) = """{"session":"$sessionId","generation":$generation,"sequence":1,"commandId":"$id","deadlineMs":${System.currentTimeMillis() + 10000},"input":{"hold":["forward"],"hold_ms":250}}"""
            val admitted = post("/input", hold(session, "first"))
            assertEquals(202, admitted.first)
            assertEquals("admitted", admitted.second["result"].asString)
            assertTrue(admitted.second["seq"].asLong > 0)
            assertFalse(admitted.second.has("reason"))
            val queued = get("/control/status")["commands"].asJsonArray.single().asJsonObject
            assertEquals("queued", queued["state"].asString)
            assertEquals(admitted.second, queued["receipt"])
            assertEquals(200, post("/control/stop", """{"session":"$session"}""").first)
            assertEquals("stale-generation", post("/input", hold(session, "renewal")).second["reason"].asString)
            assertEquals("foreign-session", post("/input", hold("second-sender", "foreign")).second["reason"].asString)
            assertEquals("no-session", post("/input", """{"hold":["forward"]}""").second["reason"].asString)
            var releases = 0
            machine.tick(System.currentTimeMillis(), { releases++ }, { fail("old hold applied after stop") }, { emptyList() })
            assertEquals(1, releases)
            assertEquals(ControlSession.CommandState.REVOKED, (machine.status(0)["commands"] as List<*>).filterIsInstance<ControlSession.Record>().first().state)
            assertEquals(400, post("/input", """{"session":"$session","session":"duplicate"}""").first)
            assertEquals(400, post("/input", """{"session":"$session","input":{"hold":[],"hold":[]}}""").first)
            assertEquals(200, post("/control/release", """{"session":"$session"}""").first)
            machine.tick(System.currentTimeMillis(), {}, { fail("released queue must be empty") }, { emptyList() })
            assertTrue(get("/control/status")["session"] == null)
            assertEquals("no-session", post("/control/stop", """{"session":"$session"}""").second["reason"].asString)
            assertEquals(202, post("/input", """{"tap":["jump"]}""").first)
        } finally {
            server.stop(0)
        }
    }
}
