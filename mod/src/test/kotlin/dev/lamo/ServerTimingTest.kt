package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ServerTimingTest {
    @Test
    fun `each part is its name and its duration in ms to a tenth, in the order given`() {
        assertEquals("readback;dur=3.1, encode;dur=12.0, serve;dur=0.0", BridgeHttp.serverTiming("readback" to 3.14159, "encode" to 11.96, "serve" to 0.01))
    }
}
