package dev.lamo

import net.minecraft.client.Minecraft
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket
import net.minecraft.util.Mth
import net.minecraft.world.entity.Entity

/** One thing the client noticed that is not chat or a caption: its kind, and the fields of that kind. [wire] is what GET /game-events may say of it. */
class GameEventRow(val seq: Long, val kind: String, val fields: Map<String, Any>) {
    fun wire(): Map<String, Any> = mapOf("seq" to seq, "kind" to kind) + fields
}

/** What a read of the buffer returns, as for chat ([ChatRead]): the events after the cursor, and [oldest] and [newest] to tell whether some were dropped. */
class GameEventRead(val boot: String, val oldest: Long, val newest: Long, val events: List<GameEventRow>) {
    fun wire(): Map<String, Any> = mapOf("boot" to boot, "oldest" to oldest, "newest" to newest, "events" to events.map { it.wire() })
}

/**
 * The words a hit is called, a closed set (ADR-0030, hurt causes). The player sees the hit, the red tilt of the screen and the subtitles; these words say which
 * kind it was and nothing more: not the damage type's own name, not coordinates, not who shot an arrow out of view.
 */
enum class HurtCause(val wire: String) {
    MELEE("melee"),
    PROJECTILE("projectile"),
    EXPLOSION("explosion"),
    FALL("fall"),
    FIRE("fire"),
    LAVA("lava"),
    DROWNING("drowning"),
    STARVATION("starvation"),
    SUFFOCATION("suffocation"),
    THORNS("thorns"),
    MAGIC("magic"),
    LIGHTNING("lightning"),
    FREEZING("freezing"),
    VOID("void"),
    FALLING_BLOCK("falling_block"),
    OTHER("other");

    companion object {
        private val BY_DAMAGE_TYPE =
            mapOf(
                "mob_attack" to MELEE,
                "mob_attack_no_aggro" to MELEE,
                "player_attack" to MELEE,
                "sting" to MELEE,
                "mace_smash" to MELEE,
                "arrow" to PROJECTILE,
                "trident" to PROJECTILE,
                "mob_projectile" to PROJECTILE,
                "fireball" to PROJECTILE,
                "unattributed_fireball" to PROJECTILE,
                "wither_skull" to PROJECTILE,
                "spit" to PROJECTILE,
                "thrown" to PROJECTILE,
                "wind_charge" to PROJECTILE,
                "explosion" to EXPLOSION,
                "player_explosion" to EXPLOSION,
                "bad_respawn_point" to EXPLOSION,
                "fall" to FALL,
                "fly_into_wall" to FALL,
                "ender_pearl" to FALL,
                "stalagmite" to FALL,
                "in_fire" to FIRE,
                "on_fire" to FIRE,
                "campfire" to FIRE,
                "hot_floor" to FIRE,
                "lava" to LAVA,
                "drown" to DROWNING,
                "starve" to STARVATION,
                "in_wall" to SUFFOCATION,
                "cramming" to SUFFOCATION,
                "cactus" to THORNS,
                "sweet_berry_bush" to THORNS,
                "thorns" to THORNS,
                "magic" to MAGIC,
                "indirect_magic" to MAGIC,
                "wither" to MAGIC,
                "dragon_breath" to MAGIC,
                "sonic_boom" to MAGIC,
                "lightning_bolt" to LIGHTNING,
                "freeze" to FREEZING,
                "out_of_world" to VOID,
                "outside_border" to VOID,
                "falling_block" to FALLING_BLOCK,
                "falling_anvil" to FALLING_BLOCK,
                "falling_stalactite" to FALLING_BLOCK,
            )

        /** The cause of a hit by the damage type with registry id [damageType] (without its namespace): [OTHER] for one this does not know. */
        fun of(damageType: String): HurtCause = BY_DAMAGE_TYPE[damageType] ?: OTHER
    }
}

/** What hit the player, when the frame showed it: its game id, its distance in whole blocks up to [Sight.NEAR], and the third of the screen it was in. */
class HurtAttacker(val kind: String, val blocks: Int?, val side: String) {
    init {
        require(Sight.isName(kind)) { "not a game id: $kind" }
        require(blocks == null || blocks in 1..Sight.NEAR) { "a distance is whole blocks from 1 to ${Sight.NEAR}: $blocks" }
        require(side in SIDES) { "not a side: $side" }
    }

    fun wire(): Map<String, Any> = buildMap {
        put("kind", kind)
        blocks?.let { put("blocks", it) }
        put("side", side)
    }

    companion object {
        val SIDES = setOf("left", "ahead", "right")
        private const val THIRD = 1.0 / 3

        /** The side of a box that spans [left] to [right] of the frame's width, in thirds. */
        fun sideOf(left: Double, right: Double): String {
            val centre = (left + right) / 2
            return if (centre < THIRD) "left" else if (centre > 2 * THIRD) "right" else "ahead"
        }
    }
}

/** The events GET /game-events may say: the whole allow-list, each built here and nowhere else. */
object GameEvents {
    /** The longest text of a disconnect reason. */
    const val MAX_REASON = 160

    fun hurt(cause: HurtCause, amount: Int, attacker: HurtAttacker?): Pair<String, Map<String, Any>> {
        require(amount >= 0) { "damage is not negative" }
        return "hurt" to
            buildMap {
                put("cause", cause.wire)
                put("amount", amount)
                attacker?.let { put("attacker", it.wire()) }
            }
    }

    fun whisper(from: String, to: String, text: String, own: Boolean): Pair<String, Map<String, Any>> =
        "whisper" to mapOf("from" to from, "to" to to, "text" to ChatBuffer.clip(text), "own" to own)

    /** [rejoining] says whether the client will try to rejoin by itself. */
    fun disconnected(reason: String, rejoining: Boolean): Pair<String, Map<String, Any>> =
        "disconnected" to mapOf("reason" to ChatBuffer.clip(reason, MAX_REASON), "rejoining" to rejoining)

    fun reconnected(attempts: Int): Pair<String, Map<String, Any>> {
        require(attempts >= 1) { "a reconnect took at least one attempt" }
        return "reconnected" to mapOf("attempts" to attempts)
    }
}

/**
 * The game events of this boot, in the order they happened, numbered from 1: the newest [capacity] are kept and a read removes nothing, as for chat
 * ([ChatBuffer]). Numbers restart at 1 with a new [boot].
 */
class GameEventBuffer(val boot: String, private val capacity: Int = DEFAULT_CAPACITY) {
    init {
        require(capacity > 0) { "capacity must be positive" }
    }

    private val held = ArrayDeque<GameEventRow>()
    private var newest = 0L

    @Synchronized
    fun add(event: Pair<String, Map<String, Any>>): GameEventRow {
        val row = GameEventRow(++newest, event.first, event.second)
        held.addLast(row)
        if (held.size > capacity) held.removeFirst()
        return row
    }

    @Synchronized
    fun read(after: Long): GameEventRead {
        require(after >= 0) { "after must not be negative" }
        return GameEventRead(boot, held.firstOrNull()?.seq ?: (newest + 1), newest, held.filter { it.seq > after })
    }

    companion object {
        const val DEFAULT_CAPACITY = 128
    }
}

/** A hit the server announced: its cause and what showed it, before the health that it took is known. */
class AnnouncedHit(val cause: HurtCause, val attacker: HurtAttacker?)

/**
 * Pairs the hits the server announces (`damage_event`) with the fall in health that follows. The server sends the health a moment after the hit, in the same
 * tick or one of the next, so a hit waits up to [WAIT_TICKS] client ticks for the health to fall; one that took no health in that time is dropped. Hits that
 * wait together share the fall of the tick it shows in, and the oldest is reported with it. Client thread only.
 */
class HurtTracker {
    private class Waiting(val hit: AnnouncedHit, var ticksLeft: Int)

    private val waiting = ArrayList<Waiting>()
    private var last: Int? = null

    fun announced(hit: AnnouncedHit) {
        waiting.add(Waiting(hit, WAIT_TICKS))
    }

    /** One client tick at which the player's health is [health] (null with no player): the hit that took health now, with the amount, if there is one. */
    fun tick(health: Int?): Pair<AnnouncedHit, Int>? {
        val before = last
        last = health
        if (health == null) {
            waiting.clear()
            return null
        }
        val fall = if (before == null) 0 else before - health
        return when {
            waiting.isEmpty() -> null
            fall > 0 -> (waiting.first().hit to fall).also { waiting.clear() }
            else -> {
                waiting.removeAll { --it.ticksLeft <= 0 }
                null
            }
        }
    }

    companion object {
        const val WAIT_TICKS = 10
    }
}

/**
 * What the client noticed that is not chat or a caption, for `GET /game-events`: the hits the player took, whispers, and the loss and return of the connection.
 * Every event is built by [GameEvents], so nothing else can be said.
 */
internal object GameEventCapture {
    val buffer = GameEventBuffer(ChatBridge.boot)

    private val tracker = HurtTracker()

    /** How recent the entities read must be for an attacker to count as in view. */
    private const val IN_VIEW_NS = 1_000_000_000L

    /** Client thread: the server told the client that [packet]'s entity was hurt. Only hits the player took are kept. */
    fun hit(mc: Minecraft, packet: ClientboundDamageEventPacket) {
        val player = mc.player ?: return
        val level = mc.level ?: return
        if (packet.entityId() != player.id) return
        val type = packet.sourceType().unwrapKey().map { it.identifier().path }.orElse("")
        val source = packet.getSource(level)
        val attacker = (source.entity ?: source.directEntity)?.let { inView(it) }
        tracker.announced(AnnouncedHit(HurtCause.of(type), attacker))
    }

    /** Client thread, each tick: reports the hit whose health has fallen by now. */
    fun tick(mc: Minecraft) {
        val (hit, amount) = tracker.tick(mc.player?.let { Mth.ceil(it.health) }) ?: return
        buffer.add(GameEvents.hurt(hit.cause, amount, hit.attacker))
    }

    /**
     * The attacker as the player was shown it: only an entity the entities read held in a frame of the last second, with the box and distance that frame gave
     * it.
     */
    private fun inView(entity: Entity): HurtAttacker? {
        val read = Lamo.entitiesInView.kept.lastOrNull() ?: return null
        if (System.nanoTime() - read.computedAt > IN_VIEW_NS) return null
        val seen = read.report.entities.firstOrNull { it.tag == entity.id } ?: return null
        return HurtAttacker(seen.kind, seen.blocks, HurtAttacker.sideOf(seen.box.left, seen.box.right))
    }
}
