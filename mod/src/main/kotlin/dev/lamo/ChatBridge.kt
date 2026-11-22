package dev.lamo

import com.google.gson.GsonBuilder
import java.net.HttpURLConnection.HTTP_CONFLICT
import java.net.HttpURLConnection.HTTP_GATEWAY_TIMEOUT
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import net.minecraft.client.Minecraft

/**
 * The glue between the game's chat and the bridge: [ChatListenerMixin] and [ChatComponentMixin] feed [buffer] at the moment the client receives a message,
 * before anything is drawn, and `/chat` reads and sends through [sends]. The pure parts are [ChatBuffer] and [ChatSends].
 */
object ChatBridge {
    /** Names this client process. A new boot restarts the sequence numbers at 1. */
    val boot: String = "mod-" + UUID.randomUUID().toString().take(8)

    val buffer = ChatBuffer(boot)
    val sends = ChatSends(::transmitOnClientThread)

    private val wire = GsonBuilder().serializeNulls().create()
    private const val SEND_WAIT_MS = 2000L

    /** The chat types of vanilla's `/msg`: what the recipient gets, and what the sender gets back. */
    private const val WHISPER_IN = "msg_command_incoming"
    private const val WHISPER_OUT = "msg_command_outgoing"

    private const val PENDING = 0
    private const val RUNNING = 1
    private const val CANCELLED = 2

    private class PlayerMessage(val sender: UUID, val name: String, val text: String, val chatType: String, val target: String?)

    /** The player message the client is showing now. Set and read on the client thread only. */
    private var showing: PlayerMessage? = null

    @JvmStatic
    fun playerMessageStarted(sender: UUID, name: String, text: String, chatType: String, target: String?) {
        showing = PlayerMessage(sender, name, text, chatType, target)
    }

    @JvmStatic
    fun playerMessageEnded() {
        showing = null
    }

    /**
     * The chat shows a message: the player message being shown, if the text shown holds its content, otherwise a system message. A player message whose
     * handling threw never reaches [playerMessageEnded], so the text check keeps it from naming the next system message.
     */
    @JvmStatic
    fun displayed(text: String) {
        val player = showing
        showing = null
        if (player == null || !text.contains(player.text)) {
            buffer.add(null, false, text)
            return
        }
        val own = player.sender == Minecraft.getInstance().player?.uuid
        if (player.chatType == WHISPER_IN || player.chatType == WHISPER_OUT) {
            val to = player.target ?: Minecraft.getInstance().player?.gameProfile?.name().orEmpty()
            GameEventCapture.buffer.add(GameEvents.whisper(player.name, to, player.text, own))
        } else buffer.add(player.name, own, player.text)
    }

    fun readJson(after: Long): String {
        val read = buffer.read(after)
        val events = read.events.map { mapOf("seq" to it.seq, "sender" to it.sender, "own" to it.own, "text" to it.text) }
        return wire.toJson(mapOf("boot" to read.boot, "oldest" to read.oldest, "newest" to read.newest, "events" to events))
    }

    /**
     * Sends [text] as the player's chat message on the client thread, with no chat screen. A send the client thread has not started when the wait ends is
     * cancelled, so a retry of the same request cannot send twice.
     */
    private fun transmitOnClientThread(text: String) {
        val minecraft = Minecraft.getInstance()
        val state = AtomicInteger(PENDING)
        val done = CompletableFuture<Unit>()
        minecraft.execute {
            if (!state.compareAndSet(PENDING, RUNNING)) return@execute
            val connection = minecraft.player?.connection
            if (connection == null) {
                done.completeExceptionally(ChatUnavailable(HTTP_CONFLICT, "Not in a world"))
                return@execute
            }
            try {
                if (WhisperCommand.matches(text)) connection.sendCommand(text.substring(1)) else connection.sendChat(text)
                done.complete(Unit)
            } catch (@Suppress("TooGenericExceptionCaught") e: RuntimeException) { // handed to the waiting HTTP thread, which rethrows it
                done.completeExceptionally(e)
            }
        }
        try {
            done.get(SEND_WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (expected: TimeoutException) {
            if (state.compareAndSet(PENDING, CANCELLED)) throw ChatUnavailable(HTTP_GATEWAY_TIMEOUT, "The client did not take the message in time")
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
