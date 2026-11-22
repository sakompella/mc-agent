package dev.lamo

import org.lwjgl.glfw.GLFWNativeCocoa
import org.lwjgl.system.JNI
import org.lwjgl.system.MemoryStack
import org.lwjgl.system.MemoryUtil
import org.lwjgl.system.macosx.DynamicLinkLoader
import org.lwjgl.system.macosx.ObjCRuntime

/**
 * macOS only, via the Objective-C runtime: makes the process an Accessory app (no Dock icon, no menu bar) and reads back window and app state. Every method
 * throws on failure; callers decide to halt. Only [HiddenMode] calls this, and only on macOS.
 */
internal object MacActivation {
    /** NSApplicationActivationPolicyAccessory. */
    const val POLICY_ACCESSORY = 1L
    private const val USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP = 0x00EFFFFFL
    private const val BOOL_MASK = 0xFFL
    private const val LATENCY_CRITICAL = 0xFF00000000L

    /** QOS_CLASS_USER_INTERACTIVE. */
    private const val QOS_USER_INTERACTIVE = 0x21

    private var activity = 0L
    private var processInfo = 0L

    fun beginRenderActivity() {
        if (activity != 0L) return
        processInfo = JNI.invokePPP(ObjCRuntime.objc_getClass("NSProcessInfo"), selector("processInfo"), msgSend())
        MemoryStack.stackPush().use { stack ->
            val reason =
                JNI.invokePPPP(
                    ObjCRuntime.objc_getClass("NSString"),
                    selector("stringWithUTF8String:"),
                    MemoryUtil.memAddress(stack.UTF8("User requested hidden Minecraft frames")),
                    msgSend(),
                )
            // Keep user-requested rendering work out of App Nap without a display-sleep assertion.
            // This alone does not prevent normal-urgency kernel timers from being coalesced.
            activity =
                JNI.invokePPJPP(
                    processInfo,
                    selector("beginActivityWithOptions:reason:"),
                    USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP or LATENCY_CRITICAL,
                    reason,
                    msgSend(),
                )
        }
        check(activity != 0L) { "beginActivity returned nil" }
        JNI.invokePPP(activity, selector("retain"), msgSend())
        raiseCallingThreadQos()
    }

    /**
     * Runs on the render (main) thread. This does not change the app's activation policy. Logged, not fatal: it affects scheduling priority only, not
     * hidden-mode safety.
     */
    private fun raiseCallingThreadQos() {
        val fn = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "pthread_set_qos_class_self_np")
        val rc = if (fn == 0L) -1 else JNI.invokeI(QOS_USER_INTERACTIVE, 0, fn)
        System.err.println("[lamo] render thread QoS user-interactive rc=$rc")
    }

    fun endRenderActivity() {
        if (activity == 0L) return
        JNI.invokePPPV(processInfo, selector("endActivity:"), activity, msgSend())
        JNI.invokePPV(activity, selector("release"), msgSend())
        activity = 0
    }

    data class WindowState(val policy: Long, val appActive: Boolean, val nsWindowVisible: Boolean, val keyWindow: Boolean) {
        val safe: Boolean
            get() = policy == POLICY_ACCESSORY && !appActive && !nsWindowVisible && !keyWindow

        override fun toString() = "WindowState[policy=$policy, appActive=$appActive, nsWindowVisible=$nsWindowVisible, keyWindow=$keyWindow]"
    }

    /** Sets the Accessory policy (idempotent) and confirms NSApp reports it. */
    fun requireAccessoryPolicy() {
        val app = sharedApplication()
        if (policy(app) != POLICY_ACCESSORY) {
            val accepted = bool(JNI.invokePPJI(app, selector("setActivationPolicy:"), POLICY_ACCESSORY, msgSend()).toLong())
            check(accepted) { "setActivationPolicy:Accessory returned NO" }
        }
        val now = policy(app)
        check(now == POLICY_ACCESSORY) { "activationPolicy is $now after set" }
    }

    fun windowState(glfwWindow: Long): WindowState {
        val nsWindow = GLFWNativeCocoa.glfwGetCocoaWindow(glfwWindow)
        check(nsWindow != 0L) { "glfwGetCocoaWindow returned nil" }
        val app = sharedApplication()
        return WindowState(
            policy(app),
            bool(JNI.invokePPP(app, selector("isActive"), msgSend())),
            bool(JNI.invokePPP(nsWindow, selector("isVisible"), msgSend())),
            bool(JNI.invokePPP(nsWindow, selector("isKeyWindow"), msgSend())),
        )
    }

    private fun sharedApplication(): Long {
        // objc_getClass returns 0 until AppKit is loaded; GLFW links it, but do not rely on that.
        val appKit =
            DynamicLinkLoader.dlopen(
                "/System/Library/Frameworks/AppKit.framework/AppKit",
                DynamicLinkLoader.RTLD_LAZY or DynamicLinkLoader.RTLD_GLOBAL,
            )
        check(appKit != 0L) { "dlopen AppKit failed" }
        val cls = ObjCRuntime.objc_getClass("NSApplication")
        check(cls != 0L) { "NSApplication class not found" }
        val app = JNI.invokePPP(cls, selector("sharedApplication"), msgSend())
        check(app != 0L) { "NSApplication.sharedApplication returned nil" }
        return app
    }

    private fun policy(app: Long): Long = JNI.invokePPP(app, selector("activationPolicy"), msgSend())

    private fun selector(name: String): Long {
        val sel = ObjCRuntime.sel_getUid(name)
        check(sel != 0L) { "selector missing: $name" }
        return sel
    }

    private fun msgSend(): Long {
        val fn = ObjCRuntime.getLibrary().getFunctionAddress("objc_msgSend")
        check(fn != 0L) { "objc_msgSend missing" }
        return fn
    }

    /** ObjC BOOL is one byte; the upper bits of the return register are undefined. */
    private fun bool(raw: Long): Boolean = raw and BOOL_MASK != 0L
}
