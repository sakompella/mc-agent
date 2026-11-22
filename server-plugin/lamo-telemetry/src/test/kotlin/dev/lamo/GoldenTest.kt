package dev.lamo

import io.papermc.paper.chat.ChatRenderer
import io.papermc.paper.event.player.AsyncChatEvent
import java.math.BigInteger
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import java.util.logging.Logger
import net.kyori.adventure.chat.SignedMessage
import net.kyori.adventure.text.Component
import org.bukkit.GameMode
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.block.BlockState
import org.bukkit.command.Command
import org.bukkit.command.CommandSender
import org.bukkit.damage.DamageSource
import org.bukkit.entity.Entity
import org.bukkit.entity.EntityType
import org.bukkit.entity.Player
import org.bukkit.event.block.BlockBreakEvent
import org.bukkit.event.block.BlockPlaceEvent
import org.bukkit.event.entity.EntityDamageByEntityEvent
import org.bukkit.event.entity.EntityDamageEvent
import org.bukkit.event.entity.EntityDamageEvent.DamageCause
import org.bukkit.event.entity.PlayerDeathEvent
import org.bukkit.event.inventory.InventoryCloseEvent
import org.bukkit.event.inventory.InventoryOpenEvent
import org.bukkit.event.player.PlayerCommandPreprocessEvent
import org.bukkit.event.player.PlayerGameModeChangeEvent
import org.bukkit.event.player.PlayerJoinEvent
import org.bukkit.event.player.PlayerMoveEvent
import org.bukkit.event.player.PlayerQuitEvent
import org.bukkit.event.player.PlayerRespawnEvent
import org.bukkit.event.player.PlayerTeleportEvent
import org.bukkit.inventory.Inventory
import org.bukkit.inventory.InventoryView
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

/**
 * The plugin's wire output against files checked in under `src/test/resources/golden`, generated from the Java plugin before the Kotlin port: the run and idle
 * files, the events the real handlers produce, and the replies to `/lamo`. Set `GOLDEN_UPDATE=1` to rewrite them. InventoryType can't load without a server, so
 * the inventory events carry a null type here.
 */
class GoldenTest {
    private val log = Logger.getAnonymousLogger()

    private fun golden(name: String, actual: String) {
        val file = Path.of("src/test/resources/golden", name)
        if (System.getenv("GOLDEN_UPDATE") != null) {
            Files.writeString(file, actual, UTF_8)
        }
        assertEquals(Files.readString(file, UTF_8), actual, name)
    }

    private fun awaitWriter(condition: () -> Boolean) {
        repeat(500) {
            if (condition()) return
            Thread.sleep(10)
        }
        assertTrue(condition(), "writer did not catch up")
    }

    private fun awkwardEvents(): List<Event> {
        val oddKeys = linkedMapOf<Any?, Any?>(1 to "one", 'c' to 2L, Material.STONE to null, true to emptyList<Any>(), 2.5 to emptyMap<String, Any>())
        val custom = Iterable { listOf(7, 8).iterator() }
        val mixed = listOf(null, 1, 2.5, "s", true, listOf(emptyList<Any>()), mapOf("k" to mapOf("deep" to listOf(1, 2))))
        return listOf(
            Event(
                1,
                1_700_000_000_000L,
                null,
                "run_start",
                mapOf("run" to "r", "tracked" to listOf("a", "b"), "sample_every_ticks" to 1, "plugin_version" to "0.1.0"),
            ),
            Event(
                -1,
                Long.MAX_VALUE,
                "lamo",
                "numbers",
                mapOf(
                    "round_down" to 0.12344,
                    "round_up" to 0.12346,
                    "half_up" to 0.00005,
                    "half_down" to -0.00005,
                    "negative_zero" to -0.0,
                    "tiny" to 1e-9,
                    "whole" to 64.0,
                    "negative" to -12_345.678912,
                    "just_under_limit" to 999_999_999_999.99999,
                    "limit" to 1e12,
                    "huge" to 1.23456789e30,
                    "negative_huge" to -5e15,
                    "max_double" to Double.MAX_VALUE,
                    "min_double" to Double.MIN_VALUE,
                    "nan" to Double.NaN,
                    "infinity" to Double.POSITIVE_INFINITY,
                    "negative_infinity" to Double.NEGATIVE_INFINITY,
                    "float" to 90.1f,
                    "negative_float" to -45.5f,
                    "float_max" to Float.MAX_VALUE,
                    "float_min" to Float.MIN_VALUE,
                    "float_nan" to Float.NaN,
                    "float_infinity" to Float.NEGATIVE_INFINITY,
                    "int" to Int.MIN_VALUE,
                    "long_max" to Long.MAX_VALUE,
                    "long_min" to Long.MIN_VALUE,
                    "short" to (-7).toShort(),
                    "byte" to 8.toByte(),
                    "decimal" to "1.50".toBigDecimal(),
                    "big" to BigInteger("123456789012345678901234567890"),
                ),
            ),
            Event(
                2,
                0,
                "lamo",
                "strings",
                mapOf(
                    "quote_and_slash" to "say \"hi\" \\ / done",
                    "whitespace" to "line\nreturn\rtab\t",
                    "backspace_and_form_feed" to "a\u0008b\u000cc",
                    "controls" to "\u0000\u0001\u001f",
                    "delete" to "\u007f",
                    "empty" to "",
                    "latin" to "caf\u00e9 \u00fc\u00df",
                    "cjk" to "\u65e5\u672c\u8a9e",
                    "emoji" to "\ud83d\ude00 and \ud83e\uddd1\u200d\ud83d\ude80",
                    "separators" to "\u2028\u2029\u0085",
                    "we\"ird\nkey" to "key needs escape",
                    "slash\\key" to 1,
                ),
            ),
            Event(3, 0, "pl\"ayer\n", "ty\"pe\\x", mapOf("flag_true" to true, "flag_false" to false, "nothing" to null)),
            Event(
                4,
                5,
                "lamo",
                "nesting",
                mapOf(
                    "map" to mapOf("x" to 1, "y" to 2.0, "z" to null),
                    "list" to mixed,
                    "empty_map" to emptyMap<String, Any>(),
                    "empty_list" to emptyList<Any>(),
                    "odd_keys" to oddKeys,
                    "set" to linkedSetOf("b", "a", "c"),
                    "iterable" to custom,
                    "singleton" to listOf(mapOf("n" to emptyList<Any>())),
                ),
            ),
            Event(
                5,
                6,
                "lamo",
                "other_values",
                mapOf(
                    "material" to Material.DIAMOND_BLOCK,
                    "cause" to DamageCause.LAVA,
                    "mode" to GameMode.CREATIVE,
                    "entity" to EntityType.ZOMBIE,
                    "char" to 'q',
                    "quote_char" to '"',
                    "builder" to StringBuilder("sb\n"),
                    "uuid" to UUID.fromString("00000000-0000-0001-0000-000000000002"),
                ),
            ),
            Event(6, 7, null, "run_stop", mapOf("run" to "r", "reason" to "stop")),
        )
    }

    @Test
    fun theRunFileHoldsEachKindOfValueExactly(@TempDir dir: Path) {
        Recorder(dir, 1_000, log).use { recorder ->
            val id = RunId("awkward")
            recorder.startRun(id)
            awkwardEvents().forEach(recorder::emit)
            recorder.stopRun()
            golden("awkward-run.jsonl", Files.readString(recorder.runFile(id), UTF_8))
        }
    }

    @Test
    fun theIdleFileKeepsDiscreteEventsOnly(@TempDir dir: Path) {
        val recorder = Recorder(dir, 1_000, log)
        awkwardEvents().forEach(recorder::emit)
        recorder.emit(Event(9, 9, "lamo", Recorder.TICK_SAMPLE, mapOf("x" to 1.0)))
        recorder.close()
        golden("idle.jsonl", Files.readString(dir.resolve("idle.jsonl"), UTF_8))
    }

    @Test
    fun theIdleFileRollsOverPastTenMegabytes(@TempDir dir: Path) {
        val recorder = Recorder(dir, 1_000, log)
        val megabyte = "a".repeat(1 shl 20)
        repeat(12) { recorder.emit(Event(it.toLong(), it.toLong(), "lamo", "chat", mapOf("message" to megabyte, "n" to it))) }
        recorder.close()
        val rolled = Files.readAllLines(dir.resolve("idle.1.jsonl"))
        val current = Files.readAllLines(dir.resolve("idle.jsonl"))
        assertEquals(10, rolled.size)
        assertEquals(2, current.size)
        assertTrue(rolled[9].endsWith("\"n\":9}"))
        assertTrue(current[0].endsWith("\"n\":10}"))
    }

    @Test
    fun theHandlersWriteTheEventsTheEvaluatorReads(@TempDir dir: Path) {
        val lastDamage = AtomicReference<EntityDamageEvent>()
        val world = Fakes.world("world") { at -> if (at[1] == 65) Material.SOUL_FIRE else if (at[1] == 64) Material.AIR else Material.STONE }
        val home = Location(world, 10.5, 64.0, -3.25, 90.1f, -45.5f)
        val burning = Location(world, -0.00004, 65.0, 1.23456789e13, Float.NaN, 0f)
        val shared =
            mapOf(
                "isOnGround" to true,
                "isSprinting" to true,
                "isSneaking" to false,
                "isInLava" to false,
                "isInWater" to true,
                "getFireTicks" to 7,
                "getHealth" to 17.5,
                "getGameMode" to GameMode.SURVIVAL,
            )
        fun person(name: String, at: Location): Player =
            Fakes.fake(
                shared +
                    mapOf(
                        "getName" to name,
                        "getLocation" to at,
                        "getFallDistance" to if (at === home) 2.5f else Float.NaN,
                        "getLastDamageCause" to Compute { if (at === home) lastDamage.get() else null },
                    )
            )
        val alpha = person("Alpha", home)
        val shouting = person("ALPHA", burning)
        val bravo = person("Bravo", home)
        val source = Fakes.fake<DamageSource>()
        lastDamage.set(EntityDamageEvent(alpha, DamageCause.VOID, source, 1.0))
        val chest = Fakes.fake<Inventory>()
        val view = Fakes.fake<InventoryView>(mapOf("getPlayer" to alpha, "getTopInventory" to chest))
        val stone = Fakes.block(intArrayOf(1, 2, 3)) { Material.STONE }
        val replaced = Fakes.fake<BlockState>(mapOf("getType" to Material.WATER))
        fun chat(who: Player, text: String) =
            AsyncChatEvent(false, who, emptySet(), ChatRenderer.defaultRenderer(), Component.text(text), Component.text("raw"), Fakes.fake<SignedMessage>())

        Recorder(dir, 10_000, log).use { recorder ->
            val telemetry = Telemetry(recorder, TrackedPlayers.of(listOf("alpha")))
            val id = RunId("handlers")
            Fakes.online.clear()
            Fakes.online.addAll(listOf(alpha, bravo, shouting))
            try {
                telemetry.sample()
                recorder.startRun(id)
                telemetry.sample()
                telemetry.onMove(PlayerMoveEvent(alpha, home, Location(world, 11.5, 64.0, -3.25)))
                telemetry.onMove(PlayerMoveEvent(alpha, home, Location(world, 10.9, 64.5, -3.5)))
                telemetry.onMove(PlayerMoveEvent(bravo, home, Location(world, 11.5, 64.0, -3.25)))
                telemetry.onMove(PlayerMoveEvent(shouting, burning, Location(world, 0.5, 65.0, 1.23456789e13)))
                telemetry.onDamage(EntityDamageEvent(alpha, DamageCause.LAVA, source, 4.0))
                val cancelled = EntityDamageEvent(shouting, DamageCause.FALL, source, 2.25)
                cancelled.isCancelled = true
                telemetry.onDamage(cancelled)
                @Suppress("DEPRECATION") // Paper deprecates this constructor; the server still fires the event it builds
                telemetry.onDamage(
                    EntityDamageByEntityEvent(Fakes.fake<Entity>(mapOf("getType" to EntityType.ZOMBIE)), alpha, DamageCause.ENTITY_ATTACK, source, 3.5)
                )
                telemetry.onDamage(EntityDamageEvent(bravo, DamageCause.LAVA, source, 4.0))
                val keeps = PlayerDeathEvent(alpha, source, ArrayList(), 0, Component.text("Alpha was \"burned\" \u2603\n"), false)
                keeps.keepInventory = true
                telemetry.onDeath(keeps)
                telemetry.onDeath(PlayerDeathEvent(shouting, source, ArrayList(), 0, Fakes.absent<Component>(), false))
                telemetry.onDeath(PlayerDeathEvent(bravo, source, ArrayList(), 0, Component.text("Bravo died"), false))
                telemetry.onRespawn(PlayerRespawnEvent(alpha, home, true, false, false, PlayerRespawnEvent.RespawnReason.DEATH))
                telemetry.onRespawn(PlayerRespawnEvent(shouting, Location(null, 1.0, 2.0, 3.0), false, true, false, PlayerRespawnEvent.RespawnReason.PLUGIN))
                telemetry.onTeleport(PlayerTeleportEvent(alpha, home, Location(null, 0.5, 70.0, 0.5), PlayerTeleportEvent.TeleportCause.COMMAND))
                telemetry.onTeleport(PlayerTeleportEvent(bravo, home, burning, PlayerTeleportEvent.TeleportCause.PLUGIN))
                telemetry.onGameMode(PlayerGameModeChangeEvent(alpha, GameMode.CREATIVE, PlayerGameModeChangeEvent.Cause.COMMAND, Fakes.absent<Component>()))
                telemetry.onInventoryOpen(InventoryOpenEvent(view))
                val denied = InventoryOpenEvent(view)
                denied.isCancelled = true
                telemetry.onInventoryOpen(denied)
                telemetry.onInventoryClose(InventoryCloseEvent(view, InventoryCloseEvent.Reason.PLAYER))
                telemetry.onInventoryClose(InventoryCloseEvent(view, InventoryCloseEvent.Reason.DISCONNECT))
                telemetry.onJoin(PlayerJoinEvent(alpha, Component.text("joined")))
                telemetry.onJoin(PlayerJoinEvent(bravo, Component.text("joined")))
                telemetry.onQuit(PlayerQuitEvent(alpha, Component.text("left"), PlayerQuitEvent.QuitReason.TIMED_OUT))
                telemetry.onChat(chat(alpha, "hi \"there\" caf\u00e9 \ud83d\ude00"))
                telemetry.onChat(chat(bravo, "an untracked player in a run"))
                telemetry.onCommand(PlayerCommandPreprocessEvent(alpha, "/say \"hi\"\t\\", emptySet()))
                telemetry.onBlockBreak(BlockBreakEvent(Fakes.block(intArrayOf(-5, 0, 99)) { Material.DIAMOND_ORE }, alpha))
                @Suppress("DEPRECATION") // Paper deprecates this constructor; the server still fires the event it builds
                telemetry.onBlockPlace(BlockPlaceEvent(stone, replaced, stone, Fakes.absent(), alpha, true))
                telemetry.sample()
                recorder.stopRun()
                golden("handlers-run.jsonl", steady(Files.readString(recorder.runFile(id), UTF_8)))
            } finally {
                Fakes.online.clear()
            }
        }
    }

    @Test
    fun theCommandRepliesAreTheLinesTheEvaluatorParses(@TempDir dir: Path) {
        Recorder(dir, 1_000, log).use { recorder ->
            val guard = RespawnGuard()
            val command =
                LamoCommand(recorder, TrackedPlayers.of(listOf("Zed", " alpha ")), 2, Build("0.1.0", "ab12", "test-server"), ScriptedWorlds, guard) {
                    Fakes.TICK
                }
            val lamo =
                object : Command("lamo") {
                    override fun execute(sender: CommandSender, commandLabel: String, args: Array<String>) = false
                }
            val sent = mutableListOf<String>()
            val sender =
                Fakes.fake<CommandSender>(
                    mapOf(
                        "sendMessage" to
                            Compute { args ->
                                (args.singleOrNull() as? String)?.let(sent::add)
                                null
                            }
                    )
                )
            fun type(typed: String): String {
                sent.clear()
                assertTrue(command.onCommand(sender, lamo, "lamo", if (typed.isEmpty()) emptyArray() else typed.split(" ").toTypedArray()))
                return "> /lamo $typed\n${steady(sent.joinToString("\n"))}\n"
            }
            val transcript = StringBuilder()
            listOf(
                    "",
                    "go",
                    "run",
                    "run start",
                    "run start ../x",
                    "run start a/b",
                    "run start " + "x".repeat(81),
                    "run start " + "x".repeat(80),
                    "run stop",
                    "run status",
                    "run start golden-1",
                    "run start golden-2",
                )
                .forEach { transcript.append(type(it)) }
            awaitWriter { recorder.runEvents == 1L }
            transcript.append(type("run status"))
            val damage = Event(Fakes.TICK.toLong(), 1_000, "alpha", "damage", mapOf("cause" to DamageCause.LAVA, "amount" to 4.0))
            recorder.emit(damage)
            recorder.emit(Event(Fakes.TICK.toLong(), 1_000, "alpha", "tick", mapOf("x" to 0.5)))
            recorder.emit(damage)
            awaitWriter { recorder.runEvents == 4L }
            listOf(
                    "run status",
                    "run stop",
                    "run stop",
                    "run start golden-1",
                    "run status",
                    "run stop extra",
                    "run start golden-4 bad!name",
                    "run start golden-3 lamo_b Team_C",
                )
                .forEach {
                    transcript.append(type(it))
                }
            awaitWriter { recorder.runEvents == 1L }
            transcript.append(type("run status"))
            listOf(
                    "world create bench_t1 -42",
                    "world create world 1",
                    "world create bench_t1 x",
                    "world load bench_t1",
                    "world load bench_busy",
                    "world unload bench_t1 save",
                    "world unload bench_t1 discard",
                    "world unload bench_t1",
                    "world drop bench_t1",
                    "respawn protect 8",
                    "respawn protect 61",
                    "respawn protect -1",
                    "respawn protect x",
                    "respawn protect",
                    "respawn",
                    "respawn protect 0",
                    "respawn protect 60",
                )
                .forEach { transcript.append(type(it)) }
            assertEquals(60 * 20, guard.protectTicks)
            transcript.append("> shutdown\n").append(steady(Json.of(command.stop("shutdown")))).append('\n')
            transcript.append(type("run status"))
            for (typed in listOf("", "r", "run ", "run start", "run start x", "run stop x", "world ")) {
                val completions = command.onTabComplete(sender, lamo, "lamo", typed.split(" ").toTypedArray())
                transcript.append("> tab $typed => ").append(Json.of(mapOf("completions" to completions))).append('\n')
            }
            for (file in listOf("golden-1", "golden-3")) {
                transcript.append("= runs/$file.jsonl\n").append(steady(Files.readString(recorder.runFile(RunId(file)), UTF_8)))
            }
            golden("commands.txt", transcript.toString())
        }
    }

    /** Answers as [BukkitWorlds] does, without a server: `bench_busy` stands for a world that cannot be loaded. */
    private object ScriptedWorlds : Worlds {
        override fun create(name: WorldName, seed: Long) = mapOf("ok" to true, "world" to name.value, "seed" to seed.toString())

        override fun load(name: WorldName): Map<String, Any?> {
            check(name.value != "bench_busy") { "world ${name.value} is loaded" }
            return mapOf("ok" to true, "world" to name.value)
        }

        override fun unload(name: WorldName, save: Boolean) = mapOf("ok" to true, "world" to name.value, "saved" to save)
    }

    private companion object {
        val CLOCK = Regex("\"(server_ms|ms)\":\\d+")
        val BY_TYPE = Regex("\"by_type\":\\{([^}]*)}")

        /** The clock values differ on every run, and a copied map has no fixed order, so both are normalised. */
        fun steady(text: String): String =
            CLOCK.replace(text) { "\"${it.groupValues[1]}\":0" }
                .let { clockless ->
                    BY_TYPE.replace(clockless) { "\"by_type\":{${it.groupValues[1].split(",").sorted().joinToString(",")}}" }
                }
    }
}
