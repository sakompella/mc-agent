package dev.lamo.feed

import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.InputStream

/** Reads wire format v1 as docs/VIEWER_FEED.md states it. Written from the format table, apart from [FeedEncoder], so a round trip checks both against the table. */
internal object FeedDecoder {
    /** The next frame, or null at the end of the stream. Throws [IllegalArgumentException] on a frame that does not match the format. */
    fun read(input: InputStream): FeedMessage? {
        val data = DataInputStream(input)
        val length = try {
            data.readInt()
        } catch (e: EOFException) {
            return null
        }
        require(length >= 1) { "Frame length $length" }
        val frame = ByteArray(length)
        data.readFully(frame)
        return decodeBody(frame)
    }

    /** A whole stream of frames. */
    fun readAll(bytes: ByteArray): List<FeedMessage> {
        val input = ByteArrayInputStream(bytes)
        val out = ArrayList<FeedMessage>()
        while (true) out.add(read(input) ?: return out)
    }

    /** One frame, length prefix included, with nothing after it. */
    fun decode(frame: ByteArray): FeedMessage = readAll(frame).single()

    private fun decodeBody(frame: ByteArray): FeedMessage {
        val body = ByteArrayInputStream(frame)
        val inp = DataInputStream(body)
        val message = when (val type = inp.readUnsignedByte()) {
            FeedMessage.HELLO -> {
                val version = inp.readUnsignedShort()
                require(version == FeedMessage.VERSION) { "Version $version" }
                FeedMessage.Hello(inp.string(), inp.readInt(), inp.readInt())
            }
            FeedMessage.PALETTE -> FeedMessage.Palette(List(inp.readUnsignedShort()) { PaletteEntry(inp.readInt(), inp.string(), inp.readUnsignedByte() == 1, inp.readInt()) })
            FeedMessage.SECTION -> {
                val cx = inp.readInt()
                val sy = inp.readInt()
                val cz = inp.readInt()
                val biome = inp.string()
                val ids = IntArray(inp.readUnsignedShort()) { inp.readInt() }
                val bits = inp.readUnsignedByte()
                FeedMessage.Section(cx, sy, cz, biome, ids, bits, LongArray(inp.readUnsignedShort()) { inp.readLong() })
            }
            FeedMessage.CLEAR -> FeedMessage.Clear(inp.readInt(), inp.readInt(), inp.readInt())
            FeedMessage.UNLOAD -> FeedMessage.Unload(inp.readInt(), inp.readInt())
            FeedMessage.ENTITY_TYPES -> FeedMessage.EntityTypes(List(inp.readUnsignedShort()) { EntityTypeName(inp.readUnsignedShort(), inp.string()) })
            FeedMessage.ENTITIES -> FeedMessage.Entities(
                List(inp.readUnsignedShort()) {
                    EntityRecord(inp.readInt(), inp.readUnsignedShort(), inp.readFloat(), inp.readFloat(), inp.readFloat(), inp.readFloat(), inp.readFloat())
                },
            )
            FeedMessage.POSE -> FeedMessage.Pose(inp.readDouble(), inp.readDouble(), inp.readDouble(), inp.readFloat(), inp.readFloat())
            FeedMessage.SNAPSHOT_DONE -> FeedMessage.SnapshotDone(inp.readInt())
            else -> throw IllegalArgumentException("Unknown type $type")
        }
        require(body.available() == 0) { "${body.available()} bytes left in a type ${message.type} frame" }
        return message
    }

    private fun DataInputStream.string(): String {
        val bytes = ByteArray(readUnsignedShort())
        readFully(bytes)
        return String(bytes, Charsets.UTF_8)
    }
}
