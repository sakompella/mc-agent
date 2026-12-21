package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class RespawnGuardTest {
    private val coordinate = doubles().min(-200.0).max(200.0)
    private val offset = doubles().min(-10.0).max(10.0)

    private fun spot(tc: TestCase) = Spot(tc.draw(coordinate), tc.draw(doubles().min(0.0).max(100.0)), tc.draw(coordinate))

    private fun spots(tc: TestCase, most: Int) = tc.draw(lists(integers().min(0).max(1)).maxSize(most)).map { spot(tc) }

    @Test
    fun withNoHostileEverySpotIsFarEnough() {
        assertEquals(Double.POSITIVE_INFINITY, nearestHostile(Spot(0.0, 64.0, 0.0), emptyList()))
        val first = Spot(1.0, 64.0, 2.0)
        assertEquals(first, safestSpot(first, sequenceOf(Spot(9.0, 64.0, 9.0)), emptyList(), HOSTILE_RADIUS))
    }

    @HegelTest
    fun theServersSpotIsKeptWhenNoHostileIsNearIt(tc: TestCase) {
        val first = spot(tc)
        val hostiles = spots(tc, 6)
        tc.assume(nearestHostile(first, hostiles) > HOSTILE_RADIUS)
        assertEquals(first, safestSpot(first, spots(tc, 4).asSequence(), hostiles, HOSTILE_RADIUS))
    }

    private fun near(tc: TestCase, hostile: Spot) = Spot(hostile.x + tc.draw(offset), hostile.y, hostile.z + tc.draw(offset))

    @HegelTest
    fun theFirstCandidateWithNoHostileNearIsTakenWhenTheServersSpotHasOne(tc: TestCase) {
        val hostile = spot(tc)
        val first = near(tc, hostile)
        val hostiles = listOf(hostile) + spots(tc, 5)
        val candidates = spots(tc, 6)
        val safe = candidates.firstOrNull { nearestHostile(it, hostiles) > HOSTILE_RADIUS }
        if (safe != null) assertEquals(safe, safestSpot(first, candidates.asSequence(), hostiles, HOSTILE_RADIUS))
    }

    @Test
    fun aFarCandidateIsTakenOverNearOnes() {
        val hostile = Spot(0.0, 64.0, 0.0)
        val far = Spot(40.0, 64.0, 0.0)
        val chosen = safestSpot(Spot(1.0, 64.0, 1.0), sequenceOf(Spot(3.0, 64.0, 3.0), far, Spot(90.0, 64.0, 0.0)), listOf(hostile), HOSTILE_RADIUS)
        assertEquals(far, chosen)
    }

    @HegelTest
    fun withNoSafeSpotTheOneFarthestFromItsNearestHostileIsTaken(tc: TestCase) {
        val hostile = spot(tc)
        val first = near(tc, hostile)
        val candidates = List(tc.draw(integers().min(0).max(6))) { near(tc, hostile) }
        val hostiles = listOf(hostile)
        val chosen = safestSpot(first, candidates.asSequence(), hostiles, HOSTILE_RADIUS)
        assertTrue(chosen == first || chosen in candidates)
        assertEquals((candidates + first).maxOf { nearestHostile(it, hostiles) }, nearestHostile(chosen, hostiles))
    }

    @Test
    fun theGuardIsClearedByClear() {
        val guard = RespawnGuard()
        guard.protectSeconds = 60
        guard.clear()
        assertEquals(0, guard.protectTicks(20f))
    }

    @Test
    fun protectionLastsItsSecondsAtTheServersTickRate() {
        val guard = RespawnGuard()
        guard.protectSeconds = 60
        assertEquals(1200, guard.protectTicks(20f))
        assertEquals(2400, guard.protectTicks(40f))
    }
}
