package dev.lamo

import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import net.kyori.adventure.util.TriState
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.WorldCreator

/** The three worlds of a trio and the suffix each adds to the base world's name. */
internal enum class Dimension(val suffix: String, val environment: World.Environment) {
    OVERWORLD("", World.Environment.NORMAL),
    NETHER("_nether", World.Environment.NETHER),
    THE_END("_the_end", World.Environment.THE_END),
}

/**
 * The name of a base world the evaluator may create, load and unload. It comes as a trio: the base world and, named after it, its Nether and End from the same
 * seed. The prefix keeps the server's own worlds out of reach, and a base never ends as a sibling does, so a world belongs to at most one trio.
 */
@JvmInline
internal value class WorldName(val value: String) {
    init {
        require(isBase(value)) { "world name must match ${VALID.pattern} and not end with _nether or _the_end" }
    }

    fun of(dimension: Dimension): String = value + dimension.suffix

    companion object {
        private val VALID = Regex("bench_[a-z0-9_]{1,40}")

        private fun isBase(value: String): Boolean =
            VALID.matches(value) && Dimension.entries.filter { it.suffix.isNotEmpty() }.none { value.endsWith(it.suffix) }

        fun parse(value: String): WorldName? = if (isBase(value)) WorldName(value) else null
    }
}

/** A world of a trio: whose trio it is and which of the three. */
internal data class TrioWorld(val base: WorldName, val dimension: Dimension) {
    companion object {
        /** Null for a world in no trio, such as the server's own. */
        fun of(world: String): TrioWorld? =
            Dimension.entries.firstNotNullOfOrNull { dimension ->
                world.takeIf { it.endsWith(dimension.suffix) }?.let { WorldName.parse(it.removeSuffix(dimension.suffix)) }?.let { TrioWorld(it, dimension) }
            }
    }
}

/**
 * Task worlds beside the main world (`liveeval/src/worlds.ts`), each command acting on the whole trio. Each call answers with the reply fields, or throws
 * IllegalStateException.
 */
internal interface Worlds {
    /** Deletes the trio's folders, then makes its three worlds from `seed` and saves them, so the folders can be loaded again. */
    fun create(name: WorldName, seed: Long): Map<String, Any?>

    /** Loads the trio from its folders. The base world's must hold a level.dat; a missing Nether or End is made from the base world's seed. */
    fun load(name: WorldName): Map<String, Any?>

    fun unload(name: WorldName, save: Boolean): Map<String, Any?>
}

internal class BukkitWorlds(private val server: Server) : Worlds {
    private fun folder(world: String): Path {
        val container = server.worldContainer.toPath().toAbsolutePath().normalize()
        return container.resolve(world)
    }

    private fun trio(name: WorldName): List<String> = Dimension.entries.map(name::of)

    /** Asks the server to unload each of [worlds], every one even after a refusal, and answers the names of those it refused. */
    private fun refusedUnloads(worlds: List<World>, save: Boolean): List<String> = worlds.filterNot { server.unloadWorld(it, save) }.map { it.name }

    private fun checkUnloaded(name: WorldName) {
        val loaded = trio(name).filter { server.getWorld(it) != null }
        check(loaded.isEmpty()) { "worlds are loaded: $loaded" }
    }

    private fun open(world: String, dimension: Dimension, seed: Long?): World {
        @Suppress("DEPRECATION") // Paper deprecates keepSpawnLoaded, with no replacement named; the server still honours it
        val creator = WorldCreator(world).environment(dimension.environment).keepSpawnLoaded(TriState.FALSE)
        seed?.let(creator::seed)
        return checkNotNull(server.createWorld(creator)) { "world $world did not load" }
    }

    /**
     * Opens the base world first, so the Nether and End take its seed when they are new. When one fails to open, those already open are unloaded unsaved, so
     * the trio can be created or loaded again.
     */
    private fun openTrio(name: WorldName, seed: Long?): Map<String, Any?> {
        val opened = mutableListOf<World>()
        var complete = false
        try {
            opened += open(name.value, Dimension.OVERWORLD, seed)
            (Dimension.entries - Dimension.OVERWORLD).forEach { opened += open(name.of(it), it, opened.first().seed) }
            complete = true
        } finally {
            // The failure that got here is the reply; a refused rollback goes to the server log so it does not hide it.
            val refused = if (complete) emptyList() else refusedUnloads(opened, false)
            if (refused.isNotEmpty()) server.logger.warning("rolling back ${name.value}: the server refused to unload $refused")
        }
        val base = opened.first()
        val spawn = base.spawnLocation
        return mapOf(
            "ok" to true,
            "world" to name.value,
            "key" to base.key.toString(),
            "folder" to folder(name.value).toString(),
            "seed" to base.seed.toString(),
            "spawn" to mapOf("x" to spawn.blockX, "y" to spawn.blockY, "z" to spawn.blockZ),
        )
    }

    override fun create(name: WorldName, seed: Long): Map<String, Any?> {
        checkUnloaded(name)
        for (world in trio(name)) {
            try {
                deleteTree(folder(world))
            } catch (e: IOException) {
                error("could not delete ${folder(world)}: $e")
            }
        }
        val created = openTrio(name, seed)
        trio(name).forEach { checkNotNull(server.getWorld(it)).save() }
        return created
    }

    override fun load(name: WorldName): Map<String, Any?> {
        check(Files.isRegularFile(folder(name.value).resolve("level.dat"))) { "no world in ${folder(name.value)}" }
        checkUnloaded(name)
        return openTrio(name, null)
    }

    override fun unload(name: WorldName, save: Boolean): Map<String, Any?> {
        val loaded = trio(name).mapNotNull(server::getWorld)
        if (loaded.isEmpty()) return mapOf("ok" to true, "world" to name.value, "was_loaded" to false)
        val inside = loaded.flatMap { it.players }.map { it.name }.sorted()
        check(inside.isEmpty()) { "players are in ${name.value}'s worlds: $inside" }
        val refused = refusedUnloads(loaded, save)
        check(refused.isEmpty()) { "the server refused to unload $refused" }
        return mapOf("ok" to true, "world" to name.value, "was_loaded" to true, "saved" to save)
    }

    private companion object {
        fun deleteTree(root: Path) {
            if (!Files.exists(root)) return
            Files.walk(root).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
        }
    }
}
