package dev.lamo.feed

import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.io.ByteArrayOutputStream

class FeedCodecTest {
    private fun assertSameMessage(expected: FeedMessage, actual: FeedMessage) {
        if (expected is FeedMessage.Section && actual is FeedMessage.Section) {
            assertEquals(listOf(expected.cx, expected.sy, expected.cz, expected.biome, expected.bits), listOf(actual.cx, actual.sy, actual.cz, actual.biome, actual.bits))
            assertArrayEquals(expected.ids, actual.ids)
            assertArrayEquals(expected.longs, actual.longs)
        } else {
            assertEquals(expected, actual)
        }
    }

    @HegelTest
    fun everyMessageSurvivesTheWire(tc: TestCase) {
        val message = tc.draw(FeedGenerators.message)
        assertSameMessage(message, FeedDecoder.decode(FeedEncoder.encode(message)))
    }

    @HegelTest
    fun theLengthPrefixCountsTheBytesAfterIt(tc: TestCase) {
        val frame = FeedEncoder.encode(tc.draw(FeedGenerators.message))
        val length = frame.take(4).fold(0) { n, b -> (n shl 8) or (b.toInt() and 0xFF) }
        assertEquals(frame.size - 4, length)
    }

    @HegelTest
    fun framesConcatenateIntoOneStream(tc: TestCase) {
        val messages = tc.draw(dev.hegel.Generators.lists(FeedGenerators.message).maxSize(12))
        val stream = ByteArrayOutputStream().also { out -> messages.forEach { out.write(FeedEncoder.encode(it)) } }.toByteArray()
        val read = FeedDecoder.readAll(stream)
        assertEquals(messages.size, read.size)
        messages.zip(read).forEach { (expected, actual) -> assertSameMessage(expected, actual) }
    }

    @Test
    fun aHelloFrameIsExactlyTheDocumentedBytes() {
        val frame = FeedEncoder.encode(FeedMessage.Hello("minecraft:overworld", -64, 384))
        val expected = byteArrayOf(0, 0, 0, 32, 1, 0, 1, 0, 19) + "minecraft:overworld".toByteArray() + byteArrayOf(-1, -1, -1, -64, 0, 0, 1, -128)
        assertArrayEquals(expected, frame)
    }

    @Test
    fun aPoseFrameIsExactlyTheDocumentedBytes() {
        val frame = FeedEncoder.encode(FeedMessage.Pose(1.0, 2.0, 3.0, 90f, -45f))
        assertEquals(4 + 1 + 3 * 8 + 2 * 4, frame.size)
        assertEquals(8, frame[4].toInt())
        assertEquals(0x3FF0_0000, java.nio.ByteBuffer.wrap(frame, 5, 4).int)
    }

    @Test
    fun aStringOverU16BytesIsRefused() {
        assertThrows<IllegalArgumentException> { FeedEncoder.encode(FeedMessage.Hello("x".repeat(0x10000), 0, 0)) }
    }

    @Test
    fun theDecoderRejectsFramesThatDoNotMatchTheFormat() {
        val unknownType = byteArrayOf(0, 0, 0, 1, 99)
        val trailingByte = FeedEncoder.encode(FeedMessage.Unload(1, 2)).let { it + 0 }.also { it[3] = (it[3] + 1).toByte() }
        val otherVersion = FeedEncoder.encode(FeedMessage.Hello("d", 0, 0)).also { it[6] = 2 }
        for (frame in listOf(unknownType, trailingByte, otherVersion)) assertThrows<IllegalArgumentException> { FeedDecoder.decode(frame) }
        assertTrue(FeedDecoder.readAll(ByteArray(0)).isEmpty())
    }
}
