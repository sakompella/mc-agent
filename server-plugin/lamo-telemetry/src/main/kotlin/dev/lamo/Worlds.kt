package dev.lamo

import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import org.bukkit.Bukkit
import org.bukkit.World
import org.bukkit.WorldCreator
import org.bukkit.Server
import net.kyori.adventure.util.TriState

/** The name of a world the evaluator may create, load and unload. The prefix keeps the server's own worlds out of reach. */
@JvmInline
internal value class WorldName(val value: String) {
    init {
        require(VALID.matches(value)) { "world name must match ${VALID.pattern}" }
    }

    private companion object {
        val VALID = Regex("bench_[a-z0-9_]{1,40}")
    }
}

/** Task worlds beside the main world (`liveeval/bench.py`). Each call answers with the reply fields, or throws IllegalStateException. */
internal interface Worlds {
    /** Deletes any folder of that name, then makes a new world from `seed` and saves it, so the folder can be loaded again. */
    fun create(name: WorldName, seed: Long): Map<String, Any?>

    /** Loads the world from its folder, which must hold a level.dat. */
    fun load(name: WorldName): Map<String, Any?>

    fun unload(name: WorldName, save: Boolean): Map<String, Any?>
}

internal class BukkitWorlds(private val server: Server) : Worlds {
    private fun folder(name: WorldName): Path = server.worldContainer.toPath().toAbsolutePath().normalize().resolve(name.value)

    private fun loaded(name: WorldName): World? = server.getWorld(name.value)

    private fun open(name: WorldName, seed: Long?): Map<String, Any?> {
        check(loaded(name) == null) { "world ${name.value} is loaded" }
        val creator = WorldCreator(name.value).environment(World.Environment.NORMAL).keepSpawnLoaded(TriState.FALSE)
        seed?.let(creator::seed)
        val world = checkNotNull(server.createWorld(creator)) { "world ${name.value} did not load" }
        val spawn = world.spawnLocation
        return mapOf(
            "ok" to true,
            "world" to name.value,
            "key" to world.key.toString(),
            "folder" to folder(name).toString(),
            "seed" to world.seed.toString(),
            "spawn" to mapOf("x" to spawn.blockX, "y" to spawn.blockY, "z" to spawn.blockZ),
        )
    }

    override fun create(name: WorldName, seed: Long): Map<String, Any?> {
        check(loaded(name) == null) { "world ${name.value} is loaded" }
        try {
            deleteTree(folder(name))
        } catch (e: IOException) {
            throw IllegalStateException("could not delete ${folder(name)}: $e")
        }
        val created = open(name, seed)
        checkNotNull(loaded(name)).save()
        return created
    }

    override fun load(name: WorldName): Map<String, Any?> {
        check(Files.isRegularFile(folder(name).resolve("level.dat"))) { "no world in ${folder(name)}" }
        return open(name, null)
    }

    override fun unload(name: WorldName, save: Boolean): Map<String, Any?> {
        val world = loaded(name) ?: return mapOf("ok" to true, "world" to name.value, "was_loaded" to false)
        val inside = world.players.map { it.name }.sorted()
        check(inside.isEmpty()) { "players are in ${name.value}: $inside" }
        check(Bukkit.unloadWorld(world, save)) { "the server refused to unload ${name.value}" }
        return mapOf("ok" to true, "world" to name.value, "was_loaded" to true, "saved" to save)
    }

    private companion object {
        fun deleteTree(root: Path) {
            if (!Files.exists(root)) return
            Files.walk(root).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
        }
    }
}
