package dev.lamo

/** A press and release at a point of the GUI-scaled screen, as a mouse would make it: [button] is the GLFW button, [modifiers] its GLFW modifier bits. */
internal data class GuiPress(val x: Double, val y: Double, val button: Int, val modifiers: Int)

/** What the client tick does with a click, apart from touching Minecraft. */
internal object GuiClick {
    /** GLFW_MOD_SHIFT, which is what `InputWithModifiers.hasShiftDown` tests. */
    const val MOD_SHIFT = 1

    /**
     * The press for [click], or null when it is refused: no screen is open ([openScreen] is null), or the open screen is not the one the
     * click was chosen on. The fractions of the frame become coordinates of the GUI-scaled screen, where the screen reads mouse events.
     */
    fun decide(click: ClickRequest, openScreen: Long?, guiWidth: Int, guiHeight: Int): GuiPress? {
        if (openScreen == null || openScreen != click.screen) return null
        return GuiPress(click.x * guiWidth, click.y * guiHeight, click.button.glfw, if (click.shift) MOD_SHIFT else 0)
    }
}
