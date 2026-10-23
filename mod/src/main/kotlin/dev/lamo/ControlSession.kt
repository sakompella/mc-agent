package dev.lamo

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
    data class Receipt(val commandId: String, val boot: String, val duplicate: Boolean, val nowMs: Long,
                       val result: String, val seq: Long? = null, val reason: String? = null)
    data class Record(val receipt: Receipt, var state: String, var reason: String? = null,
                      var appliedAtMs: Long? = null, var endedAtMs: Long? = null)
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
    @Volatile var applied = InputLedger.Applied(0, 0)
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
    private fun refusal(session: String?, now: Long): String? {
        val live = grant ?: return if (session == null) null else "no-session"
        if (session == null) return "no-session"
        if (session != live.session) return "foreign-session"
        if (now >= live.lease.expiresAtMs) return "lease-expired"
        return null
    }

    @Synchronized
    fun renew(session: String, leaseId: String, now: Long, leaseMs: Long = 1000): Map<String, Any> {
        require(leaseMs in 1..5000) { "leaseMs must be 1..5000" }
        val reason = refusal(session, now) ?: if (grant!!.lease.id != leaseId) "bad-request" else null
        if (reason != null) return rejected(reason, now)
        val next = grant!!.copy(lease = lease(now, leaseMs), nowMs = now)
        grant = next
        return mapOf("session" to next.session, "generation" to generation, "lease" to next.lease, "boot" to boot, "nowMs" to now)
    }

    @Synchronized
    fun stop(session: String, now: Long): Map<String, Any> {
        refusal(session, now)?.let { return rejected(it, now) }
        generation++
        grant = grant!!.copy(generation = generation, nowMs = now)
        releasePending = true
        return mapOf("generation" to generation, "fencedAtMs" to now, "boot" to boot, "nowMs" to now)
    }

    @Synchronized
    fun release(session: String, now: Long): Map<String, Any> {
        refusal(session, now)?.let { return rejected(it, now) }
        revoke(now)
        grant = null
        return mapOf("boot" to boot, "nowMs" to now, "generation" to generation)
    }

    private fun rejected(reason: String, now: Long): Map<String, Any> {
        log(reason)
        return mapOf("result" to "rejected", "reason" to reason, "boot" to boot, "nowMs" to now)
    }

    @Synchronized
    fun admit(command: ControlCommand, now: Long): Receipt {
        var reason = refusal(command.session, now)
        if (reason == null && command.generation != generation) reason = "stale-generation"
        if (reason == null) receipts[command.commandId]?.let { return it.copy(duplicate = true) }
        if (reason == null) reason = when {
            command.sequence <= lastSequence -> "bad-sequence"
            command.deadlineMs <= now -> "expired"
            queue.size >= capacity -> "queue-full"
            else -> null
        }
        val receipt = if (reason == null) {
            lastSequence = command.sequence
            val seq = ++accepted
            queue.addLast(Pending(seq, command.input, now, command))
            Receipt(command.commandId, boot, false, now, "admitted", seq)
        } else {
            log(reason)
            Receipt(command.commandId, boot, false, now, "rejected", reason = reason)
        }
        // Only this session's commands belong to its retry history.
        if (grant?.session == command.session && command.generation == generation) {
            receipts.putIfAbsent(command.commandId, receipt)
            records[command.commandId] = Record(receipt, if (reason == null) "queued" else "rejected", reason, endedAtMs = now.takeIf { reason != null })
            while (records.size > 256) records.remove(records.keys.first())
        }
        return receipt
    }

    @Synchronized
    fun legacy(input: InputRequest, now: Long): Pair<Long?, String?> {
        refusal(null, now)?.let { log(it); return null to it }
        if (queue.size >= capacity) return null to "queue-full"
        val seq = ++accepted
        queue.addLast(Pending(seq, input, now, null))
        return seq to null
    }

    private fun end(pending: Pending, state: String, now: Long, reason: String? = null) {
        if (state == "rejected" || state == "expired") log(reason ?: state)
        pending.command?.let { command -> records[command.commandId]?.let {
            it.state = state
            it.reason = reason
            if (state == "applied") it.appliedAtMs = now else it.endedAtMs = now
        } }
        val refused = if (state == "applied") applied.refused else (applied.refused + pending.seq).takeLast(InputLedger.MAX_REFUSED)
        applied = InputLedger.Applied(pending.seq, now, refused, pending.received)
    }

    private fun revoke(now: Long) {
        while (queue.isNotEmpty()) end(queue.removeFirst(), "revoked", now)
        releasePending = true
    }

    @Synchronized
    fun tick(now: Long, releaseKeys: () -> Unit, apply: (InputRequest) -> Boolean, heldKeys: () -> List<String>) {
        if (grant?.let { now >= it.lease.expiresAtMs } == true) {
            log("lease-expired")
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
                command != null && (command.session != grant?.session || command.generation != generation) -> end(pending, "revoked", now)
                command != null && command.deadlineMs <= now -> end(pending, "expired", now, "expired")
                apply(pending.input) -> {
                    if (pending.input.releaseAll) lastReleaseAtMs = now
                    end(pending, "applied", now)
                }
                else -> end(pending, "rejected", now, "stale-screen")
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
