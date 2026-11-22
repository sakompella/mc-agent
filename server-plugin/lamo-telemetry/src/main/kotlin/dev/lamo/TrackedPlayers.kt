package dev.lamo

import java.nio.file.Files
import java.nio.file.Path

/**
 * The players whose events are recorded: the set's own player, from the file `tools/mc.sh sync-server` writes, and the players the open run names (`/lamo run
 * start <id> <player>...`, a team run's players), until the run stops. Names are compared without regard to case.
 */
internal class TrackedPlayers(private val own: Set<String>) {
    @Volatile private var ofRun: Set<String> = emptySet()

    val names: Set<String>
        get() = own + ofRun

    fun has(name: String): Boolean = name.lowercase() in own || name.lowercase() in ofRun

    /** Tracks [players] too, until [endRun]. */
    fun startRun(players: List<String>) {
        ofRun = players.map { it.lowercase() }.toSet()
    }

    fun endRun() {
        ofRun = emptySet()
    }

    companion object {
        fun of(names: List<String>): TrackedPlayers =
            TrackedPlayers(
                names
                    // Character.isWhitespace matches Java's String.strip; Kotlin's trim() also strips other characters.
                    .map { name -> name.trim { Character.isWhitespace(it) } }
                    .filter { it.isNotEmpty() }
                    .map { it.lowercase() }
                    .toSet()
            )

        /** The name in [file], which `tools/mc.sh sync-server` writes from the set's player; none when it is missing. */
        fun load(file: Path): TrackedPlayers = of(if (Files.exists(file)) Files.readAllLines(file) else emptyList())
    }
}
