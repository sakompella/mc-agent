package dev.lamo

import java.nio.file.Path
import org.bukkit.Location
import org.bukkit.NamespacedKey
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.WorldCreator
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class WorldsTest {
    @TempDir lateinit var container: Path
    private val loaded = linkedMapOf<String, World>()
    private val failing = mutableSetOf<String>()
    private val unloadedUnsaved = mutableListOf<String>()
    private val refusing = mutableSetOf<String>()

    private fun world(name: String): World =
        Fakes.fake(
            mapOf(
                "getName" to name,
                "getSeed" to 7L,
                "getKey" to NamespacedKey.minecraft(name),
                "getSpawnLocation" to Location(null, 0.0, 64.0, 0.0),
                "getPlayers" to emptyList<Any>(),
            )
        )

    private val server: Server =
        Fakes.fake(
            mapOf(
                "getWorldContainer" to Compute { container.toFile() },
                "getWorld" to Compute { args -> loaded[args[0]] },
                "createWorld" to
                    Compute { args ->
                        val name = (args[0] as WorldCreator).name()
                        if (name in failing) null else world(name).also { loaded[name] = it }
                    },
                "unloadWorld" to
                    Compute { args ->
                        val world = args[0] as World
                        if (args[1] == false) unloadedUnsaved += world.name
                        world.name !in refusing && loaded.remove(world.name) != null
                    },
            )
        )

    @Test
    fun aTrioThatFailsToOpenIsUnloadedSoItCanBeCreatedAgain() {
        val worlds = BukkitWorlds(server)
        val name = WorldName("bench_task")
        for (failure in listOf("bench_task_nether", "bench_task_the_end")) {
            failing += failure
            assertThrows<IllegalStateException> { worlds.create(name, 7) }
            assertEquals(emptyMap<String, World>(), loaded, "nothing of the trio stays loaded after $failure failed")
            failing.clear()
        }
        assertEquals(listOf("bench_task", "bench_task", "bench_task_nether"), unloadedUnsaved)
        assertEquals(true, worlds.create(name, 7)["ok"])
        assertTrue(loaded.keys.containsAll(Dimension.entries.map(name::of)))
    }

    @Test
    fun anUnloadTheServerRefusesLeavesNoOtherWorldOfTheTrioLoadedAndIsReported() {
        val worlds = BukkitWorlds(server)
        val name = WorldName("bench_task")
        worlds.create(name, 7)
        refusing += "bench_task_nether"
        val refused = assertThrows<IllegalStateException> { worlds.unload(name, false) }
        assertEquals(listOf("bench_task_nether"), loaded.keys.toList())
        assertTrue(refused.message.orEmpty().contains("bench_task_nether"))
    }
}
