package dev.lamo

import net.minecraft.client.Minecraft
import net.minecraft.client.gui.screens.ConnectScreen
import net.minecraft.client.gui.screens.DisconnectedScreen
import net.minecraft.client.gui.screens.TitleScreen
import net.minecraft.client.multiplayer.ServerData
import net.minecraft.client.multiplayer.resolver.ServerAddress

/**
 * How long the hidden client waits before each attempt to rejoin after the connection was lost, in seconds: the last one repeats, up to [MAX_ATTEMPTS] in a
 * row.
 */
internal object ReconnectPlan {
    val DELAYS_S = listOf(5L, 10L, 20L, 40L, 60L)
    const val MAX_ATTEMPTS = 8

    /** The wait before attempt [attempt] (1 is the first), or null when there are no more attempts. */
    fun delayS(attempt: Int): Long? = if (attempt in 1..MAX_ATTEMPTS) DELAYS_S[minOf(attempt, DELAYS_S.size) - 1] else null
}

/**
 * Rejoins the server the hidden client was on when the connection ends without the player leaving: a kick, a timeout, a restart of the server. It waits, joins
 * again as [ReconnectPlan] says, and reports `disconnected` when the connection ended and `reconnected` when the world is back. A client that is not hidden is
 * a person's, who rejoins by hand. Client thread only.
 */
internal object Reconnector {
    private sealed interface Phase {
        object Idle : Phase

        class Waiting(val server: ServerData, val attempt: Int, val at: Long) : Phase

        class Connecting(val server: ServerData, val attempt: Int) : Phase
    }

    private var phase: Phase = Phase.Idle

    /** The connection to [server] ended for [reason] while the player was in the world. */
    fun lost(mc: Minecraft, server: ServerData?, reason: String, now: Long) {
        if (phase != Phase.Idle) return
        val rejoin = HiddenMode.enabled() && server != null && !mc.isLocalServer
        GameEventCapture.buffer.add(GameEvents.disconnected(reason, rejoin))
        if (rejoin) phase = Phase.Waiting(server, 1, now + checkNotNull(ReconnectPlan.delayS(1)) * MS_PER_SECOND)
    }

    fun tick(mc: Minecraft, now: Long) {
        when (val current = phase) {
            Phase.Idle -> Unit
            is Phase.Waiting -> {
                if (now < current.at || mc.level != null) return
                phase = Phase.Connecting(current.server, current.attempt)
                ConnectScreen.startConnecting(TitleScreen(), mc, ServerAddress.parseString(current.server.ip), current.server, false, null)
            }
            is Phase.Connecting -> {
                if (mc.level != null && mc.player != null) {
                    GameEventCapture.buffer.add(GameEvents.reconnected(current.attempt))
                    phase = Phase.Idle
                } else if (mc.screen is DisconnectedScreen) {
                    val next = current.attempt + 1
                    val delay = ReconnectPlan.delayS(next)
                    if (delay == null) {
                        Lamo.LOG.warn("Gave up rejoining after {} attempts", current.attempt)
                        phase = Phase.Idle
                    } else phase = Phase.Waiting(current.server, next, now + delay * MS_PER_SECOND)
                }
            }
        }
    }
}
