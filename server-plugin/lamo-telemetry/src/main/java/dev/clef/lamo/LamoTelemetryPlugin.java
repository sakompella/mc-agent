package dev.clef.lamo;

import java.io.IOException;
import java.nio.file.Path;
import org.bukkit.Bukkit;
import org.bukkit.command.PluginCommand;
import org.bukkit.plugin.java.JavaPlugin;

/** Evaluator-only telemetry. It never talks to the player or the agent. */
public final class LamoTelemetryPlugin extends JavaPlugin {
    private Recorder recorder;
    private LamoCommand command;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        Path dataDir = getDataFolder().toPath();
        try {
            TrackedPlayers tracked = TrackedPlayers.load(getConfig().getStringList("players"), dataDir.resolve("player_name.txt"));
            int sampleEvery = Math.max(1, getConfig().getInt("sample-every-ticks", 1));
            recorder = new Recorder(dataDir, Math.max(1_000, getConfig().getInt("queue-capacity", 200_000)), getLogger());
            CaptureCost cost = new CaptureCost();
            Telemetry telemetry = new Telemetry(recorder, tracked, cost);
            command = new LamoCommand(recorder, cost, tracked, sampleEvery, getPluginMeta().getVersion(), Bukkit::getCurrentTick);
            PluginCommand lamo = getCommand("lamo");
            lamo.setExecutor(command);
            lamo.setTabCompleter(command);
            getServer().getPluginManager().registerEvents(telemetry, this);
            getServer().getScheduler().runTaskTimer(this, telemetry::sample, 1L, sampleEvery);
            getLogger().info("tracking " + tracked.names() + ", sampling every " + sampleEvery + " tick(s), data in " + dataDir);
        } catch (IOException e) {
            getLogger().severe("telemetry disabled: " + e);
            getServer().getPluginManager().disablePlugin(this);
        }
    }

    @Override
    public void onDisable() {
        if (recorder == null) {
            return;
        }
        try {
            command.stop("shutdown");
        } catch (IOException e) {
            getLogger().warning("could not close the open run: " + e);
        }
        recorder.close();
    }
}
