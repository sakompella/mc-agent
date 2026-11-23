package dev.lamo

/**
 * The experimental lean client, on only with `-Dlamo.experimental.lean=true` (off by default). The client keeps its world, entities, ticks, input, screens and
 * HUD, but never draws the world: `LeanLevelRendererMixin` ends LevelRenderer.renderLevel at its head, so no chunk section is meshed and no world, entity,
 * particle or sky pass runs, and `LeanSoundEngineMixin` never opens the sound device. A frame then shows the HUD or the open screen over an empty background.
 * The reads that come from the drawn frame's view keep working: the view, fog range, screen masks and crack overlays are still noted.
 */
internal object Lean {
    private const val PROPERTY = "lamo.experimental.lean"

    @JvmField val on = LamoMixinPlugin.parseSwitch(PROPERTY, System.getProperty(PROPERTY))
}
