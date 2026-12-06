package dev.lamo

import java.net.HttpURLConnection.HTTP_OK
import java.net.HttpURLConnection.HTTP_UNAVAILABLE

/** What `GET /health` answers: the render loop's last snapshot, which stays as it was when the client thread stalls, and the age of the latest client tick. */
internal object HealthAnswer {
    /** A client tick is 50 ms; a tick older than this means the client thread is stuck, and the answer is 503 with `ok: false`. */
    const val STALE_TICK_MS = 2_000L

    class Answer(val status: Int, val body: Map<String, Any>)

    /**
     * [tickAgeMs] is null before the first client tick, which says nothing about the thread. The game's pause stops the world, not Minecraft's tick this reads.
     */
    fun of(health: Map<String, Any>, tickAgeMs: Long?): Answer {
        val body = health + listOfNotNull(tickAgeMs?.let { "tick_age_ms" to it })
        return if (tickAgeMs != null && tickAgeMs > STALE_TICK_MS) Answer(HTTP_UNAVAILABLE, body + ("ok" to false)) else Answer(HTTP_OK, body)
    }
}
