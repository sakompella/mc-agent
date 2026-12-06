package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class HealthAnswerTest {
    private val health = mapOf<String, Any>("ok" to true, "fps" to 60)

    @Test
    fun aRecentTickIsOkWithItsAge() {
        val answer = HealthAnswer.of(health, 50)
        assertEquals(200, answer.status)
        assertEquals(mapOf("ok" to true, "fps" to 60, "tick_age_ms" to 50L), answer.body)
    }

    @Test
    fun aTickExactlyAtTheBoundIsStillOk() {
        assertEquals(200, HealthAnswer.of(health, HealthAnswer.STALE_TICK_MS).status)
    }

    @Test
    fun aStaleTickIsA503WithOkFalseAndTheSameFields() {
        val answer = HealthAnswer.of(health, HealthAnswer.STALE_TICK_MS + 1)
        assertEquals(503, answer.status)
        assertEquals(mapOf("ok" to false, "fps" to 60, "tick_age_ms" to 2_001L), answer.body)
    }

    @Test
    fun beforeTheFirstTickThereIsNoAgeAndNoRefusal() {
        val answer = HealthAnswer.of(health, null)
        assertEquals(200, answer.status)
        assertEquals(health, answer.body)
    }
}
