package dev.lamo

/** A press and release at a point of the GUI-scaled screen, as a mouse would make it: [button] is the GLFW button, [modifiers] its GLFW modifier bits. */
internal data class GuiPress(val x: Double, val y: Double, val button: Int, val modifiers: Int)

internal data class GuiPoint(val x: Double, val y: Double)

/** What the client tick does with a click, apart from touching Minecraft. */
internal object GuiClick {
    /** GLFW_MOD_SHIFT, which is what `InputWithModifiers.hasShiftDown` tests. */
    const val MOD_SHIFT = 1

    sealed interface Decision {
        data class Press(val press: GuiPress) : Decision

        data class Refused(val reason: ControlSession.Refusal) : Decision
    }

    /** Resolves a target only after checking the open screen's identity and that its [kind] takes clicks: only the item menus do. */
    fun decide(
        click: ClickRequest,
        openScreen: Long?,
        kind: ScreenKind,
        guiWidth: Int,
        guiHeight: Int,
        slotCenter: (Int) -> GuiPoint? = { null },
    ): Decision {
        if (openScreen == null || openScreen != click.screen) return Decision.Refused(ControlSession.Refusal.STALE_SCREEN)
        if (!kind.takesClicks) return Decision.Refused(ControlSession.Refusal.SCREEN_NOT_CLICKABLE)
        val point =
            when (val target = click.target) {
                is ClickTarget.Point -> GuiPoint(target.x * guiWidth, target.y * guiHeight)
                is ClickTarget.Slot -> slotCenter(target.index) ?: return Decision.Refused(ControlSession.Refusal.STALE_SCREEN)
            }
        return Decision.Press(GuiPress(point.x, point.y, click.button.glfw, if (click.shift) MOD_SHIFT else 0))
    }
}
