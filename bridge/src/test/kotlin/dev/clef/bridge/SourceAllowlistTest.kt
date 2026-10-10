package dev.clef.bridge

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.net.InetAddress

class SourceAllowlistTest {
    private fun SourceAllowlist.allows(ip: String) = allows(InetAddress.getByName(ip))

    @Test
    fun missingListMeansLoopbackOnly() {
        val list = SourceAllowlist.parse(null)
        assertTrue(list.allows("127.0.0.1"))
        assertTrue(list.allows("::1"))
        assertFalse(list.allows("192.0.2.10"))
    }

    @Test
    fun cidrAndSingleAddresses() {
        val list = SourceAllowlist.parse(listOf("127.0.0.0/8", "100.64.0.9", "198.51.100.0/24"))
        assertTrue(list.allows("198.51.100.10"))
        assertTrue(list.allows("198.51.100.250"))
        assertFalse(list.allows("10.111.0.1"))
        assertTrue(list.allows("100.64.0.9"))
        assertFalse(list.allows("100.64.0.10"))
        assertFalse(list.allows("::1"))
    }

    @Test
    fun oddPrefixLengths() {
        val list = SourceAllowlist.parse(listOf("192.168.4.0/22"))
        assertTrue(list.allows("192.168.7.255"))
        assertFalse(list.allows("192.168.8.0"))
        assertTrue(SourceAllowlist.parse(listOf("0.0.0.0/0")).allows("8.8.8.8"))
    }

    @Test
    fun emptyListAllowsNobody() {
        assertFalse(SourceAllowlist.parse(emptyList()).allows("127.0.0.1"))
    }

    @Test
    fun badEntriesAreRejected() {
        for (bad in listOf("", "example.com", "10.0.0.0/33", "10.0.0.0/x", "300.1.1.1")) {
            assertThrows<IllegalArgumentException>(bad) { SourceAllowlist.parse(listOf(bad)) }
        }
    }
}
