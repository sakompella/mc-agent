package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ControlSessionTest {
    private val input = InputRequest(hold = listOf(Action.FORWARD), holdMs = 250)
    private fun command(grant: ControlSession.Grant, n: Long = 1, deadline: Long = 900) =
        ControlCommand(grant.session, grant.generation, n, "command-$n", deadline, input)

    @Test
    fun admissionOrderAndRetries() {
        val machine = ControlSession(capacity = 1)
        val grant = machine.acquire(0)
        val first = command(grant)
        assertEquals("no-session", machine.legacy(input, 1).second)
        assertEquals("foreign-session", machine.admit(first.copy(session = "foreign", generation = -1), 1).reason)
        assertEquals("lease-expired", machine.admit(first.copy(generation = -1), 1000).reason)
        assertEquals("stale-generation", machine.admit(first.copy(generation = -1), 1).reason)
        val receipt = machine.admit(first, 1)
        assertEquals("admitted", receipt.result)
        assertEquals(receipt.copy(duplicate = true), machine.admit(first.copy(deadlineMs = 0), 2))
        assertEquals("bad-sequence", machine.admit(first.copy(commandId = "other"), 2).reason)
        assertEquals("expired", machine.admit(command(grant, 2, 1), 2).reason)
        assertEquals("queue-full", machine.admit(command(grant, 3), 2).reason)
        var applications = 0
        machine.tick(3, {}, { applications++; true }, { emptyList() })
        assertEquals(1, applications)
        assertEquals("applied", records(machine).first().state)
        assertEquals(3, records(machine).first().appliedAtMs)
    }

    @Test
    fun stopFencesQueuedOneShotsAndLateRenewalsBeforeApplyingNewGeneration() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        machine.tick(1, {}, { fail("empty queue") }, { emptyList() })
        machine.admit(command(grant).copy(input = InputRequest(tap = listOf(Action.JUMP), yawDeg = 10.0)), 2)
        val stopped = machine.stop(grant.session, 3)
        assertEquals("stale-generation", machine.admit(command(grant, 2), 4).reason)
        val next = command(grant, 3).copy(generation = stopped["generation"] as Long)
        machine.admit(next, 4)
        val events = mutableListOf<String>()
        machine.tick(5, { events += "release" }, { events += "apply"; true }, { listOf("forward") })
        assertEquals(listOf("release", "apply"), events)
        assertEquals(listOf("revoked", "applied"), records(machine).map { it.state })
        assertEquals(5L, machine.status(5)["lastReleaseAtMs"])
    }

    @Test
    fun leasesRotateAndExpiredSessionDropsInputAndReleasesKeys() {
        val logs = mutableListOf<String>()
        val machine = ControlSession(log = logs::add)
        val grant = machine.acquire(0, 100)
        val renewal = machine.renew(grant.session, grant.lease.id, 50, 100)
        assertEquals("bad-request", machine.renew(grant.session, grant.lease.id, 51)["reason"])
        assertNotEquals(grant.lease.id, (renewal["lease"] as ControlSession.Lease).id)
        machine.admit(command(grant), 100)
        var released = false
        machine.tick(150, { released = true }, { fail("expired input") }, { emptyList() })
        assertTrue(released)
        assertNull(machine.status(150)["session"])
        assertEquals("revoked", records(machine).single().state)
        assertTrue("lease-expired" in logs)
        assertNotNull(machine.legacy(input, 151).first)
    }

    @Test
    fun acquireDropsLegacyQueueAndReleaseDropsSessionQueue() {
        val machine = ControlSession()
        machine.legacy(input, 0)
        val grant = machine.acquire(1)
        machine.tick(2, {}, { fail("legacy input must be gone") }, { emptyList() })
        machine.admit(command(grant), 3)
        machine.release(grant.session, 4)
        machine.tick(5, {}, { fail("released input must be gone") }, { emptyList() })
        assertEquals("revoked", records(machine).single().state)
    }

    @Test
    fun deadlineAndClickFailureAreVisibleInStatus() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        machine.admit(command(grant, 1, 2), 1)
        machine.admit(command(grant, 2), 1)
        machine.tick(2, {}, { false }, { emptyList() })
        assertEquals(listOf("expired", "rejected"), records(machine).map { it.state })
        assertEquals(listOf("expired", "stale-screen"), records(machine).map { it.reason })
        assertEquals(listOf(1L, 2L), machine.applied.refused)
    }

    @HegelTest
    fun arbitraryStopsTicksAndRetriesNeverApplyOldGenerationOrApplyTwice(tc: TestCase) {
        val operations = tc.draw(lists(integers().min(0).max(4)).minSize(1).maxSize(200), "operations")
        val machine = ControlSession()
        val grant = machine.acquire(0, 5000)
        var generation = grant.generation
        var sequence = 0L
        val applied = hashSetOf<Long>()
        for ((index, op) in operations.withIndex()) {
            val now = index.toLong() + 1
            when (op) {
                0, 1 -> {
                    sequence++
                    val cmd = command(grant, sequence, 4000).copy(generation = generation, input = InputRequest(yawDeg = generation.toDouble(), pitchDeg = sequence.toDouble()))
                    machine.admit(cmd, now)
                    machine.admit(cmd, now)
                }
                2 -> generation = machine.stop(grant.session, now)["generation"] as Long
                3 -> assertEquals("foreign-session", machine.admit(command(grant).copy(session = "foreign"), now).reason)
                4 -> machine.tick(now, {}, {
                    assertEquals(generation.toDouble(), it.yawDeg)
                    assertTrue(applied.add(it.pitchDeg.toLong()), "command applied twice")
                    true
                }, { emptyList() })
            }
        }
        machine.tick(5000, {}, { fail("lease expired") }, { emptyList() })
        assertNull(machine.status(5000)["session"])
    }

    @HegelTest
    fun aDeadHolderLosesAllKeysAtTheFirstTickOnOrAfterItsLease(tc: TestCase) {
        val length = tc.draw(integers().min(1).max(5000), "lease length").toLong()
        val offset = tc.draw(integers().min(0).max(5000), "tick lateness").toLong()
        val machine = ControlSession()
        val grant = machine.acquire(0, length)
        val keys = mutableSetOf<String>()
        machine.admit(command(grant, deadline = 10000), 0)
        machine.tick(0, { keys.clear() }, { keys += it.hold.map { action -> action.wire }; true }, { keys.toList() })
        assertEquals(setOf("forward"), keys)
        machine.tick(length + offset, { keys.clear() }, { fail("nothing queued") }, { keys.toList() })
        assertTrue(keys.isEmpty())
        assertEquals(emptyList<String>(), machine.status(length + offset)["heldKeys"])
        assertEquals(length + offset, machine.status(length + offset)["lastReleaseAtMs"])
    }

    @Test
    fun recentStatusIsBoundedButOldRetriesStillReturnTheirFirstReceipt() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        val first = machine.admit(command(grant), 1)
        machine.tick(2, {}, { true }, { emptyList() })
        for (sequence in 2L..300L) {
            machine.admit(command(grant, sequence), 3)
            machine.tick(4, {}, { true }, { emptyList() })
        }
        assertEquals(256, records(machine).size)
        assertEquals(first.copy(duplicate = true), machine.admit(command(grant), 5))
    }

    private fun records(machine: ControlSession) = (machine.status(0)["commands"] as List<*>).filterIsInstance<ControlSession.Record>()
}
