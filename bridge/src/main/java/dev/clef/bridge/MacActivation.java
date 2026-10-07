package dev.clef.bridge;

import org.lwjgl.system.JNI;
import org.lwjgl.system.macosx.DynamicLinkLoader;
import org.lwjgl.system.macosx.ObjCRuntime;

/**
 * macOS only, via the Objective-C runtime: makes the process an Accessory app (no Dock icon, no
 * menu bar) and reads back window and app state. Every method throws on failure; callers decide
 * to halt. Only {@link HiddenMode} calls this, and only on macOS.
 */
final class MacActivation {
    /** NSApplicationActivationPolicyAccessory. */
    static final long POLICY_ACCESSORY = 1L;
    private static final long USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP = 0x00EFFFFFL;
    private static final long LATENCY_CRITICAL = 0xFF00000000L;

    private MacActivation() {}

    private static long activity;
    private static long processInfo;

    static void beginRenderActivity() {
        if (activity != 0) return;
        processInfo = JNI.invokePPP(ObjCRuntime.objc_getClass("NSProcessInfo"), selector("processInfo"), msgSend());
        try (org.lwjgl.system.MemoryStack stack = org.lwjgl.system.MemoryStack.stackPush()) {
            long reason = JNI.invokePPPP(ObjCRuntime.objc_getClass("NSString"), selector("stringWithUTF8String:"),
                org.lwjgl.system.MemoryUtil.memAddress(stack.UTF8("User requested hidden Minecraft frames")), msgSend());
            // NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical. Without
            // LatencyCritical, AppKit coalesces timers for this hidden app and the frame limiter's
            // glfwWaitEventsTimeout wakes only every ~100 ms (10 FPS). No display-sleep assertion.
            activity = JNI.invokePPJPP(processInfo, selector("beginActivityWithOptions:reason:"),
                USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP | LATENCY_CRITICAL, reason, msgSend());
        }
        if (activity == 0) throw new IllegalStateException("beginActivity returned nil");
        JNI.invokePPP(activity, selector("retain"), msgSend());
        raiseCallingThreadQos();
    }

    /** QOS_CLASS_USER_INTERACTIVE. */
    private static final int QOS_USER_INTERACTIVE = 0x21;

    /**
     * A hidden Accessory app's threads get large timer leeway, so short sleeps in the render loop
     * oversleep. Must be called on the render (main) thread. Logged, not fatal: it affects speed only.
     */
    private static void raiseCallingThreadQos() {
        long fn = org.lwjgl.system.macosx.DynamicLinkLoader.dlsym(
            org.lwjgl.system.macosx.DynamicLinkLoader.RTLD_DEFAULT, "pthread_set_qos_class_self_np");
        int rc = fn == 0 ? -1 : JNI.invokeI(QOS_USER_INTERACTIVE, 0, fn);
        System.err.println("[clef-bridge] render thread QoS user-interactive rc=" + rc);
    }

    static void endRenderActivity() {
        if (activity == 0) return;
        JNI.invokePPPV(processInfo, selector("endActivity:"), activity, msgSend());
        JNI.invokePPV(activity, selector("release"), msgSend());
        activity = 0;
    }

    record WindowState(long policy, boolean appActive, boolean nsWindowVisible, boolean keyWindow) {
        boolean safe() {
            return policy == POLICY_ACCESSORY && !appActive && !nsWindowVisible && !keyWindow;
        }
    }

    /** Sets the Accessory policy (idempotent) and confirms NSApp reports it. */
    static void requireAccessoryPolicy() {
        long app = sharedApplication();
        if (policy(app) != POLICY_ACCESSORY) {
            boolean accepted = bool(JNI.invokePPJI(app, selector("setActivationPolicy:"), POLICY_ACCESSORY, msgSend()));
            if (!accepted) throw new IllegalStateException("setActivationPolicy:Accessory returned NO");
        }
        long now = policy(app);
        if (now != POLICY_ACCESSORY) throw new IllegalStateException("activationPolicy is " + now + " after set");
    }

    static WindowState windowState(long glfwWindow) {
        long nsWindow = org.lwjgl.glfw.GLFWNativeCocoa.glfwGetCocoaWindow(glfwWindow);
        if (nsWindow == 0L) throw new IllegalStateException("glfwGetCocoaWindow returned nil");
        long app = sharedApplication();
        return new WindowState(
            policy(app),
            bool(JNI.invokePPP(app, selector("isActive"), msgSend())),
            bool(JNI.invokePPP(nsWindow, selector("isVisible"), msgSend())),
            bool(JNI.invokePPP(nsWindow, selector("isKeyWindow"), msgSend())));
    }

    private static long sharedApplication() {
        // objc_getClass returns 0 until AppKit is loaded; GLFW links it, but do not rely on that.
        if (DynamicLinkLoader.dlopen("/System/Library/Frameworks/AppKit.framework/AppKit",
                DynamicLinkLoader.RTLD_LAZY | DynamicLinkLoader.RTLD_GLOBAL) == 0L) {
            throw new IllegalStateException("dlopen AppKit failed");
        }
        long cls = ObjCRuntime.objc_getClass("NSApplication");
        if (cls == 0L) throw new IllegalStateException("NSApplication class not found");
        long app = JNI.invokePPP(cls, selector("sharedApplication"), msgSend());
        if (app == 0L) throw new IllegalStateException("NSApplication.sharedApplication returned nil");
        return app;
    }

    private static long policy(long app) {
        return JNI.invokePPP(app, selector("activationPolicy"), msgSend());
    }

    private static long selector(String name) {
        long sel = ObjCRuntime.sel_getUid(name);
        if (sel == 0L) throw new IllegalStateException("selector missing: " + name);
        return sel;
    }

    private static long msgSend() {
        long fn = ObjCRuntime.getLibrary().getFunctionAddress("objc_msgSend");
        if (fn == 0L) throw new IllegalStateException("objc_msgSend missing");
        return fn;
    }

    /** ObjC BOOL is one byte; the upper bits of the return register are undefined. */
    private static boolean bool(long raw) {
        return (raw & 0xFF) != 0;
    }
}
