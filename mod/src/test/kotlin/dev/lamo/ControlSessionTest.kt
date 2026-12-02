package dev.lamo

import com.google.gson.annotations.SerializedName
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import dev.lamo.ControlSession.Application.*
import dev.lamo.ControlSession.CommandState.*
import dev.lamo.ControlSession.Refusal.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ControlSessionTest {
    private val ControlSession.Receipt.reason
        get() = (this as ControlSession.Receipt.Rejected).reason

    private val input = InputRequest(hold = listOf(Action.FORWARD), holdMs = 250)

    private fun command(grant: ControlSession.Grant, n: Long = 1, deadline: Long = 900) =
        ControlCommand(grant.session, grant.generation, n, "command-$n", deadline, input)

    @Test
    fun admissionOrderAndRetries() {
        val machine = ControlSession(capacity = 1)
        val grant = machine.acquire(0)
        val first = command(grant)
        assertEquals(FOREIGN_SESSION, machine.admit(first.copy(session = "foreign", generation = -1), 1).reason)
        assertEquals(LEASE_EXPIRED, machine.admit(first.copy(generation = -1), 1000).reason)
        assertEquals(STALE_GENERATION, machine.admit(first.copy(generation = -1), 1).reason)
        val receipt = machine.admit(first, 1)
        assertTrue(receipt is ControlSession.Receipt.Admitted)
        assertReceipt(receipt, machine.admit(first.copy(deadlineMs = 0), 2), duplicate = true)
        assertEquals(BAD_SEQUENCE, machine.admit(first.copy(commandId = "other"), 2).reason)
        assertEquals(ControlSession.Refusal.EXPIRED, machine.admit(command(grant, 2, 1), 2).reason)
        assertEquals(QUEUE_FULL, machine.admit(command(grant, 3), 2).reason)
        var applications = 0
        machine.tick(
            3,
            {},
            {
                applications++
                Applied()
            },
            { emptyList() },
            null,
        )
        assertEquals(1, applications)
        assertEquals(APPLIED, records(machine).first().state)
        assertEquals(3, records(machine).first().appliedAtMs)
    }

    @Test
    fun retryHistoryKeepsTheNewestIds() {
        val machine = ControlSession(capacity = ControlSession.RETAINED_RECEIPTS + 1)
        val grant = machine.acquire(0)
        val commands = (1..ControlSession.RETAINED_RECEIPTS + 1L).map { command(grant, it) }
        for (sent in commands) assertTrue(machine.admit(sent, 1) is ControlSession.Receipt.Admitted)
        assertTrue(machine.admit(commands.last(), 2).duplicate)
        assertEquals(BAD_SEQUENCE, machine.admit(commands.first(), 2).reason, "the oldest id is forgotten, so its retry is a new command")
    }

    @Test
    fun stopFencesQueuedOneShotsAndLateRenewalsBeforeApplyingNewGeneration() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        machine.tick(1, {}, { fail("empty queue") }, { emptyList() }, null)
        machine.admit(command(grant).copy(input = InputRequest(tap = listOf(Action.JUMP), look = Turn(10.0, 0.0))), 2)
        val stopped = machine.stop(grant.session, 3) as ControlSession.Answer.Stopped
        assertEquals(STALE_GENERATION, machine.admit(command(grant, 2), 4).reason)
        val next = command(grant, 3).copy(generation = stopped.generation)
        machine.admit(next, 4)
        val events = mutableListOf<String>()
        machine.tick(
            5,
            { events += "release" },
            {
                events += "apply"
                Applied()
            },
            { listOf("forward") },
            null,
        )
        assertEquals(listOf("release", "apply"), events)
        assertEquals(listOf(REVOKED, APPLIED), records(machine).map { it.state })
        assertEquals(5L, machine.status(5)["lastReleaseAtMs"])
    }

    @Test
    fun leasesRotateAndExpiredSessionDropsInputAndReleasesKeys() {
        val logs = mutableListOf<String>()
        val machine = ControlSession(log = logs::add)
        val grant = machine.acquire(0, 100)
        val renewal = machine.renew(grant.session, grant.lease.id, 50, 100) as ControlSession.Answer.Renewed
        val retry = machine.renew(grant.session, grant.lease.id, 51, 100) as ControlSession.Answer.Renewed
        assertEquals(renewal.lease, retry.lease)
        assertEquals(150L, retry.lease.expiresAtMs)
        assertNotEquals(grant.lease.id, renewal.lease.id)
        machine.admit(command(grant), 100)
        var released = false
        machine.tick(150, { released = true }, { fail("expired input") }, { emptyList() }, null)
        assertTrue(released)
        assertNull(machine.status(150)["session"])
        assertEquals(REVOKED, records(machine).single().state)
        assertTrue("lease-expired" in logs)
    }

    @HegelTest
    fun renewalRetriesPreserveTheLeaseButCannotExtendOrResurrectIt(tc: TestCase) {
        val length = tc.draw(integers().min(2).max(5000), "lease length").toLong()
        val retryAt = tc.draw(integers().min(1).max(length.toInt() - 1), "retry time").toLong()
        val machine = ControlSession()
        val first = machine.acquire(0, length)
        val rotated = machine.renew(first.session, first.lease.id, 1, length) as ControlSession.Answer.Renewed
        val replay = machine.renew(first.session, first.lease.id, retryAt, 5000) as ControlSession.Answer.Renewed
        assertEquals(rotated.lease, replay.lease)
        assertEquals(FOREIGN_SESSION, (machine.renew("foreign", rotated.lease.id, retryAt) as ControlSession.Answer.Rejected).reason)
        assertEquals(BAD_REQUEST, (machine.renew(first.session, "unknown", retryAt) as ControlSession.Answer.Rejected).reason)
        val next = machine.renew(first.session, rotated.lease.id, retryAt, length) as ControlSession.Answer.Renewed
        assertNotEquals(rotated.lease.id, next.lease.id)
        assertEquals(BAD_REQUEST, (machine.renew(first.session, first.lease.id, retryAt) as ControlSession.Answer.Rejected).reason)
        assertEquals(LEASE_EXPIRED, (machine.renew(first.session, rotated.lease.id, next.lease.expiresAtMs) as ControlSession.Answer.Rejected).reason)
        val newer = machine.acquire(next.lease.expiresAtMs, length)
        assertEquals(FOREIGN_SESSION, (machine.renew(first.session, next.lease.id, next.lease.expiresAtMs) as ControlSession.Answer.Rejected).reason)
        assertNotEquals(first.session, newer.session)
    }

    @Test
    fun acquireAndReleaseDropTheQueue() {
        val machine = ControlSession()
        machine.admit(command(machine.acquire(0)), 1)
        val grant = machine.acquire(2)
        machine.tick(3, {}, { fail("a replaced session's input must be gone") }, { emptyList() }, null)
        machine.admit(command(grant), 4)
        machine.release(grant.session, 5)
        machine.tick(6, {}, { fail("released input must be gone") }, { emptyList() }, null)
        assertEquals(REVOKED, records(machine).single().state)
    }

    @Test
    fun everyRefusalIsNamedOnTheWireAsItsSerializedName() {
        for (refusal in ControlSession.Refusal.entries) {
            val serialized = ControlSession.Refusal::class.java.getField(refusal.name).getAnnotation(SerializedName::class.java)
            assertEquals(serialized.value, refusal.wire)
        }
    }

    @Test
    fun deadlineAndClickRefusalAreVisibleInStatus() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        machine.admit(command(grant, 1, 2), 1)
        machine.admit(command(grant, 2), 1)
        machine.tick(2, {}, { Refused(SCREEN_NOT_CLICKABLE) }, { emptyList() }, null)
        assertEquals(listOf(ControlSession.CommandState.EXPIRED, REJECTED), records(machine).map { it.state })
        assertEquals(listOf(ControlSession.Refusal.EXPIRED, ControlSession.Refusal.SCREEN_NOT_CLICKABLE), records(machine).map { it.reason })
    }

    @HegelTest
    fun arbitraryLifecycleAndClockStepsKeepReceiptsStatusAndApplicationsConsistent(tc: TestCase) {
        val operations = tc.draw(lists(integers().min(0).max(8)).minSize(1).maxSize(200), "operations")
        val machine = ControlSession()
        var now = 0L
        var live: ControlSession.Grant? = machine.acquire(now, 100)
        var generation = live!!.generation
        var sequence = 0L
        val admitted = hashMapOf<Long, ControlCommand>()
        val applied = hashSetOf<Long>()
        val receipts = hashMapOf<String, ControlSession.Receipt>()
        fun tick() {
            val current = live
            val expired = current != null && now >= current.lease.expiresAtMs
            machine.tick(
                now,
                {},
                { input ->
                    val look = input.look as Turn
                    val cmd = admitted.getValue(look.pitchDeg.toLong())
                    assertFalse(expired, "input applied after lease expiry")
                    assertEquals(current?.session, cmd.session)
                    assertEquals(generation, cmd.generation)
                    assertTrue(cmd.deadlineMs > now)
                    assertTrue(applied.add(cmd.sequence), "command applied twice")
                    Applied(Turn(-look.yawDeg, look.pitchDeg / 2))
                },
                { emptyList() },
                null,
            )
            if (expired) live = null
        }
        for (op in operations) {
            now++
            when (op) {
                0,
                1 -> {
                    sequence++
                    val current = live
                    val cmd =
                        ControlCommand(
                            current?.session ?: "absent",
                            generation,
                            sequence,
                            "command-$sequence",
                            now + 50,
                            InputRequest(look = Turn(generation.toDouble(), sequence.toDouble())),
                        )
                    val receipt = machine.admit(cmd, now)
                    if (receipt is ControlSession.Receipt.Admitted) admitted[sequence] = cmd
                    if (current != null) receipts[cmd.commandId] = receipt
                    if (current != null && now < current.lease.expiresAtMs) {
                        assertReceipt(receipt, machine.admit(cmd, now), duplicate = true)
                    } else {
                        assertTrue(receipt is ControlSession.Receipt.Rejected)
                    }
                }
                2 ->
                    live?.let { granted ->
                        val answer = machine.stop(granted.session, now)
                        if (now < granted.lease.expiresAtMs) {
                            generation++
                            assertEquals(generation, (answer as ControlSession.Answer.Stopped).generation)
                            live = granted.copy(generation = generation)
                        } else {
                            assertEquals(LEASE_EXPIRED, (answer as ControlSession.Answer.Rejected).reason)
                        }
                    }
                3 ->
                    assertEquals(
                        if (live == null) NO_SESSION else FOREIGN_SESSION,
                        machine.admit(ControlCommand("foreign", generation, sequence, "foreign", now + 50, input), now).reason,
                    )
                4 -> tick()
                5 -> {
                    val previous = generation
                    live = machine.acquire(now, 100)
                    generation = live!!.generation
                    assertEquals(previous + 1, generation)
                    receipts.clear()
                }
                6 ->
                    live?.let { granted ->
                        val answer = machine.renew(granted.session, granted.lease.id, now, 100)
                        if (now < granted.lease.expiresAtMs) {
                            val renewed = answer as ControlSession.Answer.Renewed
                            assertEquals(now + 100, renewed.lease.expiresAtMs)
                            live = granted.copy(lease = renewed.lease)
                        } else {
                            assertEquals(LEASE_EXPIRED, (answer as ControlSession.Answer.Rejected).reason)
                        }
                    }
                7 ->
                    live?.let { granted ->
                        val answer = machine.release(granted.session, now)
                        if (now < granted.lease.expiresAtMs) {
                            assertTrue(answer is ControlSession.Answer.Released)
                            live = null
                        } else {
                            assertEquals(LEASE_EXPIRED, (answer as ControlSession.Answer.Rejected).reason)
                        }
                    }
                8 -> now += 150
            }
            val status = machine.status(now)
            assertEquals(live?.session, status["session"])
            assertEquals(generation, status["generation"])
            assertEquals(receipts.keys, records(machine).map { it.receipt.commandId }.toSet())
            for (record in records(machine)) {
                val receipt = receipts.getValue(record.receipt.commandId)
                assertReceipt(receipt, record.receipt)
                when (receipt) {
                    is ControlSession.Receipt.Admitted -> {
                        assertEquals(record.state == APPLIED, record.appliedAtMs != null)
                        assertEquals(record.state in setOf(REVOKED, ControlSession.CommandState.EXPIRED, REJECTED), record.endedAtMs != null)
                        val cmd = admitted.getValue(receipt.commandId.substringAfter('-').toLong())
                        val look = cmd.input.look as Turn
                        assertEquals(record.state == APPLIED, cmd.sequence in applied)
                        assertEquals(if (record.state == APPLIED) Turn(-look.yawDeg, look.pitchDeg / 2) else null, record.turn)
                    }
                    is ControlSession.Receipt.Rejected -> {
                        assertEquals(REJECTED, record.state)
                        assertEquals(receipt.reason, record.reason)
                        assertNull(record.appliedAtMs)
                    }
                }
            }
        }
        now += 5000
        tick()
        assertNull(machine.status(now)["session"])
    }

    @HegelTest
    fun aDeadHolderLosesAllKeysAtTheFirstTickOnOrAfterItsLease(tc: TestCase) {
        val length = tc.draw(integers().min(1).max(5000), "lease length").toLong()
        val offset = tc.draw(integers().min(0).max(5000), "tick lateness").toLong()
        val machine = ControlSession()
        val grant = machine.acquire(0, length)
        val keys = mutableSetOf<String>()
        machine.admit(command(grant, deadline = 10_000), 0)
        machine.tick(
            0,
            { keys.clear() },
            { input ->
                keys += input.hold.map { action -> action.wire }
                Applied()
            },
            { keys.toList() },
            null,
        )
        assertEquals(setOf("forward"), keys)
        machine.tick(length + offset, { keys.clear() }, { fail("nothing queued") }, { keys.toList() }, null)
        assertTrue(keys.isEmpty())
        assertEquals(emptyList<String>(), machine.status(length + offset)["heldKeys"])
        assertEquals(length + offset, machine.status(length + offset)["lastReleaseAtMs"])
    }

    @Test
    fun recentStatusIsBoundedButOldRetriesStillReturnTheirFirstReceipt() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        val first = machine.admit(command(grant), 1)
        machine.tick(2, {}, { Applied() }, { emptyList() }, null)
        for (sequence in 2L..300L) {
            machine.admit(command(grant, sequence), 3)
            machine.tick(4, {}, { Applied() }, { emptyList() }, null)
        }
        assertEquals(256, records(machine).size)
        assertReceipt(first, machine.admit(command(grant), 5), duplicate = true)
    }

    private fun measured(grant: ControlSession.Grant, n: Long, measure: Boolean) =
        command(grant, n, deadline = 10_000).copy(input = InputRequest(hold = listOf(Action.FORWARD), holdMs = 250, measure = measure))

    private fun moved(machine: ControlSession) = records(machine).map { it.moved }

    @Test
    fun aMeasuredHoldReportsHowFarTheFeetMovedOnceItsLastHoldMsRunsOut() {
        val machine = ControlSession()
        val grant = machine.acquire(0, 5000)
        machine.admit(measured(grant, 1, measure = true), 0)
        machine.tick(1, {}, { Applied() }, { listOf("forward") }, Feet(0.5, 64.0, 0.5))
        machine.admit(measured(grant, 2, measure = false), 100)
        machine.tick(101, {}, { Applied() }, { listOf("forward") }, Feet(0.5, 64.0, 1.5))
        machine.tick(300, {}, { fail("nothing queued") }, { listOf("forward") }, Feet(0.5, 64.0, 2.5))
        assertEquals(listOf(null, null), moved(machine))
        machine.tick(351, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.5, 65.0, 3.0))
        machine.tick(401, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.5, 65.0, 3.24))
        assertEquals(listOf(null, null), moved(machine))
        machine.tick(451, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.5, 65.0, 3.24))
        assertEquals(listOf(Displacement(0.0, 1.0, 2.7), null), moved(machine))
    }

    /** The player's feet at each tick of a hold of [holdTicks] ticks at [speed] blocks a tick along x, then sliding to rest on ground as vanilla does. */
    private fun slideTrajectory(holdTicks: Int, speed: Double): List<Feet> {
        val feet = mutableListOf(Feet(0.0, 64.0, 0.0))
        var velocity = speed
        repeat(holdTicks + 100) { tick ->
            if (tick >= holdTicks) velocity = (velocity * 0.546).takeIf { it >= 0.003 } ?: 0.0
            feet += feet.last().let { Feet(it.x + velocity, it.y, it.z) }
        }
        return feet
    }

    @HegelTest
    fun aMeasuredHoldReportsTheSlideAfterItsReleaseToATenth(tc: TestCase) {
        val holdTicks = tc.draw(integers().min(1).max(40), "holdTicks")
        val speed = tc.draw(doubles().min(0.02).max(0.28), "speed")
        val path = slideTrajectory(holdTicks, speed)
        val machine = ControlSession()
        val grant = machine.acquire(0, 5000)
        machine.admit(measured(grant, 1, measure = true).copy(input = InputRequest(hold = listOf(Action.FORWARD), holdMs = 50L * holdTicks, measure = true)), 0)
        path.forEachIndexed { tick, feet -> machine.tick(50L * tick, {}, { Applied() }, { if (tick < holdTicks) listOf("forward") else emptyList() }, feet) }
        assertEquals(path.last().x, moved(machine).single()!!.dx, 0.1, "slid from ${path[holdTicks].x} to ${path.last().x}")
    }

    @Test
    fun aMeasurementEndsOneSecondAfterTheReleaseWhereThePlayerHasNotComeToRest() {
        val machine = ControlSession()
        val grant = machine.acquire(0, 5000)
        machine.admit(measured(grant, 1, measure = true), 0)
        machine.tick(0, {}, { Applied() }, { listOf("forward") }, Feet(0.0, 64.0, 0.0))
        machine.tick(250, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.0, 74.0, 0.0))
        for (now in 300L..1200L step 50) machine.tick(now, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.0, 74.0 - now, 0.0))
        assertEquals(listOf(null), moved(machine))
        machine.tick(1250, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.0, 0.0, 0.0))
        assertEquals(listOf(Displacement(0.0, -64.0, 0.0)), moved(machine))
    }

    @Test
    fun aLongHoldRenewedPastTheHistoryStillReportsHowFarTheFeetMoved() {
        val machine = ControlSession()
        val grant = machine.acquire(0, 1000)
        var lease = grant.lease.id
        machine.admit(measured(grant, 1, measure = true), 0)
        machine.tick(0, {}, { Applied() }, { listOf("forward") }, Feet(0.0, 64.0, 0.0))
        for (n in 2L..400L) {
            val now = (n - 1) * 100
            lease = (machine.renew(grant.session, lease, now) as ControlSession.Answer.Renewed).lease.id
            machine.admit(measured(grant, n, measure = false).copy(deadlineMs = 100_000), now)
            machine.tick(now, {}, { Applied() }, { listOf("forward") }, Feet(0.0, 64.0, n * 0.1))
        }
        assertEquals(256, records(machine).size)
        machine.tick(40_200, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.0, 64.0, 40.0))
        machine.tick(40_250, {}, { fail("nothing queued") }, { emptyList() }, Feet(0.0, 64.0, 40.0))
        assertEquals(Displacement(0.0, 0.0, 40.0), records(machine).first { it.receipt.commandId == "command-1" }.moved)
    }

    @Test
    fun theNextMeasuredHoldEndsTheLastAtItsOwnTickAndAStopEndsIt() {
        val machine = ControlSession()
        val grant = machine.acquire(0, 5000)
        machine.admit(measured(grant, 1, measure = true), 0)
        machine.tick(1, {}, { Applied() }, { listOf("forward") }, Feet(0.0, 64.0, 0.0))
        machine.admit(measured(grant, 2, measure = true), 50)
        machine.tick(51, {}, { Applied() }, { listOf("forward") }, Feet(-1.0, 64.0, 0.0))
        machine.stop(grant.session, 60)
        machine.tick(61, {}, { fail("nothing queued") }, { emptyList() }, Feet(-1.0, 64.0, 0.4))
        machine.tick(81, {}, { fail("nothing queued") }, { emptyList() }, Feet(-1.0, 64.0, 0.46))
        machine.tick(101, {}, { fail("nothing queued") }, { emptyList() }, Feet(-1.0, 64.0, 0.46))
        assertEquals(listOf(Displacement(-1.0, 0.0, 0.0), Displacement(0.0, 0.0, 0.5)), moved(machine))
    }

    @Test
    fun aCommandsFirstFrameIsTheFirstCapturedAfterItWasApplied() {
        val machine = ControlSession()
        val grant = machine.acquire(0)
        machine.framed(ControlSession.FrameStamp(1, 0))
        machine.admit(command(grant, 1), 1)
        machine.admit(command(grant, 2), 1)
        machine.tick(2, {}, { Applied() }, { emptyList() }, null)
        machine.admit(command(grant, 3), 3)
        machine.framed(ControlSession.FrameStamp(2, 4))
        machine.tick(5, {}, { Applied() }, { emptyList() }, null)
        machine.framed(ControlSession.FrameStamp(3, 6))
        machine.framed(ControlSession.FrameStamp(4, 7))
        assertEquals(listOf(2L, 2L, 3L), records(machine).map { it.firstFrame?.id })
    }

    private fun assertReceipt(expected: ControlSession.Receipt, actual: ControlSession.Receipt, duplicate: Boolean = false) {
        assertEquals(expected.commandId, actual.commandId)
        assertEquals(expected.boot, actual.boot)
        assertEquals(expected.nowMs, actual.nowMs)
        assertEquals(duplicate, actual.duplicate)
        when (expected) {
            is ControlSession.Receipt.Admitted -> assertEquals(expected.seq, (actual as ControlSession.Receipt.Admitted).seq)
            is ControlSession.Receipt.Rejected -> assertEquals(expected.reason, (actual as ControlSession.Receipt.Rejected).reason)
        }
    }

    private fun records(machine: ControlSession) = (machine.status(0)["commands"] as List<*>).filterIsInstance<ControlSession.Record>()
}
