package dev.lamo

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import org.lwjgl.glfw.GLFW
import org.lwjgl.util.tinyfd.TinyFileDialogs

/**
 * Hidden mode: the game runs with an invisible window that never becomes the active app.
 *
 * It is switched on only by the JVM property `-Dlamo.hidden=true`, never by the bridge config, so a broken config or a failed HTTP server can never turn hiding
 * off. Once on, every safety step is fail-closed: if one fails the JVM halts before glfwInit or before the first frame.
 */
object HiddenMode {
    /** Exit status when the safety setup before glfwInit fails. */
    const val EXIT_SETUP_FAILED = 86

    /** Exit status when the post-creation window invariants fail. */
    const val EXIT_INVARIANT_FAILED = 87

    /** Mixin target descriptor for TinyFileDialogs.tinyfd_messageBox, shared by the dialog redirects. */
    const val TINYFD_MESSAGE_BOX =
        "Lorg/lwjgl/util/tinyfd/TinyFileDialogs;tinyfd_messageBox(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;Z)Z"

    /** Mixin target descriptor for GLFW.glfwCreateWindow, shared by the window-creation hooks in WindowMixin. */
    const val GLFW_CREATE_WINDOW = "Lorg/lwjgl/glfw/GLFW;glfwCreateWindow(IILjava/lang/CharSequence;JJ)J"

    private val ENABLED = parseEnabled(System.getProperty("lamo.hidden"))

    @JvmStatic fun enabled(): Boolean = ENABLED

    /** Any value other than "true" or "false" (or absent) is a typo we refuse to guess about. */
    internal fun parseEnabled(value: String?): Boolean =
        when (value) {
            null,
            "false" -> false
            "true" -> true
            else -> halt(EXIT_SETUP_FAILED, "lamo.hidden must be true or false, got '$value'")
        }

    /** Runs on the main thread immediately before GLFW.glfwInit(). */
    @JvmStatic
    fun beforeGlfwInit() {
        if (!ENABLED) return
        try {
            check(System.getProperty("java.awt.headless", "") == "true") { "-Djava.awt.headless=true is required" }
            GLFW.glfwInitHint(GLFW.GLFW_COCOA_MENUBAR, GLFW.GLFW_FALSE)
            if (IS_MAC) {
                MacActivation.requireAccessoryPolicy()
                MacActivation.beginRenderActivity()
            }
            System.err.println("[lamo] hidden mode: pre-init safety set")
        } catch (@Suppress("TooGenericExceptionCaught") t: Throwable) { // pre-init cannot continue after any failure: halt with its code
            halt(EXIT_SETUP_FAILED, "pre-init safety failed: $t")
        }
    }

    /** Hints applied after Minecraft's own hints, immediately before glfwCreateWindow. */
    @JvmStatic
    fun beforeCreateWindow() {
        if (!ENABLED) return
        try {
            if (IS_MAC) MacActivation.requireAccessoryPolicy()
            for (hint in listOf(GLFW.GLFW_VISIBLE, GLFW.GLFW_FOCUSED, GLFW.GLFW_FOCUS_ON_SHOW, GLFW.GLFW_AUTO_ICONIFY, GLFW.GLFW_COCOA_RETINA_FRAMEBUFFER)) {
                GLFW.glfwWindowHint(hint, GLFW.GLFW_FALSE)
            }
        } catch (@Suppress("TooGenericExceptionCaught") t: Throwable) { // same: any failure halts with its code
            halt(EXIT_SETUP_FAILED, "window hints failed: $t")
        }
    }

    /**
     * Runs right after the window exists and before any frame. Checks the window is not visible (GLFW and NSWindow), the app is an Accessory and not active,
     * then writes the handshake file.
     */
    @JvmStatic
    fun afterCreateWindow(window: Long) {
        if (!ENABLED) return
        try {
            check(window != 0L) { "glfwCreateWindow returned NULL" }
            val glfwVisible = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_VISIBLE)
            val glfwFocused = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_FOCUSED)
            check(glfwVisible == 0 && glfwFocused == 0) { "GLFW visible=$glfwVisible focused=$glfwFocused" }
            var report = "glfw visible=0 focused=0"
            if (IS_MAC) {
                val state = MacActivation.windowState(window)
                report += " $state"
                check(state.safe) { "unsafe macOS state: $state" }
            }
            System.err.println("[lamo] hidden mode invariants passed: $report")
            writeHandshake(report)
        } catch (@Suppress("TooGenericExceptionCaught") t: Throwable) { // same: any failed invariant halts with its code
            halt(EXIT_INVARIANT_FAILED, "window invariants failed: $t")
        }
    }

    private fun writeHandshake(report: String) {
        val path = System.getProperty("lamo.handshake")
        if (path.isNullOrBlank()) return
        val target = Path.of(path)
        val tmp = target.resolveSibling("${target.fileName}.tmp")
        Files.writeString(tmp, "$report\n")
        Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE)
    }

    @JvmStatic
    fun endRenderActivity() {
        if (ENABLED && IS_MAC) MacActivation.endRenderActivity()
    }

    /** Native tinyfd dialogs would open a visible window; in hidden mode they go to stderr instead. */
    @JvmStatic
    fun messageBox(title: CharSequence?, message: CharSequence?, dialogType: CharSequence, iconType: CharSequence, defaultButton: Boolean): Boolean {
        if (!ENABLED) return TinyFileDialogs.tinyfd_messageBox(title, message, dialogType, iconType, defaultButton)
        System.err.println("[lamo] dialog suppressed: $title: $message")
        return false
    }

    /** halt, not exit: shutdown hooks could touch GLFW or the window. */
    @Suppress("ExitOutsideMain") // halting is this function's job: pre-init cannot throw its way out of the game
    internal fun halt(status: Int, message: String): Nothing {
        System.err.println("[lamo] FATAL hidden mode: $message")
        System.err.flush()
        Runtime.getRuntime().halt(status)
        throw AssertionError("Runtime.halt returned")
    }
}

internal val IS_MAC = System.getProperty("os.name", "").lowercase().contains("mac")
