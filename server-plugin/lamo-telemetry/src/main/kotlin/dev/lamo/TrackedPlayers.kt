package dev.lamo

import java.nio.file.Files
import java.nio.file.Path

/** The players whose events are recorded. Names are compared without regard to case. */
internal data class TrackedPlayers(val names: Set<String>) {
    fun has(name: String): Boolean = name.lowercase() in names

    companion object {
        fun of(names: List<String>): TrackedPlayers =
            TrackedPlayers(
                names
                    // Character.isWhitespace matches Java's String.strip; Kotlin's trim() also strips other characters.
                    .map { name -> name.trim { Character.isWhitespace(it) } }
                    .filter { it.isNotEmpty() }
                    .map { it.lowercase() }
                    .toSet(),
            )

        /** The name in [file], which `tools/mc.sh sync-server` writes from the set's player; none when it is missing. */
        fun load(file: Path): TrackedPlayers = of(if (Files.exists(file)) Files.readAllLines(file) else emptyList())
    }
}
