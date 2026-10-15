package dev.lamo

/** A run name that is safe as a file name. */
@JvmInline
internal value class RunId(val value: String) {
    init {
        require(VALID.matches(value)) { "run id must match ${VALID.pattern}" }
    }

    private companion object {
        val VALID = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
    }
}
