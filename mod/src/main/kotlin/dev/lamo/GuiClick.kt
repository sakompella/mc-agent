package dev.lamo

/** A press and release at a point of the GUI-scaled screen, as a mouse would make it: [button] is the GLFW button, [modifiers] its GLFW modifier bits. */
internal data class GuiPress(val x: Double, val y: Double, val button: Int, val modifiers: Int)

internal data class GuiPoint(val x: Double, val y: Double)

/** What the client tick does with a click, apart from touching Minecraft. */
internal object GuiClick {
    /** GLFW_MOD_SHIFT, which is what `InputWithModifiers.hasShiftDown` tests. */
    const val MOD_SHIFT = 1

    /** Resolves a target only after checking the open screen's identity and that its [kind] takes clicks. */
    fun decide(
        click: ClickRequest,
        openScreen: Long?,
        kind: ScreenKind,
        guiWidth: Int,
        guiHeight: Int,
        slotCenter: (Int) -> GuiPoint? = { null },
    ): GuiPress? {
        if (openScreen == null || openScreen != click.screen || !kind.takesClicks) return null
        val point = when (val target = click.target) {
            is ClickTarget.Point -> GuiPoint(target.x * guiWidth, target.y * guiHeight)
            is ClickTarget.Slot -> slotCenter(target.index) ?: return null
        }
        return GuiPress(point.x, point.y, click.button.glfw, if (click.shift) MOD_SHIFT else 0)
    }
}
