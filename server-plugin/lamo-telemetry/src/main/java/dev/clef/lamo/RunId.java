package dev.clef.lamo;

import java.util.regex.Pattern;

/** A run name that is safe as a file name. */
record RunId(String value) {
    private static final Pattern VALID = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._-]{0,79}");

    RunId {
        if (!VALID.matcher(value).matches()) {
            throw new IllegalArgumentException("run id must match " + VALID.pattern());
        }
    }
}
