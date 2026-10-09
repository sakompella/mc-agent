package dev.clef.lamo;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.stream.Collectors;

/** The players whose events are recorded. Names are compared without regard to case. */
record TrackedPlayers(Set<String> names) {
    static TrackedPlayers of(List<String> names) {
        return new TrackedPlayers(names.stream().map(String::strip).filter(n -> !n.isEmpty()).map(n -> n.toLowerCase(Locale.ROOT)).collect(Collectors.toUnmodifiableSet()));
    }

    /** The configured list, or the one name in {@code fallbackFile} when the list is empty. */
    static TrackedPlayers load(List<String> configured, Path fallbackFile) throws IOException {
        TrackedPlayers fromConfig = of(configured);
        if (!fromConfig.names().isEmpty() || !Files.exists(fallbackFile)) {
            return fromConfig;
        }
        return of(Files.readAllLines(fallbackFile));
    }

    boolean has(String name) {
        return names.contains(name.toLowerCase(Locale.ROOT));
    }
}
