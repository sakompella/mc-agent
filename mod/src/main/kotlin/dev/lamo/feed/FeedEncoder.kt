package dev.lamo.feed

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream

/** Encodes [FeedMessage]s as wire format v1: `u32 length`, `u8 type`, body. All integers are big-endian. */
internal object FeedEncoder {
    fun encode(message: FeedMessage): ByteArray {
        val body = ByteArrayOutputStream(if (message is FeedMessage.Section) 64 + message.longs.size * 8 else 64)
        val out = DataOutputStream(body)
        out.writeByte(message.type)
        when (message) {
            is FeedMessage.Hello -> {
                out.writeShort(FeedMessage.VERSION)
                out.writeStr(message.dimension)
                out.writeInt(message.minY)
                out.writeInt(message.height)
            }
            is FeedMessage.Palette -> {
                out.writeCount(message.entries.size)
                for (e in message.entries) {
                    out.writeInt(e.id)
                    out.writeStr(e.state)
                    out.writeByte(if (e.solid) 1 else 0)
                    out.writeInt(e.rgb)
                }
            }
            is FeedMessage.Section -> {
                out.writeInt(message.cx)
                out.writeInt(message.sy)
                out.writeInt(message.cz)
                out.writeStr(message.biome)
                out.writeCount(message.ids.size)
                for (id in message.ids) out.writeInt(id)
                out.writeByte(message.bits)
                out.writeCount(message.longs.size)
                for (l in message.longs) out.writeLong(l)
            }
            is FeedMessage.Clear -> {
                out.writeInt(message.cx)
                out.writeInt(message.sy)
                out.writeInt(message.cz)
            }
            is FeedMessage.Unload -> {
                out.writeInt(message.cx)
                out.writeInt(message.cz)
            }
            is FeedMessage.EntityTypes -> {
                out.writeCount(message.names.size)
                for (n in message.names) {
                    out.writeCount(n.index)
                    out.writeStr(n.name)
                }
            }
            is FeedMessage.Entities -> {
                out.writeCount(message.entities.size)
                for (e in message.entities) {
                    out.writeInt(e.id)
                    out.writeCount(e.type)
                    out.writeFloat(e.x)
                    out.writeFloat(e.y)
                    out.writeFloat(e.z)
                    out.writeFloat(e.yaw)
                    out.writeFloat(e.pitch)
                }
            }
            is FeedMessage.Pose -> {
                out.writeDouble(message.x)
                out.writeDouble(message.y)
                out.writeDouble(message.z)
                out.writeFloat(message.yaw)
                out.writeFloat(message.pitch)
            }
            is FeedMessage.SnapshotDone -> out.writeInt(message.sections)
        }
        val bytes = body.toByteArray()
        val framed = ByteArray(4 + bytes.size)
        framed[0] = (bytes.size ushr 24).toByte()
        framed[1] = (bytes.size ushr 16).toByte()
        framed[2] = (bytes.size ushr 8).toByte()
        framed[3] = bytes.size.toByte()
        System.arraycopy(bytes, 0, framed, 4, bytes.size)
        return framed
    }

    private fun DataOutputStream.writeCount(n: Int) {
        require(n in 0..0xFFFF) { "u16 out of range: $n" }
        writeShort(n)
    }

    private fun DataOutputStream.writeStr(s: String) {
        val bytes = s.toByteArray(Charsets.UTF_8)
        writeCount(bytes.size)
        write(bytes)
    }
}
