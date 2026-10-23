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
        @SerializedName("stale-screen") STALE_SCREEN;

        val wire: String get() = name.lowercase().replace('_', '-')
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
        class Admitted(commandId: String, boot: String, duplicate: Boolean, nowMs: Long, val seq: Long) :
            Receipt(commandId, boot, duplicate, nowMs) {
            val result = "admitted"
            override fun asDuplicate() = Admitted(commandId, boot, true, nowMs, seq)
        }
        class Rejected(commandId: String, boot: String, duplicate: Boolean, nowMs: Long, val reason: Refusal) :
            Receipt(commandId, boot, duplicate, nowMs) {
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
    data class Record(val receipt: Receipt, var state: CommandState, var reason: Refusal? = null,
                      var appliedAtMs: Long? = null, var endedAtMs: Long? = null)
    data class Applied(val seq: Long, val atMs: Long, val refused: List<Long> = emptyList(), val receivedAtMs: Long = 0)
    private data class Pending(val seq: Long, val input: InputRequest, val received: Long, val command: ControlCommand?)

    val boot: String = UUID.randomUUID().toString()
    private var grant: Grant? = null
    private var generation = 0L
    private var lastSequence = -1L
    private var accepted = 0L
    private var releasePending = false
    private var lastReleaseAtMs: Long? = null
    private var held = emptyList<String>()
    private val queue = ArrayDeque<Pending>()
    private val records = linkedMapOf<String, Record>()
    private val receipts = hashMapOf<String, Receipt>()
    @Volatile var applied = Applied(0, 0)
        private set

    @Synchronized
    fun acquire(now: Long, leaseMs: Long = 1000): Grant {
        require(leaseMs in 1..5000) { "leaseMs must be 1..5000" }
        revoke(now)
        generation++
        records.clear()
        receipts.clear()
        lastSequence = -1
        return Grant(UUID.randomUUID().toString(), generation, lease(now, leaseMs), boot, now).also { grant = it }
    }

    private fun lease(now: Long, length: Long) = Lease(UUID.randomUUID().toString(), now + length)
    private fun refusal(session: String?, now: Long): Refusal? {
        val live = grant ?: return if (session == null) null else Refusal.NO_SESSION
        if (session == null) return Refusal.NO_SESSION
        if (session != live.session) return Refusal.FOREIGN_SESSION
        if (now >= live.lease.expiresAtMs) return Refusal.LEASE_EXPIRED
        return null
    }

    @Synchronized
    fun renew(session: String, leaseId: String, now: Long, leaseMs: Long = 1000): Answer {
        require(leaseMs in 1..5000) { "leaseMs must be 1..5000" }
        val reason = refusal(session, now) ?: if (grant!!.lease.id != leaseId) Refusal.BAD_REQUEST else null
        if (reason != null) return rejected(reason, now)
        val next = grant!!.copy(lease = lease(now, leaseMs), nowMs = now)
        grant = next
        return Answer.Renewed(next.session, generation, next.lease, boot, now)
    }

    @Synchronized
    fun stop(session: String, now: Long): Answer {
        refusal(session, now)?.let { return rejected(it, now) }
        generation++
        grant = grant!!.copy(generation = generation, nowMs = now)
        releasePending = true
        return Answer.Stopped(generation, now, boot, now)
    }

    @Synchronized
    fun release(session: String, now: Long): Answer {
        refusal(session, now)?.let { return rejected(it, now) }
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
        if (reason == null) receipts[command.commandId]?.let { return it.asDuplicate() }
        if (reason == null) reason = when {
            command.sequence <= lastSequence -> Refusal.BAD_SEQUENCE
            command.deadlineMs <= now -> Refusal.EXPIRED
            queue.size >= capacity -> Refusal.QUEUE_FULL
            else -> null
        }
        val receipt = if (reason == null) {
            lastSequence = command.sequence
            val seq = ++accepted
            queue.addLast(Pending(seq, command.input, now, command))
            Receipt.Admitted(command.commandId, boot, false, now, seq)
        } else {
            log(reason.wire)
            Receipt.Rejected(command.commandId, boot, false, now, reason)
        }
        // Only this session's commands belong to its retry history.
        if (grant?.session == command.session && command.generation == generation) {
            receipts.putIfAbsent(command.commandId, receipt)
            records[command.commandId] = Record(receipt, if (reason == null) CommandState.QUEUED else CommandState.REJECTED, reason, endedAtMs = now.takeIf { reason != null })
            while (records.size > 256) records.remove(records.keys.first())
        }
        return receipt
    }

    @Synchronized
    fun legacy(input: InputRequest, now: Long): Pair<Long?, Refusal?> {
        refusal(null, now)?.let { log(it.wire); return null to it }
        if (queue.size >= capacity) { log(Refusal.QUEUE_FULL.wire); return null to Refusal.QUEUE_FULL }
        val seq = ++accepted
        queue.addLast(Pending(seq, input, now, null))
        return seq to null
    }

    private fun end(pending: Pending, state: CommandState, now: Long, reason: Refusal? = null) {
        if (state == CommandState.REJECTED || state == CommandState.EXPIRED) log(reason?.wire ?: state.name.lowercase())
        pending.command?.let { command -> records[command.commandId]?.let {
            it.state = state
            it.reason = reason
            if (state == CommandState.APPLIED) it.appliedAtMs = now else it.endedAtMs = now
        } }
        val refused = if (state == CommandState.APPLIED) applied.refused else (applied.refused + pending.seq).takeLast(64)
        applied = Applied(pending.seq, now, refused, pending.received)
    }

    private fun revoke(now: Long) {
        while (queue.isNotEmpty()) end(queue.removeFirst(), CommandState.REVOKED, now)
        releasePending = true
    }

    /** Callbacks run under the session lock; heldKeys may expire holds and release their keys. */
    @Synchronized
    fun tick(now: Long, releaseKeys: () -> Unit, apply: (InputRequest) -> Boolean, heldKeys: () -> List<String>) {
        if (grant?.let { now >= it.lease.expiresAtMs } == true) {
            log(Refusal.LEASE_EXPIRED.wire)
            revoke(now)
            grant = null
        }
        if (releasePending) {
            releaseKeys()
            lastReleaseAtMs = now
            releasePending = false
        }
        while (queue.isNotEmpty()) {
            val pending = queue.removeFirst()
            val command = pending.command
            when {
                command != null && (command.session != grant?.session || command.generation != generation) -> end(pending, CommandState.REVOKED, now)
                command != null && command.deadlineMs <= now -> end(pending, CommandState.EXPIRED, now, Refusal.EXPIRED)
                apply(pending.input) -> {
                    if (pending.input.releaseAll) lastReleaseAtMs = now
                    end(pending, CommandState.APPLIED, now)
                }
                else -> end(pending, CommandState.REJECTED, now, Refusal.STALE_SCREEN)
            }
        }
        val currentKeys = heldKeys()
        if (held.isNotEmpty() && currentKeys.isEmpty()) lastReleaseAtMs = now
        held = currentKeys
    }

    @Synchronized
    fun status(now: Long): Map<String, Any?> = mapOf(
        "session" to grant?.session, "generation" to generation, "lease" to grant?.lease,
        "boot" to boot, "nowMs" to now, "commands" to records.values.map { it.copy() },
        "heldKeys" to held, "lastReleaseAtMs" to lastReleaseAtMs,
    )
}
