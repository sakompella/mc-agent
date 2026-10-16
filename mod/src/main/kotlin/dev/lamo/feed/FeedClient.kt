package dev.lamo.feed

import java.io.BufferedOutputStream
import java.io.IOException
import java.net.Socket
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * One connected viewer. The client thread offers items; [serve], on the connection's own thread, encodes them and writes them as chunks of one
 * HTTP response. The queue is bounded: a viewer that falls [CAPACITY] items behind is dropped, so it never holds up the game.
 */
internal class FeedClient(private val socket: Socket, private val stats: FeedStats) : FeedSink {
    private val queue = ArrayBlockingQueue<Outgoing>(CAPACITY)

    @Volatile
    var closed = false
        private set

    val queueDepth: Int get() = queue.size

    override fun offer(item: Outgoing): Boolean = !closed && queue.offer(item)

    override fun hasRoomForSections(): Boolean = queue.remainingCapacity() > CAPACITY / 2

    fun close() {
        closed = true
        socket.close()
    }

    /** Writes the response head, then items until the client is closed or the socket fails. */
    fun serve() {
        try {
            val out = BufferedOutputStream(socket.getOutputStream(), WRITE_BUFFER_BYTES)
            out.write(RESPONSE_HEAD)
            out.flush()
            val batch = ArrayList<Outgoing>()
            while (!closed) {
                batch.add(queue.poll(POLL_MS, TimeUnit.MILLISECONDS) ?: continue)
                queue.drainTo(batch, MAX_BATCH - 1)
                for (item in batch) writeChunk(out, FeedEncoder.encode(item.toMessage()), item)
                out.flush()
                batch.clear()
            }
        } catch (e: IOException) {
            // The viewer went away.
        } finally {
            close()
        }
    }

    private fun writeChunk(out: BufferedOutputStream, frame: ByteArray, item: Outgoing) {
        out.write(Integer.toHexString(frame.size).toByteArray())
        out.write(CRLF)
        out.write(frame)
        out.write(CRLF)
        stats.bytesSent.addAndGet(frame.size.toLong())
        stats.messagesSent.incrementAndGet()
        if (item is Outgoing.Blocks || (item is Outgoing.Wire && item.message is FeedMessage.Clear)) stats.sectionsSent.incrementAndGet()
    }

    companion object {
        const val CAPACITY = 1024
        private const val MAX_BATCH = 256
        private const val POLL_MS = 100L
        private const val WRITE_BUFFER_BYTES = 64 * 1024
        private val CRLF = "\r\n".toByteArray()
        private val RESPONSE_HEAD = (
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nCache-Control: no-store\r\n" +
                "Transfer-Encoding: chunked\r\nX-Feed-Version: ${FeedMessage.VERSION}\r\nConnection: close\r\n\r\n"
            ).toByteArray()
    }
}
