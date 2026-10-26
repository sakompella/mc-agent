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

    /**
     * Resolves a target only after checking the open screen's identity and that its [kind] takes the click: the item menus take every click,
     * the death screen only a point inside [respawnButton] (GUI pixels), and no other screen takes any.
     */
    fun decide(
        click: ClickRequest,
        openScreen: Long?,
        kind: ScreenKind,
        guiWidth: Int,
        guiHeight: Int,
        respawnButton: ScreenRect? = null,
        slotCenter: (Int) -> GuiPoint? = { null },
    ): Decision {
        if (openScreen == null || openScreen != click.screen) return Decision.Refused(ControlSession.Refusal.STALE_SCREEN)
        val point = when (val target = click.target) {
            is ClickTarget.Point -> GuiPoint(target.x * guiWidth, target.y * guiHeight)
            is ClickTarget.Slot -> if (kind.takesClicks) slotCenter(target.index) else null
        }
        val takes = when {
            kind.takesClicks -> true
            kind == ScreenKind.DEATH -> point != null && respawnButton?.contains(point.x, point.y) == true
            else -> false
        }
        if (!takes) return Decision.Refused(ControlSession.Refusal.SCREEN_NOT_CLICKABLE)
        if (point == null) return Decision.Refused(ControlSession.Refusal.STALE_SCREEN)
        return Decision.Press(GuiPress(point.x, point.y, click.button.glfw, if (click.shift) MOD_SHIFT else 0))
    }
}
