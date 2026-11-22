package dev.lamo

import java.net.InetAddress
import java.net.UnknownHostException

/** Set of IP networks a client address must belong to. Entries are "ip" or "ip/prefix". */
internal class SourceAllowlist private constructor(private val nets: List<Net>) {
    private class Net(val address: ByteArray, val prefix: Int) {
        fun contains(other: ByteArray): Boolean {
            if (other.size != address.size) return false
            return (0 until prefix step Byte.SIZE_BITS).all { bit ->
                val mask = 0xFF shl maxOf(0, Byte.SIZE_BITS - (prefix - bit)) and 0xFF
                address[bit / Byte.SIZE_BITS].toInt() and mask == other[bit / Byte.SIZE_BITS].toInt() and mask
            }
        }
    }

    fun allows(source: InetAddress): Boolean {
        val bytes = source.address
        return nets.any { it.contains(bytes) }
    }

    companion object {
        val LOOPBACK_ONLY = listOf("127.0.0.0/8", "::1")
        private val ADDRESS_CHARS = Regex("[0-9A-Fa-f:.]+")

        /** A null list means the config had no allowlist: loopback only. Throws IllegalArgumentException on a bad entry. */
        fun parse(entries: List<String>?): SourceAllowlist = SourceAllowlist((entries ?: LOOPBACK_ONLY).map(::net))

        private fun net(entry: String): Net {
            val parts = entry.trim { it <= ' ' }.split("/", limit = 2)
            require(parts[0].matches(ADDRESS_CHARS)) { "Bad allow entry: $entry" }
            val address =
                try {
                    InetAddress.getByName(parts[0]).address
                } catch (e: UnknownHostException) {
                    throw IllegalArgumentException("Bad allow entry: $entry", e)
                }
            val prefix =
                if (parts.size == 2) parts[1].toIntOrNull() ?: throw IllegalArgumentException("Bad allow entry: $entry") else address.size * Byte.SIZE_BITS
            require(prefix in 0..address.size * Byte.SIZE_BITS) { "Bad prefix: $entry" }
            return Net(address, prefix)
        }
    }
}
