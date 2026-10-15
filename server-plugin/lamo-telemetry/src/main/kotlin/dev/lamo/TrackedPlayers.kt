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

        /** The configured list, or the one name in [fallbackFile] when the list is empty. */
        fun load(configured: List<String>, fallbackFile: Path): TrackedPlayers {
            val fromConfig = of(configured)
            if (fromConfig.names.isNotEmpty() || !Files.exists(fallbackFile)) {
                return fromConfig
            }
            return of(Files.readAllLines(fallbackFile))
        }
    }
}
