package dev.clef.bridge;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;

/**
 * Hidden mode: the game runs with an invisible window that never becomes the active app.
 *
 * <p>It is switched on only by the JVM property {@code -Dclef.hidden=true}, never by the bridge
 * config, so a broken config or a failed HTTP server can never turn hiding off. Once on, every
 * safety step is fail-closed: if one fails the JVM halts before glfwInit or before the first frame.
 */
public final class HiddenMode {
    /** Exit status when the safety setup before glfwInit fails. */
    public static final int EXIT_SETUP_FAILED = 86;
    /** Exit status when the post-creation window invariants fail. */
    public static final int EXIT_INVARIANT_FAILED = 87;

    /** Mixin target descriptor for TinyFileDialogs.tinyfd_messageBox, shared by the dialog redirects. */
    public static final String TINYFD_MESSAGE_BOX = "Lorg/lwjgl/util/tinyfd/TinyFileDialogs;tinyfd_messageBox(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;Z)Z";

    private static final boolean ENABLED = parseEnabled(System.getProperty("clef.hidden"));
    private static final boolean MAC = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("mac");

    private HiddenMode() {}

    public static boolean enabled() {
        return ENABLED;
    }

    /** Any value other than "true" or "false" (or absent) is a typo we refuse to guess about. */
    static boolean parseEnabled(String value) {
        if (value == null || value.equals("false")) return false;
        if (value.equals("true")) return true;
        halt(EXIT_SETUP_FAILED, "clef.hidden must be true or false, got '" + value + "'");
        return false;
    }

    /** Runs on the main thread immediately before GLFW.glfwInit(). */
    public static void beforeGlfwInit() {
        if (!ENABLED) return;
        try {
            if (!System.getProperty("java.awt.headless", "").equals("true")) {
                throw new IllegalStateException("-Djava.awt.headless=true is required");
            }
            org.lwjgl.glfw.GLFW.glfwInitHint(org.lwjgl.glfw.GLFW.GLFW_COCOA_MENUBAR, org.lwjgl.glfw.GLFW.GLFW_FALSE);
            if (MAC) {
                MacActivation.requireAccessoryPolicy();
                MacActivation.beginRenderActivity();
            }
            System.err.println("[clef-bridge] hidden mode: pre-init safety set");
        } catch (Throwable t) {
            halt(EXIT_SETUP_FAILED, "pre-init safety failed: " + t);
        }
    }

    /** Hints applied after Minecraft's own hints, immediately before glfwCreateWindow. */
    public static void beforeCreateWindow() {
        if (!ENABLED) return;
        try {
            if (MAC) MacActivation.requireAccessoryPolicy();
            org.lwjgl.glfw.GLFW.glfwWindowHint(org.lwjgl.glfw.GLFW.GLFW_VISIBLE, org.lwjgl.glfw.GLFW.GLFW_FALSE);
            org.lwjgl.glfw.GLFW.glfwWindowHint(org.lwjgl.glfw.GLFW.GLFW_FOCUSED, org.lwjgl.glfw.GLFW.GLFW_FALSE);
            org.lwjgl.glfw.GLFW.glfwWindowHint(org.lwjgl.glfw.GLFW.GLFW_FOCUS_ON_SHOW, org.lwjgl.glfw.GLFW.GLFW_FALSE);
            org.lwjgl.glfw.GLFW.glfwWindowHint(org.lwjgl.glfw.GLFW.GLFW_AUTO_ICONIFY, org.lwjgl.glfw.GLFW.GLFW_FALSE);
            org.lwjgl.glfw.GLFW.glfwWindowHint(org.lwjgl.glfw.GLFW.GLFW_COCOA_RETINA_FRAMEBUFFER, org.lwjgl.glfw.GLFW.GLFW_FALSE);
        } catch (Throwable t) {
            halt(EXIT_SETUP_FAILED, "window hints failed: " + t);
        }
    }

    /**
     * Runs right after the window exists and before any frame. Checks the window is not visible
     * (GLFW and NSWindow), the app is an Accessory and not active, then writes the handshake file.
     */
    public static void afterCreateWindow(long window) {
        if (!ENABLED) return;
        try {
            if (window == 0L) throw new IllegalStateException("glfwCreateWindow returned NULL");
            int glfwVisible = org.lwjgl.glfw.GLFW.glfwGetWindowAttrib(window, org.lwjgl.glfw.GLFW.GLFW_VISIBLE);
            int glfwFocused = org.lwjgl.glfw.GLFW.glfwGetWindowAttrib(window, org.lwjgl.glfw.GLFW.GLFW_FOCUSED);
            if (glfwVisible != 0 || glfwFocused != 0) {
                throw new IllegalStateException("GLFW visible=" + glfwVisible + " focused=" + glfwFocused);
            }
            String report = "glfw visible=0 focused=0";
            if (MAC) {
                MacActivation.WindowState state = MacActivation.windowState(window);
                report += " " + state;
                if (!state.safe()) throw new IllegalStateException("unsafe macOS state: " + state);
            }
            System.err.println("[clef-bridge] hidden mode invariants passed: " + report);
            writeHandshake(report);
        } catch (Throwable t) {
            halt(EXIT_INVARIANT_FAILED, "window invariants failed: " + t);
        }
    }

    private static void writeHandshake(String report) throws IOException {
        String path = System.getProperty("clef.handshake");
        if (path == null || path.isBlank()) return;
        Path target = Path.of(path);
        Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
        Files.writeString(tmp, report + "\n", StandardCharsets.UTF_8);
        Files.move(tmp, target, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
    }

    public static void endRenderActivity() {
        if (ENABLED && MAC) MacActivation.endRenderActivity();
    }

    /** Native tinyfd dialogs would open a visible window; in hidden mode they go to stderr instead. */
    public static boolean messageBox(CharSequence title, CharSequence message, CharSequence dialogType, CharSequence iconType, boolean defaultButton) {
        if (!ENABLED) {
            return org.lwjgl.util.tinyfd.TinyFileDialogs.tinyfd_messageBox(title, message, dialogType, iconType, defaultButton);
        }
        System.err.println("[clef-bridge] dialog suppressed: " + title + ": " + message);
        return false;
    }

    /** halt, not exit: shutdown hooks could touch GLFW or the window. */
    static void halt(int status, String message) {
        System.err.println("[clef-bridge] FATAL hidden mode: " + message);
        System.err.flush();
        Runtime.getRuntime().halt(status);
    }
}
