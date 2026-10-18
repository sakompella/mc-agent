package dev.lamo

/**
 * Gives the open screen a number that changes whenever the screen becomes a different object. No screen is a state of its own, and
 * a screen of the same kind opened again is a different object, so it gets a new number. Client thread only: the client tick and frame
 * capture both run there.
 */
internal class ScreenIdentity {
    private var shown: Any? = null
    private var number = 1L

    /** The number of [screen], which is null when none is open. */
    fun observe(screen: Any?): Long {
        if (screen !== shown) {
            shown = screen
            number++
        }
        return number
    }
}
