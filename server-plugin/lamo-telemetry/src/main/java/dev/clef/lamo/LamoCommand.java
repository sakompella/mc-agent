package dev.clef.lamo;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.command.TabExecutor;

/**
 * {@code /lamo run start <id>}, {@code run stop} and {@code run status}. Every reply is one line of JSON with an
 * {@code ok} field, so the evaluator can parse what comes back over RCON.
 */
final class LamoCommand implements TabExecutor {
    sealed interface Parsed {
        record Start(RunId id) implements Parsed {}

        record Stop() implements Parsed {}

        record Status() implements Parsed {}

        record Invalid(String message) implements Parsed {}
    }

    static final String USAGE = "usage: /lamo run start <id> | run stop | run status";

    static Parsed parse(String[] args) {
        if (args.length == 0 || !args[0].equals("run")) {
            return new Parsed.Invalid(USAGE);
        }
        if (args.length == 3 && args[1].equals("start")) {
            try {
                return new Parsed.Start(new RunId(args[2]));
            } catch (IllegalArgumentException e) {
                return new Parsed.Invalid(e.getMessage());
            }
        }
        if (args.length == 2 && args[1].equals("stop")) {
            return new Parsed.Stop();
        }
        if (args.length == 2 && args[1].equals("status")) {
            return new Parsed.Status();
        }
        return new Parsed.Invalid(USAGE);
    }

    private final Recorder recorder;
    private final CaptureCost cost;
    private final TrackedPlayers tracked;
    private final int sampleEveryTicks;
    private final String version;
    private final Supplier<Integer> currentTick;

    LamoCommand(Recorder recorder, CaptureCost cost, TrackedPlayers tracked, int sampleEveryTicks, String version, Supplier<Integer> currentTick) {
        this.recorder = recorder;
        this.cost = cost;
        this.tracked = tracked;
        this.sampleEveryTicks = sampleEveryTicks;
        this.version = version;
        this.currentTick = currentTick;
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        sender.sendMessage(Json.of(handle(parse(args))));
        return true;
    }

    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        return switch (args.length) {
            case 1 -> List.of("run");
            case 2 -> List.of("start", "stop", "status");
            default -> List.of();
        };
    }

    Map<String, Object> handle(Parsed parsed) {
        try {
            return switch (parsed) {
                case Parsed.Start start -> start(start.id());
                case Parsed.Stop ignored -> stop("stop");
                case Parsed.Status ignored -> status();
                case Parsed.Invalid invalid -> error(invalid.message());
            };
        } catch (IllegalStateException | IOException e) {
            return error(e.getMessage());
        }
    }

    /** Also called on plugin shutdown, so a run left open still gets its closing record. */
    Map<String, Object> stop(String reason) throws IOException {
        RunId id = recorder.activeRun();
        if (id == null) {
            return error("no run is active");
        }
        long now = System.currentTimeMillis();
        recorder.emit(new Event(currentTick.get(), now, null, "run_stop", Fields.of("run", id.value(), "reason", reason)));
        Recorder.RunSummary summary = recorder.stopRun();
        return Fields.of(
                "ok", true,
                "run", id.value(),
                "file", "runs/" + summary.file().getFileName(),
                "events", summary.events(),
                "bytes", summary.bytes(),
                "by_type", summary.byType(),
                "dropped", recorder.dropped(),
                "io_errors", recorder.ioErrors(),
                "capture", cost.snapshot(),
                "server_ms", now,
                "tick", currentTick.get());
    }

    private Map<String, Object> start(RunId id) throws IOException {
        recorder.startRun(id);
        cost.reset();
        long now = System.currentTimeMillis();
        recorder.emit(new Event(currentTick.get(), now, null, "run_start", Fields.of(
                "run", id.value(),
                "tracked", tracked.names().stream().sorted().toList(),
                "sample_every_ticks", sampleEveryTicks,
                "plugin_version", version)));
        return Fields.of("ok", true, "run", id.value(), "file", "runs/" + id.value() + ".jsonl", "server_ms", now, "tick", currentTick.get());
    }

    private Map<String, Object> status() {
        RunId id = recorder.activeRun();
        return Fields.of(
                "ok", true,
                "active", id != null,
                "run", id == null ? null : id.value(),
                "events", recorder.runEvents(),
                "queued", recorder.queued(),
                "dropped", recorder.dropped(),
                "io_errors", recorder.ioErrors(),
                "tracked", tracked.names().stream().sorted().toList(),
                "sample_every_ticks", sampleEveryTicks,
                "capture", cost.snapshot(),
                "plugin_version", version,
                "server_ms", System.currentTimeMillis(),
                "tick", currentTick.get());
    }

    private static Map<String, Object> error(String message) {
        return Fields.of("ok", false, "error", message);
    }
}
