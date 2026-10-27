package dev.lamo

/**
 * The client's options that change what the agent sees, as `/health` reports them: the field of view in degrees and the brightness, 0.0 to 1.0, where 1.0 is
 * "Bright".
 */
fun lookSettings(fov: Int, gamma: Double): Map<String, Any> = mapOf("fov" to fov, "gamma" to gamma)
