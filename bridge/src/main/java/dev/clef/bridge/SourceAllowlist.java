package dev.clef.bridge;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.List;

/** Set of IP networks a client address must belong to. Entries are "ip" or "ip/prefix". */
final class SourceAllowlist {
 static final List<String> LOOPBACK_ONLY = List.of("127.0.0.0/8", "::1");
 private record Net(byte[] address, int prefix) {
  boolean contains(byte[] other) {
   if (other.length != address.length) return false;
   for (int bit = 0; bit < prefix; bit += 8) {
    int mask = 0xFF << Math.max(0, 8 - (prefix - bit)) & 0xFF;
    if ((address[bit / 8] & mask) != (other[bit / 8] & mask)) return false;
   }
   return true;
  }
 }
 private final List<Net> nets;
 private SourceAllowlist(List<Net> nets) { this.nets = nets; }

 /** A null list means the config had no allowlist: loopback only. Throws IllegalArgumentException on a bad entry. */
 static SourceAllowlist parse(List<String> entries) {
  return new SourceAllowlist((entries == null ? LOOPBACK_ONLY : entries).stream().map(SourceAllowlist::net).toList());
 }
 private static Net net(String entry) {
  String[] parts = entry.trim().split("/", 2);
  try {
   if (parts[0].isEmpty() || !parts[0].matches("[0-9A-Fa-f:.]+")) throw new IllegalArgumentException("Bad allow entry: " + entry);
   byte[] address = InetAddress.getByName(parts[0]).getAddress();
   int prefix = parts.length == 2 ? Integer.parseInt(parts[1]) : address.length * 8;
   if (prefix < 0 || prefix > address.length * 8) throw new IllegalArgumentException("Bad prefix: " + entry);
   return new Net(address, prefix);
  } catch (UnknownHostException | NumberFormatException e) { throw new IllegalArgumentException("Bad allow entry: " + entry); }
 }
 boolean allows(InetAddress source) {
  byte[] bytes = source.getAddress();
  return nets.stream().anyMatch(n -> n.contains(bytes));
 }
}
