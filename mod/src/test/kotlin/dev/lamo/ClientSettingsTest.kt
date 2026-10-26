package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals

class ClientSettingsTest {
    @HegelTest
    fun `health reports the field of view and the brightness as the game holds them`(tc: TestCase) {
        val fov = tc.draw(integers().min(30).max(110), "fov")
        val gamma = tc.draw(doubles().min(0.0).max(1.0), "gamma")
        assertEquals(mapOf("fov" to fov, "gamma" to gamma), lookSettings(fov, gamma))
    }
}
