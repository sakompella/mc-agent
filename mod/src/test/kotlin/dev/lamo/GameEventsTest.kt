package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class GameEventsTest {
    @Test
    fun aDamageTypeTheTableDoesNotKnowIsOther() {
        assertEquals(HurtCause.OTHER, HurtCause.of("some_modded_type"))
        assertEquals(HurtCause.LAVA, HurtCause.of("lava"))
        assertEquals(HurtCause.MELEE, HurtCause.of("mob_attack"))
    }

    @Test
    fun causesHaveDistinctWireWords() {
        assertEquals(HurtCause.entries.size, HurtCause.entries.map { it.wire }.toSet().size)
    }

    @Test
    fun aHitHasItsAttackerOnlyWhenOneWasSeen() {
        val seen = GameEvents.hurt(HurtCause.MELEE, 3, HurtAttacker("zombie", 2, "ahead"))
        assertEquals("hurt", seen.first)
        assertEquals(mapOf("kind" to "zombie", "blocks" to 2, "side" to "ahead"), seen.second["attacker"])
        assertFalse(GameEvents.hurt(HurtCause.FALL, 4, null).second.containsKey("attacker"))
    }

    @Test
    fun anAttackerBeyondTheNearRangeHasNoDistance() {
        assertNull(HurtAttacker("skeleton", null, "left").wire()["blocks"])
        assertThrows<IllegalArgumentException> { HurtAttacker("skeleton", Sight.NEAR + 1, "left") }
    }

    @Test
    fun sidesAreThirdsOfTheScreen() {
        assertEquals("left", HurtAttacker.sideOf(0.0, 0.2))
        assertEquals("ahead", HurtAttacker.sideOf(0.4, 0.6))
        assertEquals("right", HurtAttacker.sideOf(0.8, 1.0))
    }

    @Test
    fun theBufferNumbersEventsAndKeepsTheNewest() {
        val buffer = GameEventBuffer("b", 2)
        buffer.add(GameEvents.reconnected(1))
        buffer.add(GameEvents.disconnected("Timed out", true))
        buffer.add(GameEvents.whisper("a", "b", "hi", false))
        val read = buffer.read(0)
        assertEquals(listOf(2L, 3L), read.events.map { it.seq })
        assertEquals(2L, read.oldest)
        assertEquals(3L, read.newest)
        assertEquals(listOf("disconnected", "whisper"), read.events.map { it.kind })
    }

    @Test
    fun theRejoinWaitsGrowThenRepeatAndEnd() {
        assertEquals(listOf(5L, 10L, 20L, 40L, 60L, 60L, 60L, 60L), (1..ReconnectPlan.MAX_ATTEMPTS).map { ReconnectPlan.delayS(it) })
        assertNull(ReconnectPlan.delayS(ReconnectPlan.MAX_ATTEMPTS + 1))
    }

    private val melee = AnnouncedHit(HurtCause.MELEE, null)

    @Test
    fun aHitIsReportedWithTheFallInHealthThatFollowsIt() {
        val tracker = HurtTracker()
        assertNull(tracker.tick(20))
        tracker.announced(melee)
        assertNull(tracker.tick(20))
        assertNull(tracker.tick(20))
        val reported = tracker.tick(17)
        assertEquals(melee, reported?.first)
        assertEquals(3, reported?.second)
        assertNull(tracker.tick(17))
    }

    @Test
    fun aHitThatTookNoHealthIsDroppedAfterTheWait() {
        val tracker = HurtTracker()
        tracker.tick(20)
        tracker.announced(melee)
        repeat(HurtTracker.WAIT_TICKS) { assertNull(tracker.tick(20)) }
        assertNull(tracker.tick(18))
    }

    @Test
    fun hitsThatWaitTogetherShareTheFallAndTheOldestIsReported() {
        val tracker = HurtTracker()
        val fall = AnnouncedHit(HurtCause.FALL, null)
        tracker.tick(20)
        tracker.announced(fall)
        tracker.announced(melee)
        assertEquals(fall to 5, tracker.tick(15))
        assertNull(tracker.tick(15))
    }

    @Test
    fun healthThatRisesOrAHealthWithNoPlayerReportsNothing() {
        val tracker = HurtTracker()
        tracker.tick(10)
        tracker.announced(melee)
        assertNull(tracker.tick(12))
        assertNull(tracker.tick(null))
        assertNull(tracker.tick(5))
    }
}
