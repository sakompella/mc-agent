package dev.lamo

import com.sun.net.httpserver.HttpServer
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import javax.imageio.ImageIO
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class SourceFrameTest {
    @Test
    fun sourceFramePreservesPixelsAndIdentityWhileDefaultStaysSmall() {
        val address = InetAddress.getLoopbackAddress()
        val server = HttpServer.create(InetSocketAddress(address, 0), 0)
        val config = BridgeConfig("127.0.0.1", address, server.address.port, "test-token", 50, SourceAllowlist.parse(null))
        val control = ControlSession()
        val previous = Lamo.newest
        val previousPicture = Lamo.newestPicture
        server.createContext("/") { BridgeHttp.handle(it, config, control) }
        server.start()
        try {
            val client = HttpClient.newHttpClient()
            fun get(query: String, format: String = "png"): HttpResponse<ByteArray> =
                client.send(
                    HttpRequest.newBuilder(URI("http://localhost:${server.address.port}/frame?format=$format$query"))
                        .header("Authorization", "Bearer test-token")
                        .GET()
                        .build(),
                    HttpResponse.BodyHandlers.ofByteArray(),
                )
            for ((width, height, camera) in listOf(Triple(854, 480, null), Triple(913, 517, CameraAngles.of(-12.34f, 450f)))) {
                val inBlock = camera?.let { InBlock.of(Feet(-0.3, 64.0, 12.996)) }
                val image = BufferedImage(width, height, BufferedImage.TYPE_INT_RGB)
                image.setRGB(width - 1, height - 1, 0x123456)
                val meta =
                    Lamo.FrameMeta(
                        42,
                        Lamo.Captured(System.currentTimeMillis(), 0),
                        Lamo.FrameSize(width, height),
                        9,
                        ScreenReport(ScreenKind.DEATH, "You Died!", null, null, screenId = 9),
                        camera,
                        inBlock,
                        null,
                    )
                Lamo.newest = meta
                Lamo.newestPicture = Lamo.Frame(meta, 0.0, 0.0, image)
                val source = get("&size=source")
                assertEquals(200, source.statusCode())
                val decoded = ImageIO.read(ByteArrayInputStream(source.body()))
                assertEquals(width, decoded.width)
                assertEquals(height, decoded.height)
                assertEquals(image.getRGB(width - 1, height - 1), decoded.getRGB(width - 1, height - 1))
                assertEquals("42", source.headers().firstValue("X-Frame-Id").orElseThrow())
                assertEquals("9", source.headers().firstValue("X-Screen-Id").orElseThrow())
                assertEquals(camera?.let { "-12.3" }, source.headers().firstValue("X-Camera-Pitch").orElse(null))
                assertEquals(camera?.let { "90.0" }, source.headers().firstValue("X-Camera-Yaw").orElse(null))
                assertEquals(inBlock?.let { "0.7,0.0,0.0" }, source.headers().firstValue("X-In-Block").orElse(null))
                assertEquals(width.toString(), source.headers().firstValue("X-Frame-Width").orElseThrow())
                assertEquals(height.toString(), source.headers().firstValue("X-Source-Height").orElseThrow())
                val screen =
                    client.send(
                        HttpRequest.newBuilder(URI("http://localhost:${server.address.port}/screen"))
                            .header("Authorization", "Bearer test-token")
                            .GET()
                            .build(),
                        HttpResponse.BodyHandlers.ofString(),
                    )
                assertEquals("""{"screen":"death","screen_id":9,"title":"You Died!"}""", screen.body(), "the screen report is the newest frame's")
                val default = ImageIO.read(ByteArrayInputStream(get("").body()))
                assertEquals(640, default.width)
                assertEquals(360, default.height)
                val explicit = ImageIO.read(ByteArrayInputStream(get("&width=320&height=180").body()))
                assertEquals(320, explicit.width)
                assertEquals(180, explicit.height)
                val none = get("&size=source", format = "none")
                assertEquals(204, none.statusCode())
                assertEquals(0, none.body().size)
                assertEquals("42", none.headers().firstValue("X-Frame-Id").orElseThrow())
                assertEquals("9", none.headers().firstValue("X-Screen-Id").orElseThrow())
                assertEquals(width.toString(), none.headers().firstValue("X-Frame-Width").orElseThrow())
                assertEquals(inBlock?.let { "0.7,0.0,0.0" }, none.headers().firstValue("X-In-Block").orElse(null))
                assertEquals("320", get("&width=320&height=180", format = "none").headers().firstValue("X-Frame-Width").orElseThrow())
            }
            for (query in listOf("&size=other", "&size=source&width=640", "&size=source&height=360")) {
                assertEquals(400, get(query).statusCode())
            }
            assertEquals(400, get("&quality=50", format = "none").statusCode())
        } finally {
            Lamo.newest = previous
            Lamo.newestPicture = previousPicture
            server.stop(0)
        }
    }
}
