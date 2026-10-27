package dev.lamo

/** Every name `/input` accepts. [wire] is the name in the JSON body. */
enum class Action(val wire: String) {
    FORWARD("forward"),
    BACK("back"),
    LEFT("left"),
    RIGHT("right"),
    JUMP("jump"),
    SNEAK("sneak"),
    SPRINT("sprint"),
    ATTACK("attack"),
    USE("use"),
    INVENTORY("inventory"),
    DROP("drop"),
    HOTBAR_1("hotbar_1"),
    HOTBAR_2("hotbar_2"),
    HOTBAR_3("hotbar_3"),
    HOTBAR_4("hotbar_4"),
    HOTBAR_5("hotbar_5"),
    HOTBAR_6("hotbar_6"),
    HOTBAR_7("hotbar_7"),
    HOTBAR_8("hotbar_8"),
    HOTBAR_9("hotbar_9"),
    CLOSE_SCREEN("close_screen"),
    RESPAWN("respawn");

    companion object {
        private val byWire = entries.associateBy { it.wire }

        fun fromWire(name: String): Action? = byWire[name]
    }
}
