import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

import org.lwjgl.glfw.GLFW;
import org.lwjgl.glfw.GLFWNativeCocoa;
import org.lwjgl.opengl.GL;
import org.lwjgl.opengl.GL11;
import org.lwjgl.opengl.GL30;
import org.lwjgl.system.JNI;
import org.lwjgl.system.MemoryUtil;
import org.lwjgl.system.macosx.DynamicLinkLoader;
import org.lwjgl.system.macosx.ObjCRuntime;

/**
 * Smallest test of the clef-bridge hidden-window recipe with the same LWJGL 3.3.3 / GLFW 3.4.0
 * natives as Minecraft 1.21.11.
 *
 *   init: Accessory policy + COCOA_MENUBAR=false, glfwInit, report, glfwTerminate.
 *   fbo:  init, then a hidden 320x240 GL 3.2 core window, FBO clear + glReadPixels, invariants.
 *
 * Exit codes: 0 ok, 2 usage, 86 setup failed, 87 invariant failed, 88 pixel mismatch, 89 self-timeout.
 * Must run with -XstartOnFirstThread -Djava.awt.headless=true. Prints one JSON line on stdout.
 */
public final class Probe {
    static final long POLICY_ACCESSORY = 1L;
    static final long SELF_TIMEOUT_MS = 2500;
    static final int[] CLEAR_RGB = {51, 102, 153};

    public static void main(String[] args) {
        if (args.length != 1 || !(args[0].equals("init") || args[0].equals("fbo"))) {
            System.err.println("usage: Probe init|fbo");
            System.exit(2);
        }
        startSelfTimeout();
        long t0 = System.nanoTime();
        StringBuilder json = new StringBuilder("{\"mode\":\"" + args[0] + "\"");
        try {
            require(System.getProperty("java.awt.headless", "").equals("true"), 86, "need -Djava.awt.headless=true");
            json.append(",\"thread\":\"").append(Thread.currentThread().getName()).append('"');

            GLFW.glfwInitHint(GLFW.GLFW_COCOA_MENUBAR, GLFW.GLFW_FALSE);
            setAccessoryPolicy();
            json.append(",\"policy_before_init\":").append(policy());
            require(GLFW.glfwInit(), 86, "glfwInit failed");
            String version = GLFW.glfwGetVersionString();
            json.append(",\"glfw\":\"").append(version).append('"');
            require(version.startsWith("3.4.0"), 86, "expected GLFW 3.4.0, got " + version);
            json.append(",\"policy_after_init\":").append(policy()).append(",\"app_active\":").append(appActive());
            require(policy() == POLICY_ACCESSORY && !appActive(), 87, "app state after init");

            if (args[0].equals("fbo")) fbo(json);

            GLFW.glfwTerminate();
            json.append(",\"ok\":true,\"ms\":").append((System.nanoTime() - t0) / 1_000_000).append('}');
            System.out.println(json);
            System.exit(0);
        } catch (ProbeFailure f) {
            json.append(",\"ok\":false,\"error\":\"").append(f.getMessage().replace("\"", "'")).append("\"}");
            System.out.println(json);
            Runtime.getRuntime().halt(f.code);
        } catch (Throwable t) {
            json.append(",\"ok\":false,\"error\":\"").append(t.toString().replace("\"", "'")).append("\"}");
            System.out.println(json);
            Runtime.getRuntime().halt(86);
        }
    }

    static void fbo(StringBuilder json) {
        GLFW.glfwDefaultWindowHints();
        GLFW.glfwWindowHint(GLFW.GLFW_CLIENT_API, GLFW.GLFW_OPENGL_API);
        GLFW.glfwWindowHint(GLFW.GLFW_CONTEXT_VERSION_MAJOR, 3);
        GLFW.glfwWindowHint(GLFW.GLFW_CONTEXT_VERSION_MINOR, 2);
        GLFW.glfwWindowHint(GLFW.GLFW_OPENGL_PROFILE, GLFW.GLFW_OPENGL_CORE_PROFILE);
        GLFW.glfwWindowHint(GLFW.GLFW_OPENGL_FORWARD_COMPAT, GLFW.GLFW_TRUE);
        GLFW.glfwWindowHint(GLFW.GLFW_VISIBLE, GLFW.GLFW_FALSE);
        GLFW.glfwWindowHint(GLFW.GLFW_FOCUSED, GLFW.GLFW_FALSE);
        GLFW.glfwWindowHint(GLFW.GLFW_FOCUS_ON_SHOW, GLFW.GLFW_FALSE);
        GLFW.glfwWindowHint(GLFW.GLFW_AUTO_ICONIFY, GLFW.GLFW_FALSE);
        GLFW.glfwWindowHint(GLFW.GLFW_COCOA_RETINA_FRAMEBUFFER, GLFW.GLFW_FALSE);
        require(policy() == POLICY_ACCESSORY, 87, "policy before create");

        long window = GLFW.glfwCreateWindow(320, 240, "clef-probe", 0L, 0L);
        require(window != 0L, 86, "glfwCreateWindow returned NULL");
        checkWindowHidden(window, json, "after_create");

        GLFW.glfwMakeContextCurrent(window);
        GLFW.glfwSwapInterval(0);
        GL.createCapabilities();
        json.append(",\"gl\":\"").append(GL11.glGetString(GL11.GL_VERSION)).append('"');

        int fbo = GL30.glGenFramebuffers();
        int rb = GL30.glGenRenderbuffers();
        GL30.glBindRenderbuffer(GL30.GL_RENDERBUFFER, rb);
        GL30.glRenderbufferStorage(GL30.GL_RENDERBUFFER, GL11.GL_RGBA8, 320, 240);
        GL30.glBindFramebuffer(GL30.GL_FRAMEBUFFER, fbo);
        GL30.glFramebufferRenderbuffer(GL30.GL_FRAMEBUFFER, GL30.GL_COLOR_ATTACHMENT0, GL30.GL_RENDERBUFFER, rb);
        int status = GL30.glCheckFramebufferStatus(GL30.GL_FRAMEBUFFER);
        require(status == GL30.GL_FRAMEBUFFER_COMPLETE, 86, "FBO incomplete: 0x" + Integer.toHexString(status));
        GL11.glViewport(0, 0, 320, 240);
        GL11.glClearColor(CLEAR_RGB[0] / 255f, CLEAR_RGB[1] / 255f, CLEAR_RGB[2] / 255f, 1f);
        GL11.glClear(GL11.GL_COLOR_BUFFER_BIT);

        ByteBuffer px = MemoryUtil.memAlloc(320 * 240 * 4);
        try {
            GL30.glBindFramebuffer(GL30.GL_READ_FRAMEBUFFER, fbo);
            GL11.glReadPixels(0, 0, 320, 240, GL11.GL_RGBA, GL11.GL_UNSIGNED_BYTE, px);
            int glError = GL11.glGetError();
            require(glError == GL11.GL_NO_ERROR, 86, "GL error 0x" + Integer.toHexString(glError));
            int bad = 0;
            for (int i = 0; i < 320 * 240; i++) {
                for (int c = 0; c < 3; c++) {
                    if (Math.abs((px.get(i * 4 + c) & 0xFF) - CLEAR_RGB[c]) > 1) { bad++; break; }
                }
            }
            json.append(",\"pixel0\":[").append(px.get(0) & 0xFF).append(',').append(px.get(1) & 0xFF)
                .append(',').append(px.get(2) & 0xFF).append("],\"bad_pixels\":").append(bad);
            require(bad == 0, 88, bad + " pixels differ from the clear colour");
        } finally {
            MemoryUtil.memFree(px);
        }
        GL30.glDeleteFramebuffers(fbo);
        GL30.glDeleteRenderbuffers(rb);

        checkWindowHidden(window, json, "after_readback");
        writeHandshake();
        GLFW.glfwDestroyWindow(window);
    }

    static void checkWindowHidden(long window, StringBuilder json, String label) {
        int visible = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_VISIBLE);
        int focused = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_FOCUSED);
        long ns = GLFWNativeCocoa.glfwGetCocoaWindow(window);
        require(ns != 0L, 87, "no NSWindow");
        boolean nsVisible = bool(JNI.invokePPP(ns, sel("isVisible"), msgSend()));
        boolean nsKey = bool(JNI.invokePPP(ns, sel("isKeyWindow"), msgSend()));
        long p = policy();
        boolean active = appActive();
        json.append(",\"").append(label).append("\":{\"glfw_visible\":").append(visible)
            .append(",\"glfw_focused\":").append(focused).append(",\"ns_visible\":").append(nsVisible)
            .append(",\"ns_key\":").append(nsKey).append(",\"policy\":").append(p)
            .append(",\"app_active\":").append(active).append('}');
        require(visible == 0 && focused == 0 && !nsVisible && !nsKey && p == POLICY_ACCESSORY && !active,
            87, "window invariants failed at " + label);
    }

    static void writeHandshake() {
        String path = System.getProperty("clef.handshake");
        if (path == null || path.isBlank()) return;
        try {
            Path target = Path.of(path);
            Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
            Files.writeString(tmp, "probe-fbo ok\n", StandardCharsets.UTF_8);
            Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE);
        } catch (Exception e) {
            throw new ProbeFailure(86, "handshake write failed: " + e);
        }
    }

    // --- Objective-C, same calls as dev.clef.bridge.MacActivation ---

    static long app() {
        require(DynamicLinkLoader.dlopen("/System/Library/Frameworks/AppKit.framework/AppKit",
            DynamicLinkLoader.RTLD_LAZY | DynamicLinkLoader.RTLD_GLOBAL) != 0L, 86, "dlopen AppKit failed");
        long cls = ObjCRuntime.objc_getClass("NSApplication");
        require(cls != 0L, 86, "NSApplication class missing");
        long app = JNI.invokePPP(cls, sel("sharedApplication"), msgSend());
        require(app != 0L, 86, "sharedApplication nil");
        return app;
    }

    static void setAccessoryPolicy() {
        boolean ok = bool(JNI.invokePPJI(app(), sel("setActivationPolicy:"), POLICY_ACCESSORY, msgSend()));
        require(ok && policy() == POLICY_ACCESSORY, 86, "setActivationPolicy:Accessory failed");
    }

    static long policy() { return JNI.invokePPP(app(), sel("activationPolicy"), msgSend()); }

    static boolean appActive() { return bool(JNI.invokePPP(app(), sel("isActive"), msgSend())); }

    static long sel(String name) {
        long s = ObjCRuntime.sel_getUid(name);
        require(s != 0L, 86, "selector missing: " + name);
        return s;
    }

    static long msgSend() {
        long fn = ObjCRuntime.getLibrary().getFunctionAddress("objc_msgSend");
        require(fn != 0L, 86, "objc_msgSend missing");
        return fn;
    }

    static boolean bool(long raw) { return (raw & 0xFF) != 0; }

    static void require(boolean condition, int code, String message) {
        if (!condition) throw new ProbeFailure(code, message);
    }

    static void startSelfTimeout() {
        Thread t = new Thread(() -> {
            try { Thread.sleep(SELF_TIMEOUT_MS); } catch (InterruptedException e) { return; }
            System.out.println("{\"ok\":false,\"error\":\"self-timeout\"}");
            Runtime.getRuntime().halt(89);
        }, "probe-timeout");
        t.setDaemon(true);
        t.start();
    }

    static final class ProbeFailure extends RuntimeException {
        final int code;
        ProbeFailure(int code, String message) { super(message); this.code = code; }
    }
}
