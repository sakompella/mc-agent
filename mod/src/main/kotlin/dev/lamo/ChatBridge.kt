package dev.lamo

import com.google.gson.GsonBuilder
import net.minecraft.client.Minecraft
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

/**
 * The glue between the game's chat and the bridge: [ChatListenerMixin] and [ChatComponentMixin] feed [buffer] at the moment the client
 * receives a message, before anything is drawn, and `/chat` reads and sends through [sends]. The pure parts are [ChatBuffer] and
 * [ChatSends].
 */
object ChatBridge {
    /** Names this client process. A new boot restarts the sequence numbers at 1. */
    val boot: String = "mod-" + UUID.randomUUID().toString().take(8)

    val buffer = ChatBuffer(boot)
    val sends = ChatSends(::transmitOnClientThread)

    private val wire = GsonBuilder().serializeNulls().create()
    private const val SEND_WAIT_MS = 2000L

    private class PlayerMessage(val sender: UUID, val name: String, val text: String)

    /** The player message the client is showing now. Set and read on the client thread only. */
    private var showing: PlayerMessage? = null

    @JvmStatic
    fun playerMessageStarted(sender: UUID, name: String, text: String) {
        showing = PlayerMessage(sender, name, text)
    }

    @JvmStatic
    fun playerMessageEnded() {
        showing = null
    }

    /**
     * The chat shows a message: the player message being shown, if the text shown holds its content, otherwise a system message. A
     * player message whose handling threw never reaches [playerMessageEnded], so the text check keeps it from naming the next system message.
     */
    @JvmStatic
    fun displayed(text: String) {
        val player = showing
        showing = null
        if (player == null || !text.contains(player.text)) {
            buffer.add(null, false, text)
            return
        }
        buffer.add(player.name, player.sender == Minecraft.getInstance().player?.uuid, player.text)
    }

    fun readJson(after: Long): String {
        val read = buffer.read(after)
        val events = read.events.map { mapOf("seq" to it.seq, "sender" to it.sender, "own" to it.own, "text" to it.text) }
        return wire.toJson(mapOf("boot" to read.boot, "oldest" to read.oldest, "newest" to read.newest, "events" to events))
    }

    private const val PENDING = 0
    private const val RUNNING = 1
    private const val CANCELLED = 2

    /**
     * Sends [text] as the player's chat message on the client thread, with no chat screen. A send the client thread has not started when
     * the wait ends is cancelled, so a retry of the same request cannot send twice.
     */
    private fun transmitOnClientThread(text: String) {
        val minecraft = Minecraft.getInstance()
        val state = AtomicInteger(PENDING)
        val done = CompletableFuture<Unit>()
        minecraft.execute {
            if (!state.compareAndSet(PENDING, RUNNING)) return@execute
            val connection = minecraft.player?.connection
            if (connection == null) {
                done.completeExceptionally(ChatUnavailable(409, "Not in a world"))
                return@execute
            }
            try {
                connection.sendChat(text)
                done.complete(Unit)
            } catch (e: RuntimeException) {
                done.completeExceptionally(e)
            }
        }
        try {
            done.get(SEND_WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (e: TimeoutException) {
            if (state.compareAndSet(PENDING, CANCELLED)) throw ChatUnavailable(504, "The client did not take the message in time")
            finish(done)
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        }
    }

    /** Waits for a send the client thread has already started. */
    private fun finish(done: CompletableFuture<Unit>) {
        try {
            done.get()
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        }
    }
}
