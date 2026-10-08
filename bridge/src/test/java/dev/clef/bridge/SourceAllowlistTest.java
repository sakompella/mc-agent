package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.*;

import java.net.InetAddress;
import java.util.List;
import org.junit.jupiter.api.Test;

class SourceAllowlistTest {
    private static boolean allows(SourceAllowlist list, String ip) throws Exception {
        return list.allows(InetAddress.getByName(ip));
    }

    @Test
    void missingListMeansLoopbackOnly() throws Exception {
        var list = SourceAllowlist.parse(null);
        assertTrue(allows(list, "127.0.0.1"));
        assertTrue(allows(list, "::1"));
        assertFalse(allows(list, "192.0.2.10"));
    }

    @Test
    void cidrAndSingleAddresses() throws Exception {
        var list = SourceAllowlist.parse(List.of("127.0.0.0/8", "100.64.0.9", "198.51.100.0/24"));
        assertTrue(allows(list, "198.51.100.10"));
        assertTrue(allows(list, "198.51.100.250"));
        assertFalse(allows(list, "10.111.0.1"));
        assertTrue(allows(list, "100.64.0.9"));
        assertFalse(allows(list, "100.64.0.10"));
        assertFalse(allows(list, "::1"));
    }

    @Test
    void oddPrefixLengths() throws Exception {
        var list = SourceAllowlist.parse(List.of("192.168.4.0/22"));
        assertTrue(allows(list, "192.168.7.255"));
        assertFalse(allows(list, "192.168.8.0"));
        assertTrue(allows(SourceAllowlist.parse(List.of("0.0.0.0/0")), "8.8.8.8"));
    }

    @Test
    void emptyListAllowsNobody() throws Exception {
        assertFalse(allows(SourceAllowlist.parse(List.of()), "127.0.0.1"));
    }

    @Test
    void badEntriesAreRejected() {
        for (String bad : List.of("", "example.com", "10.0.0.0/33", "10.0.0.0/x", "300.1.1.1"))
            assertThrows(IllegalArgumentException.class, () -> SourceAllowlist.parse(List.of(bad)), bad);
    }
}
