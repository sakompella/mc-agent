package dev.lamo

import com.google.gson.annotations.SerializedName
import java.util.UUID

internal data class ControlCommand(
    val session: String,
    val generation: Long,
    val sequence: Long,
    val commandId: String,
    val deadlineMs: Long,
    val input: InputRequest,
)

internal class ControlSession(private val capacity: Int = 128, private val log: (String) -> Unit = {}) {
    data class Lease(val id: String, val expiresAtMs: Long)

    data class Grant(val session: String, val generation: Long, val lease: Lease, val boot: String, val nowMs: Long)

    enum class Refusal {
        @SerializedName("no-session") NO_SESSION,
        @SerializedName("foreign-session") FOREIGN_SESSION,
        @SerializedName("stale-generation") STALE_GENERATION,
        @SerializedName("lease-expired") LEASE_EXPIRED,
        @SerializedName("bad-sequence") BAD_SEQUENCE,
        @SerializedName("expired") EXPIRED,
        @SerializedName("queue-full") QUEUE_FULL,
        @SerializedName("bad-request") BAD_REQUEST,
        @SerializedName("stale-screen") STALE_SCREEN,
        @SerializedName("screen-not-clickable") SCREEN_NOT_CLICKABLE;

        val wire: String
            get() = name.lowercase().replace('_', '-')
    }

    enum class CommandState {
        @SerializedName("queued") QUEUED,
        @SerializedName("applied") APPLIED,
        @SerializedName("expired") EXPIRED,
        @SerializedName("revoked") REVOKED,
        @SerializedName("rejected") REJECTED,
    }

    sealed class Receipt(val commandId: String, val boot: String, val duplicate: Boolean, val nowMs: Long) {
        abstract fun asDuplicate(): Receipt

        class Admitted(commandId: String, boot: String, duplicate: Boolean, nowMs: Long, val seq: Long) : Receipt(commandId, boot, duplicate, nowMs) {
            val result = "admitted"

            override fun asDuplicate() = Admitted(commandId, boot, true, nowMs, seq)
        }

        class Rejected(commandId: String, boot: String, duplicate: Boolean, nowMs: Long, val reason: Refusal) : Receipt(commandId, boot, duplicate, nowMs) {
            val result = "rejected"

            override fun asDuplicate() = Rejected(commandId, boot, true, nowMs, reason)
        }
    }

    sealed interface Answer {
        data class Renewed(val session: String, val generation: Long, val lease: Lease, val boot: String, val nowMs: Long) : Answer

        data class Stopped(val generation: Long, val fencedAtMs: Long, val boot: String, val nowMs: Long) : Answer

        data class Released(val generation: Long, val boot: String, val nowMs: Long) : Answer

        data class Rejected(val reason: Refusal, val boot: String, val nowMs: Long) : Answer {
            val result = "rejected"
        }
    }

    /** What applying a command did: it was applied, with the turn the player made if it had a look, or its click was refused. */
    sealed interface Application {
        data class Applied(val turn: Turn? = null) : Application

        data class Refused(val reason: Refusal) : Application
    }

    /** A frame the mod captured: its `X-Frame-Id` and `X-Captured-At-Ms`. */
    data class FrameStamp(val id: Long, val atMs: Long)

    /**
     * [moved] is how far the player's feet moved over the hold this command started, once that hold has ended. [firstFrame] is the first frame captured after
     * the command was applied, which is the first to show it.
     */
    @Suppress("DataClassShouldBeImmutable") // status() hands out copy() snapshots while the machine keeps updating the live record
    data class Record(
        val receipt: Receipt,
        var state: CommandState,
        var reason: Refusal? = null,
        var appliedAtMs: Long? = null,
        var endedAtMs: Long? = null,
        var turn: Turn? = null,
        var moved: Displacement? = null,
        var firstFrame: FrameStamp? = null,
    )

    /**
     * The measurement a measured command started: where the feet were then, and when its hold ends unless a later hold moves that. Once the keys are released
     * ([releasedAtMs]) it runs on until the player is at rest, which [last], the feet at the previous tick, tells.
     */
    private class Span(val command: String, val from: Feet?, var endsAtMs: Long) {
        var releasedAtMs: Long? = null
        var last: Feet? = from
    }

    val boot: String = UUID.randomUUID().toString()
    private var grant: Grant? = null
    private var previousLease: String? = null
    private var generation = 0L
    private var lastSequence = -1L
    private var accepted = 0L
    private var releasePending = false
    private var lastReleaseAtMs: Long? = null
    private var held = emptyList<String>()
    private val queue = ArrayDeque<ControlCommand>()
    private val records = linkedMapOf<String, Record>()
    private val receipts = linkedMapOf<String, Receipt>()
    private var span: Span? = null
    private val unframed = mutableListOf<Record>()

    @Synchronized
    fun acquire(now: Long, leaseMs: Long = 1000): Grant {
        require(leaseMs in 1..5000) { "leaseMs must be 1..5000" }
        revoke(now)
        generation++
        records.clear()
        receipts.clear()
        unframed.clear()
        lastSequence = -1
        previousLease = null
        return Grant(UUID.randomUUID().toString(), generation, lease(now, leaseMs), boot, now).also { grant = it }
    }

    private fun lease(now: Long, length: Long) = Lease(UUID.randomUUID().toString(), now + length)

    private fun refusal(session: String, now: Long): Refusal? {
        val live = grant ?: return Refusal.NO_SESSION
        if (session != live.session) return Refusal.FOREIGN_SESSION
        if (now >= live.lease.expiresAtMs) return Refusal.LEASE_EXPIRED
        return null
    }

    @Synchronized
    fun renew(session: String, leaseId: String, now: Long, leaseMs: Long = 1000): Answer {
        require(leaseMs in 1..5000) { "leaseMs must be 1..5000" }
        refusal(session, now)?.let {
            return rejected(it, now)
        }
        val current = checkNotNull(grant)
        return when {
            // A lost renewal reply retries the immediately previous id. Return the same lease without extending it.
            leaseId == previousLease -> Answer.Renewed(current.session, generation, current.lease, boot, now)
            leaseId != current.lease.id -> rejected(Refusal.BAD_REQUEST, now)
            else -> {
                val next = current.copy(lease = lease(now, leaseMs), nowMs = now)
                previousLease = current.lease.id
                grant = next
                Answer.Renewed(next.session, generation, next.lease, boot, now)
            }
        }
    }

    @Synchronized
    fun stop(session: String, now: Long): Answer {
        refusal(session, now)?.let {
            return rejected(it, now)
        }
        generation++
        grant = checkNotNull(grant).copy(generation = generation, nowMs = now)
        releasePending = true
        return Answer.Stopped(generation, now, boot, now)
    }

    @Synchronized
    fun release(session: String, now: Long): Answer {
        refusal(session, now)?.let {
            return rejected(it, now)
        }
        revoke(now)
        grant = null
        return Answer.Released(generation, boot, now)
    }

    private fun rejected(reason: Refusal, now: Long): Answer {
        log(reason.wire)
        return Answer.Rejected(reason, boot, now)
    }

    @Synchronized
    fun admit(command: ControlCommand, now: Long): Receipt {
        var reason = refusal(command.session, now)
        if (reason == null && command.generation != generation) reason = Refusal.STALE_GENERATION
        if (reason == null)
            receipts[command.commandId]?.let {
                return it.asDuplicate()
            }
        if (reason == null)
            reason =
                when {
                    command.sequence <= lastSequence -> Refusal.BAD_SEQUENCE
                    command.deadlineMs <= now -> Refusal.EXPIRED
                    queue.size >= capacity -> Refusal.QUEUE_FULL
                    else -> null
                }
        val receipt =
            if (reason == null) {
                lastSequence = command.sequence
                queue.addLast(command)
                Receipt.Admitted(command.commandId, boot, false, now, ++accepted)
            } else {
                log(reason.wire)
                Receipt.Rejected(command.commandId, boot, false, now, reason)
            }
        // Only this session's commands belong to its retry history.
        if (grant?.session == command.session && command.generation == generation) remember(command.commandId, receipt, reason, now)
        return receipt
    }

    /** Keeps [receipt] to answer a retry of [commandId], and its record for the status, each history dropping its oldest past its size. */
    private fun remember(commandId: String, receipt: Receipt, reason: Refusal?, now: Long) {
        receipts.putIfAbsent(commandId, receipt)
        if (receipts.size > RETAINED_RECEIPTS) receipts.remove(receipts.keys.first())
        records[commandId] =
            Record(receipt, if (reason == null) CommandState.QUEUED else CommandState.REJECTED, reason, endedAtMs = now.takeIf { reason != null })
        while (records.size > RETAINED_COMMANDS) records.remove(records.keys.first { it != span?.command })
    }

    private fun end(command: ControlCommand, state: CommandState, now: Long, reason: Refusal? = null, turn: Turn? = null) {
        if (state == CommandState.REJECTED || state == CommandState.EXPIRED) log(reason?.wire ?: state.name.lowercase())
        records[command.commandId]?.let { record ->
            record.state = state
            record.reason = reason
            record.turn = turn
            if (state == CommandState.APPLIED) {
                record.appliedAtMs = now
                unframed += record
                if (unframed.size > RETAINED_COMMANDS) unframed.removeFirst()
            } else {
                record.endedAtMs = now
            }
        }
    }

    /** A frame was captured: it is the first frame of every command applied since the last one. */
    @Synchronized
    fun framed(frame: FrameStamp) {
        for (record in unframed) record.firstFrame = frame
        unframed.clear()
    }

    private fun revoke(now: Long) {
        while (queue.isNotEmpty()) end(queue.removeFirst(), CommandState.REVOKED, now)
        releasePending = true
    }

    /**
     * A measured hold's keys are released when its last `hold_ms` runs out, as its keys do, or when every key is released. Its measurement ends when the player
     * is at rest after that, or when the next measured hold starts; its command's record then gets the displacement of the [feet] between the two ticks, the
     * slide after the release included.
     */
    private fun measure(input: InputRequest, command: String, now: Long, feet: Feet?) {
        when {
            input.measure -> {
                endSpan(feet)
                span = Span(command, feet, now + input.holdMs)
            }
            input.releaseAll -> releaseSpan(now, feet)
            input.holdMs > 0 -> span?.let { if (it.releasedAtMs == null) it.endsAtMs = maxOf(it.endsAtMs, now + input.holdMs) }
        }
    }

    private fun releaseSpan(now: Long, feet: Feet?) {
        span?.let { measuring ->
            if (measuring.releasedAtMs != null) return
            measuring.releasedAtMs = now
            measuring.last = feet
        }
    }

    /** Ends a released measurement at the first tick after its release where the feet barely moved, or when [SETTLE_CAP_MS] has run out. */
    private fun settleSpan(now: Long, feet: Feet?) {
        val settling = span ?: return
        val released = settling.releasedAtMs ?: return
        val previous = settling.last
        val atRest = feet == null || previous == null || feet.distanceTo(previous) < REST_STEP
        if (atRest || now >= released + SETTLE_CAP_MS) endSpan(feet) else settling.last = feet
    }

    private fun endSpan(feet: Feet?) {
        val ended = span ?: return
        span = null
        val from = ended.from ?: return
        if (feet != null) records[ended.command]?.moved = Displacement.between(from, feet)
    }

    /**
     * Callbacks run under the session lock; `apply` answers what applying the input did; heldKeys may expire holds and release their keys. [feet] is where the
     * player's feet are at this tick, null without a player.
     */
    @Synchronized
    fun tick(now: Long, releaseKeys: () -> Unit, apply: (InputRequest) -> Application, heldKeys: () -> List<String>, feet: Feet?) {
        settleSpan(now, feet)
        expireLease(now)
        if (releasePending) {
            releaseKeys()
            lastReleaseAtMs = now
            releasePending = false
            releaseSpan(now, feet)
        }
        while (queue.isNotEmpty()) runCommand(queue.removeFirst(), now, apply, feet)
        span?.let { if (now >= it.endsAtMs) releaseSpan(now, feet) }
        val currentKeys = heldKeys()
        if (held.isNotEmpty() && currentKeys.isEmpty()) lastReleaseAtMs = now
        held = currentKeys
    }

    private fun expireLease(now: Long) {
        if (grant?.let { now >= it.lease.expiresAtMs } == true) {
            log(Refusal.LEASE_EXPIRED.wire)
            revoke(now)
            grant = null
        }
    }

    /** Applies [command] unless its session is gone or its deadline passed, and records what happened to it. */
    private fun runCommand(command: ControlCommand, now: Long, apply: (InputRequest) -> Application, feet: Feet?) {
        when {
            command.session != grant?.session || command.generation != generation -> end(command, CommandState.REVOKED, now)
            command.deadlineMs <= now -> end(command, CommandState.EXPIRED, now, Refusal.EXPIRED)
            else ->
                when (val application = apply(command.input)) {
                    is Application.Refused -> end(command, CommandState.REJECTED, now, application.reason)
                    is Application.Applied -> {
                        if (command.input.releaseAll) lastReleaseAtMs = now
                        end(command, CommandState.APPLIED, now, turn = application.turn)
                        measure(command.input, command.commandId, now, feet)
                    }
                }
        }
    }

    @Synchronized
    fun status(now: Long): Map<String, Any?> =
        mapOf(
            "session" to grant?.session,
            "generation" to generation,
            "lease" to grant?.lease,
            "boot" to boot,
            "nowMs" to now,
            "commands" to records.values.map { it.copy() },
            "heldKeys" to held,
            "lastReleaseAtMs" to lastReleaseAtMs,
        )

    companion object {
        /** How many commands the status keeps, and how many applied ones wait for their first frame. */
        private const val RETAINED_COMMANDS = 256

        /** How many command ids the session remembers to answer a retry as a duplicate; a retry of an older one is checked as a new command. */
        const val RETAINED_RECEIPTS = 1024

        /**
         * Blocks the feet move in one tick under which the player counts as at rest: vanilla zeroes a speed under 0.003 a tick, and what is left to slide then
         * is under 0.01.
         */
        private const val REST_STEP = 0.01

        /** The longest a measurement runs on after its keys are released, such as a fall that has not landed. */
        private const val SETTLE_CAP_MS = 1000L
    }
}
