package dev.clef.lamo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.papermc.paper.chat.ChatRenderer;
import io.papermc.paper.event.player.AsyncChatEvent;
import java.io.IOException;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.logging.Logger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.kyori.adventure.chat.SignedMessage;
import net.kyori.adventure.text.Component;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.block.BlockState;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.damage.DamageSource;
import org.bukkit.entity.EntityType;
import org.bukkit.entity.HumanEntity;
import org.bukkit.entity.Player;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.entity.EntityDamageByEntityEvent;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.EntityDamageEvent.DamageCause;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.inventory.InventoryCloseEvent;
import org.bukkit.event.inventory.InventoryOpenEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerGameModeChangeEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerMoveEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.inventory.Inventory;
import org.bukkit.inventory.InventoryView;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The plugin's wire output against files checked in under {@code src/test/resources/golden}: the run and idle files,
 * the events the real handlers produce, and the replies to {@code /lamo}. Set {@code GOLDEN_UPDATE=1} to rewrite them.
 * InventoryType can't load without a server, so the inventory events carry a null type here.
 */
class GoldenTest {
    private static final Logger LOG = Logger.getAnonymousLogger();
    private static final Pattern CLOCK = Pattern.compile("\"(server_ms|ms)\":\\d+");
    private static final Pattern BY_TYPE = Pattern.compile("\"by_type\":\\{([^}]*)}");

    @TempDir Path dir;

    private static void golden(String name, String actual) throws IOException {
        Path file = Path.of("src/test/resources/golden", name);
        if (System.getenv("GOLDEN_UPDATE") != null) {
            Files.writeString(file, actual, StandardCharsets.UTF_8);
        }
        assertEquals(Files.readString(file, StandardCharsets.UTF_8), actual, name);
    }

    /** The clock values differ on every run, and a copied map has no fixed order, so both are normalised. */
    private static String steady(String text) {
        String clockless = CLOCK.matcher(text).replaceAll("\"$1\":0");
        Matcher byType = BY_TYPE.matcher(clockless);
        return byType.replaceAll(m -> {
            String[] entries = m.group(1).split(",");
            Arrays.sort(entries);
            return Matcher.quoteReplacement("\"by_type\":{" + String.join(",", entries) + "}");
        });
    }

    private static void await(BooleanSupplier condition) throws InterruptedException {
        for (int i = 0; i < 500 && !condition.getAsBoolean(); i++) {
            Thread.sleep(10);
        }
        assertTrue(condition.getAsBoolean(), "writer did not catch up");
    }

    private static List<Event> awkwardEvents() {
        List<Event> events = new ArrayList<>();
        events.add(new Event(1, 1_700_000_000_000L, null, "run_start", Fields.of("run", "r", "tracked", List.of("a", "b"), "sample_every_ticks", 1, "plugin_version", "0.1.0")));
        events.add(new Event(-1, Long.MAX_VALUE, "lamo", "numbers", Fields.of(
                "round_down", 0.12344, "round_up", 0.12346, "half_up", 0.00005, "half_down", -0.00005, "negative_zero", -0.0, "tiny", 1e-9,
                "whole", 64.0, "negative", -12345.678912, "just_under_limit", 999_999_999_999.99999, "limit", 1e12, "huge", 1.23456789e30, "negative_huge", -5e15,
                "max_double", Double.MAX_VALUE, "min_double", Double.MIN_VALUE, "nan", Double.NaN, "infinity", Double.POSITIVE_INFINITY, "negative_infinity", Double.NEGATIVE_INFINITY,
                "float", 90.1f, "negative_float", -45.5f, "float_max", Float.MAX_VALUE, "float_min", Float.MIN_VALUE, "float_nan", Float.NaN, "float_infinity", Float.NEGATIVE_INFINITY,
                "int", Integer.MIN_VALUE, "long_max", Long.MAX_VALUE, "long_min", Long.MIN_VALUE, "short", (short) -7, "byte", (byte) 8,
                "decimal", new BigDecimal("1.50"), "big", new BigInteger("123456789012345678901234567890"))));
        events.add(new Event(2, 0, "lamo", "strings", Fields.of(
                "quote_and_slash", "say \"hi\" \\ / done", "whitespace", "line\nreturn\rtab\t", "backspace_and_form_feed", "a\bb\fc",
                "controls", "\u0000\u0001\u001f", "delete", "\u007f", "empty", "", "latin", "caf\u00e9 \u00fc\u00df", "cjk", "\u65e5\u672c\u8a9e", "emoji", "\ud83d\ude00 and \ud83e\uddd1\u200d\ud83d\ude80",
                "separators", "\u2028\u2029\u0085", "we\"ird\nkey", "key needs escape", "slash\\key", 1)));
        events.add(new Event(3, 0, "pl\"ayer\n", "ty\"pe\\x", Fields.of("flag_true", true, "flag_false", false, "nothing", null)));
        Map<Object, Object> oddKeys = new LinkedHashMap<>();
        oddKeys.put(1, "one");
        oddKeys.put('c', 2L);
        oddKeys.put(Material.STONE, null);
        oddKeys.put(true, List.of());
        oddKeys.put(2.5, Map.of());
        Iterable<Integer> custom = () -> List.of(7, 8).iterator();
        List<Object> mixed = new ArrayList<>(Arrays.asList(null, 1, 2.5, "s", true, List.of(List.of()), Fields.of("k", Fields.of("deep", List.of(1, 2)))));
        events.add(new Event(4, 5, "lamo", "nesting", Fields.of(
                "map", Fields.of("x", 1, "y", 2.0, "z", null), "list", mixed, "empty_map", Map.of(), "empty_list", List.of(), "odd_keys", oddKeys,
                "set", new LinkedHashSet<>(List.of("b", "a", "c")), "iterable", custom, "singleton", List.of(Fields.of("n", List.of())))));
        events.add(new Event(5, 6, "lamo", "other_values", Fields.of(
                "material", Material.DIAMOND_BLOCK, "cause", DamageCause.LAVA, "mode", GameMode.CREATIVE, "entity", EntityType.ZOMBIE, "char", 'q', "quote_char", '"',
                "builder", new StringBuilder("sb\n"), "uuid", UUID.fromString("00000000-0000-0001-0000-000000000002"))));
        events.add(new Event(6, 7, null, "run_stop", Fields.of("run", "r", "reason", "stop")));
        return events;
    }

    @Test
    void theRunFileHoldsEachKindOfValueExactly() throws Exception {
        Recorder recorder = new Recorder(dir, 1_000, LOG);
        try {
            RunId id = new RunId("awkward");
            recorder.startRun(id);
            awkwardEvents().forEach(recorder::emit);
            recorder.stopRun();
            golden("awkward-run.jsonl", Files.readString(recorder.runFile(id), StandardCharsets.UTF_8));
        } finally {
            recorder.close();
        }
    }

    @Test
    void theIdleFileKeepsDiscreteEventsOnly() throws Exception {
        Recorder recorder = new Recorder(dir, 1_000, LOG);
        awkwardEvents().forEach(recorder::emit);
        recorder.emit(new Event(9, 9, "lamo", Recorder.TICK_SAMPLE, Fields.of("x", 1.0)));
        recorder.close();
        golden("idle.jsonl", Files.readString(dir.resolve("idle.jsonl"), StandardCharsets.UTF_8));
    }

    @Test
    void theIdleFileRollsOverPastTenMegabytes() throws Exception {
        Recorder recorder = new Recorder(dir, 1_000, LOG);
        String megabyte = "a".repeat(1 << 20);
        for (int i = 0; i < 12; i++) {
            recorder.emit(new Event(i, i, "lamo", "chat", Fields.of("message", megabyte, "n", i)));
        }
        recorder.close();
        List<String> rolled = Files.readAllLines(dir.resolve("idle.1.jsonl"));
        List<String> current = Files.readAllLines(dir.resolve("idle.jsonl"));
        assertEquals(10, rolled.size());
        assertEquals(2, current.size());
        assertTrue(rolled.get(9).endsWith("\"n\":9}"));
        assertTrue(current.get(0).endsWith("\"n\":10}"));
    }

    @Test
    void theHandlersWriteTheEventsTheEvaluatorReads() throws Exception {
        AtomicReference<EntityDamageEvent> lastDamage = new AtomicReference<>();
        World world = Fakes.world("world", at -> at[1] == 65 ? Material.SOUL_FIRE : at[1] == 64 ? Material.AIR : Material.STONE);
        Location home = new Location(world, 10.5, 64.0, -3.25, 90.1f, -45.5f);
        Location burning = new Location(world, -0.00004, 65.0, 1.23456789e13, Float.NaN, 0f);
        Map<String, Object> shared = Map.ofEntries(
                Map.entry("isOnGround", true), Map.entry("isSprinting", true), Map.entry("isSneaking", false), Map.entry("isInLava", false),
                Map.entry("isInWater", true), Map.entry("getFireTicks", 7), Map.entry("getHealth", 17.5), Map.entry("getGameMode", GameMode.SURVIVAL));
        Function<String, Function<Location, Player>> person = name -> at -> {
            Map<String, Object> answers = new LinkedHashMap<>(shared);
            answers.put("getName", name);
            answers.put("getLocation", at);
            answers.put("getFallDistance", at == home ? 2.5f : Float.NaN);
            answers.put("getLastDamageCause", (Function<Object[], Object>) args -> at == home ? lastDamage.get() : null);
            return Fakes.fake(Player.class, answers);
        };
        Player alpha = person.apply("Alpha").apply(home);
        Player shouting = person.apply("ALPHA").apply(burning);
        Player bravo = person.apply("Bravo").apply(home);
        DamageSource source = Fakes.fake(DamageSource.class, Map.of());
        lastDamage.set(new EntityDamageEvent(alpha, DamageCause.VOID, source, 1.0));
        HumanEntity viewer = alpha;
        Inventory chest = Fakes.fake(Inventory.class, Map.of());
        InventoryView view = Fakes.fake(InventoryView.class, Map.of("getPlayer", viewer, "getTopInventory", chest));
        Block stone = Fakes.block(new int[] {1, 2, 3}, at -> Material.STONE);
        BlockState replaced = Fakes.fake(BlockState.class, Map.of("getType", Material.WATER));

        Recorder recorder = new Recorder(dir, 10_000, LOG);
        try {
            Telemetry telemetry = new Telemetry(recorder, TrackedPlayers.of(List.of("alpha")), new CaptureCost());
            RunId id = new RunId("handlers");
            Fakes.ONLINE.clear();
            Fakes.ONLINE.addAll(List.of(alpha, bravo, shouting));
            telemetry.sample();
            recorder.startRun(id);
            telemetry.sample();
            telemetry.onMove(new PlayerMoveEvent(alpha, home, new Location(world, 11.5, 64.0, -3.25)));
            telemetry.onMove(new PlayerMoveEvent(alpha, home, new Location(world, 10.9, 64.5, -3.5)));
            telemetry.onMove(new PlayerMoveEvent(bravo, home, new Location(world, 11.5, 64.0, -3.25)));
            telemetry.onMove(new PlayerMoveEvent(shouting, burning, new Location(world, 0.5, 65.0, 1.23456789e13)));
            telemetry.onDamage(new EntityDamageEvent(alpha, DamageCause.LAVA, source, 4.0));
            EntityDamageEvent cancelled = new EntityDamageEvent(shouting, DamageCause.FALL, source, 2.25);
            cancelled.setCancelled(true);
            telemetry.onDamage(cancelled);
            telemetry.onDamage(new EntityDamageByEntityEvent(Fakes.fake(org.bukkit.entity.Entity.class, Map.of("getType", EntityType.ZOMBIE)), alpha, DamageCause.ENTITY_ATTACK, source, 3.5));
            telemetry.onDamage(new EntityDamageEvent(bravo, DamageCause.LAVA, source, 4.0));
            PlayerDeathEvent keeps = new PlayerDeathEvent(alpha, source, new ArrayList<>(), 0, Component.text("Alpha was \"burned\" \u2603\n"), false);
            keeps.setKeepInventory(true);
            telemetry.onDeath(keeps);
            telemetry.onDeath(new PlayerDeathEvent(shouting, source, new ArrayList<>(), 0, (Component) null, false));
            telemetry.onDeath(new PlayerDeathEvent(bravo, source, new ArrayList<>(), 0, Component.text("Bravo died"), false));
            telemetry.onRespawn(new PlayerRespawnEvent(alpha, home, true, false, false, PlayerRespawnEvent.RespawnReason.DEATH));
            telemetry.onRespawn(new PlayerRespawnEvent(shouting, new Location(null, 1, 2, 3), false, true, false, PlayerRespawnEvent.RespawnReason.PLUGIN));
            telemetry.onTeleport(new PlayerTeleportEvent(alpha, home, new Location(null, 0.5, 70.0, 0.5), PlayerTeleportEvent.TeleportCause.COMMAND));
            telemetry.onTeleport(new PlayerTeleportEvent(bravo, home, burning, PlayerTeleportEvent.TeleportCause.PLUGIN));
            telemetry.onGameMode(new PlayerGameModeChangeEvent(alpha, GameMode.CREATIVE, PlayerGameModeChangeEvent.Cause.COMMAND, null));
            telemetry.onInventoryOpen(new InventoryOpenEvent(view));
            InventoryOpenEvent denied = new InventoryOpenEvent(view);
            denied.setCancelled(true);
            telemetry.onInventoryOpen(denied);
            telemetry.onInventoryClose(new InventoryCloseEvent(view, InventoryCloseEvent.Reason.PLAYER));
            telemetry.onInventoryClose(new InventoryCloseEvent(view, InventoryCloseEvent.Reason.DISCONNECT));
            telemetry.onJoin(new PlayerJoinEvent(alpha, Component.text("joined")));
            telemetry.onJoin(new PlayerJoinEvent(bravo, Component.text("joined")));
            telemetry.onQuit(new PlayerQuitEvent(alpha, Component.text("left"), PlayerQuitEvent.QuitReason.TIMED_OUT));
            telemetry.onChat(new AsyncChatEvent(false, alpha, Set.of(), ChatRenderer.defaultRenderer(), Component.text("hi \"there\" caf\u00e9 \ud83d\ude00"), Component.text("hi"), Fakes.fake(SignedMessage.class, Map.of())));
            telemetry.onChat(new AsyncChatEvent(false, bravo, Set.of(), ChatRenderer.defaultRenderer(), Component.text("unseen"), Component.text("unseen"), Fakes.fake(SignedMessage.class, Map.of())));
            telemetry.onCommand(new PlayerCommandPreprocessEvent(alpha, "/say \"hi\"\t\\", Set.of()));
            telemetry.onBlockBreak(new BlockBreakEvent(Fakes.block(new int[] {-5, 0, 99}, at -> Material.DIAMOND_ORE), alpha));
            telemetry.onBlockPlace(new BlockPlaceEvent(stone, replaced, stone, null, alpha, true));
            telemetry.sample();
            recorder.stopRun();
            golden("handlers-run.jsonl", steady(Files.readString(recorder.runFile(id), StandardCharsets.UTF_8)));
        } finally {
            recorder.close();
            Fakes.ONLINE.clear();
        }
    }

    @Test
    void theCommandRepliesAreTheLinesTheEvaluatorParses() throws Exception {
        Recorder recorder = new Recorder(dir, 1_000, LOG);
        try {
            LamoCommand command = new LamoCommand(recorder, new CaptureCost(), TrackedPlayers.of(List.of("Zed", " alpha ")), 2, "0.1.0", () -> Fakes.TICK);
            Command lamo = new Command("lamo") {
                @Override
                public boolean execute(CommandSender sender, String commandLabel, String[] args) {
                    return false;
                }
            };
            List<String> sent = new ArrayList<>();
            CommandSender sender = Fakes.fake(CommandSender.class, Map.of("sendMessage", (Function<Object[], Object>) args -> {
                if (args.length == 1 && args[0] instanceof String line) {
                    sent.add(line);
                }
                return null;
            }));
            StringBuilder transcript = new StringBuilder();
            Function<String, String> type = typed -> {
                sent.clear();
                assertTrue(command.onCommand(sender, lamo, "lamo", typed.isEmpty() ? new String[0] : typed.split(" ")));
                return "> /lamo " + typed + "\n" + steady(String.join("\n", sent)) + "\n";
            };
            for (String typed : List.of("", "go", "run", "run start", "run start ../x", "run start a/b", "run start " + "x".repeat(81), "run start " + "x".repeat(80), "run stop", "run status", "run start golden-1", "run start golden-2")) {
                transcript.append(type.apply(typed));
            }
            await(() -> recorder.runEvents() == 1);
            transcript.append(type.apply("run status"));
            Event damage = new Event(Fakes.TICK, 1_000, "alpha", "damage", Fields.of("cause", DamageCause.LAVA, "amount", 4.0));
            recorder.emit(damage);
            recorder.emit(new Event(Fakes.TICK, 1_000, "alpha", "tick", Fields.of("x", 0.5)));
            recorder.emit(damage);
            await(() -> recorder.runEvents() == 4);
            for (String typed : List.of("run status", "run stop", "run stop", "run start golden-1", "run status", "run stop extra", "run start golden-3")) {
                transcript.append(type.apply(typed));
            }
            transcript.append("> shutdown\n").append(steady(Json.of(command.stop("shutdown")))).append('\n');
            for (String typed : List.of("", "r", "run ", "run start", "run start x", "run stop x")) {
                transcript.append("> tab ").append(typed).append(" => ").append(Json.of(Fields.of("completions", command.onTabComplete(sender, lamo, "lamo", typed.split(" ", -1))))).append('\n');
            }
            for (String file : List.of("golden-1", "golden-3")) {
                transcript.append("= runs/").append(file).append(".jsonl\n").append(steady(Files.readString(recorder.runFile(new RunId(file)), StandardCharsets.UTF_8)));
            }
            golden("commands.txt", transcript.toString());
        } finally {
            recorder.close();
        }
    }
}
