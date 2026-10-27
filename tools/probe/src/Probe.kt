import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.system.exitProcess
import org.lwjgl.glfw.GLFW
import org.lwjgl.glfw.GLFWNativeCocoa
import org.lwjgl.opengl.GL
import org.lwjgl.opengl.GL11
import org.lwjgl.opengl.GL30
import org.lwjgl.system.JNI
import org.lwjgl.system.MemoryUtil
import org.lwjgl.system.macosx.DynamicLinkLoader
import org.lwjgl.system.macosx.ObjCRuntime

/**
 * Smallest test of the lamo hidden-window recipe with the same LWJGL 3.3.3 / GLFW 3.4.0 natives as Minecraft 1.21.11.
 *
 * init: Accessory policy + COCOA_MENUBAR=false, glfwInit, report, glfwTerminate. fbo: init, then a hidden 320x240 GL 3.2 core window, FBO clear + glReadPixels,
 * invariants.
 *
 * Exit codes: 0 ok, 2 usage, 86 setup failed, 87 invariant failed, 88 pixel mismatch, 89 self-timeout. Must run with -XstartOnFirstThread
 * -Djava.awt.headless=true. Prints one JSON line on stdout.
 */
object Probe {
    private const val POLICY_ACCESSORY = 1L
    private const val SELF_TIMEOUT_MS = 2500L
    private val CLEAR_RGB = intArrayOf(51, 102, 153)

    private class ProbeFailure(val code: Int, message: String) : RuntimeException(message)

    @JvmStatic
    fun main(args: Array<String>) {
        if (args.size != 1 || args[0] !in setOf("init", "fbo")) {
            System.err.println("usage: Probe init|fbo")
            exitProcess(2)
        }
        startSelfTimeout()
        val t0 = System.nanoTime()
        val json = StringBuilder("{\"mode\":\"${args[0]}\"")
        try {
            ensure(System.getProperty("java.awt.headless", "") == "true", 86, "need -Djava.awt.headless=true")
            json.append(",\"thread\":\"").append(Thread.currentThread().name).append('"')

            GLFW.glfwInitHint(GLFW.GLFW_COCOA_MENUBAR, GLFW.GLFW_FALSE)
            setAccessoryPolicy()
            json.append(",\"policy_before_init\":").append(policy())
            ensure(GLFW.glfwInit(), 86, "glfwInit failed")
            val version = GLFW.glfwGetVersionString()
            json.append(",\"glfw\":\"").append(version).append('"')
            ensure(version.startsWith("3.4.0"), 86, "expected GLFW 3.4.0, got $version")
            json.append(",\"policy_after_init\":").append(policy()).append(",\"app_active\":").append(appActive())
            ensure(policy() == POLICY_ACCESSORY && !appActive(), 87, "app state after init")

            if (args[0] == "fbo") fbo(json)

            GLFW.glfwTerminate()
            json.append(",\"ok\":true,\"ms\":").append((System.nanoTime() - t0) / 1_000_000).append('}')
            println(json)
            exitProcess(0)
        } catch (f: ProbeFailure) {
            json.append(",\"ok\":false,\"error\":\"").append(f.message!!.replace("\"", "'")).append("\"}")
            println(json)
            Runtime.getRuntime().halt(f.code)
        } catch (t: Throwable) {
            json.append(",\"ok\":false,\"error\":\"").append(t.toString().replace("\"", "'")).append("\"}")
            println(json)
            Runtime.getRuntime().halt(86)
        }
    }

    private fun fbo(json: StringBuilder) {
        GLFW.glfwDefaultWindowHints()
        GLFW.glfwWindowHint(GLFW.GLFW_CLIENT_API, GLFW.GLFW_OPENGL_API)
        GLFW.glfwWindowHint(GLFW.GLFW_CONTEXT_VERSION_MAJOR, 3)
        GLFW.glfwWindowHint(GLFW.GLFW_CONTEXT_VERSION_MINOR, 2)
        GLFW.glfwWindowHint(GLFW.GLFW_OPENGL_PROFILE, GLFW.GLFW_OPENGL_CORE_PROFILE)
        GLFW.glfwWindowHint(GLFW.GLFW_OPENGL_FORWARD_COMPAT, GLFW.GLFW_TRUE)
        GLFW.glfwWindowHint(GLFW.GLFW_VISIBLE, GLFW.GLFW_FALSE)
        GLFW.glfwWindowHint(GLFW.GLFW_FOCUSED, GLFW.GLFW_FALSE)
        GLFW.glfwWindowHint(GLFW.GLFW_FOCUS_ON_SHOW, GLFW.GLFW_FALSE)
        GLFW.glfwWindowHint(GLFW.GLFW_AUTO_ICONIFY, GLFW.GLFW_FALSE)
        GLFW.glfwWindowHint(GLFW.GLFW_COCOA_RETINA_FRAMEBUFFER, GLFW.GLFW_FALSE)
        ensure(policy() == POLICY_ACCESSORY, 87, "policy before create")

        val window = GLFW.glfwCreateWindow(320, 240, "clef-probe", 0L, 0L)
        ensure(window != 0L, 86, "glfwCreateWindow returned NULL")
        checkWindowHidden(window, json, "after_create")

        GLFW.glfwMakeContextCurrent(window)
        GLFW.glfwSwapInterval(0)
        GL.createCapabilities()
        json.append(",\"gl\":\"").append(GL11.glGetString(GL11.GL_VERSION)).append('"')

        val fbo = GL30.glGenFramebuffers()
        val rb = GL30.glGenRenderbuffers()
        GL30.glBindRenderbuffer(GL30.GL_RENDERBUFFER, rb)
        GL30.glRenderbufferStorage(GL30.GL_RENDERBUFFER, GL11.GL_RGBA8, 320, 240)
        GL30.glBindFramebuffer(GL30.GL_FRAMEBUFFER, fbo)
        GL30.glFramebufferRenderbuffer(GL30.GL_FRAMEBUFFER, GL30.GL_COLOR_ATTACHMENT0, GL30.GL_RENDERBUFFER, rb)
        val status = GL30.glCheckFramebufferStatus(GL30.GL_FRAMEBUFFER)
        ensure(status == GL30.GL_FRAMEBUFFER_COMPLETE, 86, "FBO incomplete: 0x" + Integer.toHexString(status))
        GL11.glViewport(0, 0, 320, 240)
        GL11.glClearColor(CLEAR_RGB[0] / 255f, CLEAR_RGB[1] / 255f, CLEAR_RGB[2] / 255f, 1f)
        GL11.glClear(GL11.GL_COLOR_BUFFER_BIT)

        val px = MemoryUtil.memAlloc(320 * 240 * 4)
        try {
            GL30.glBindFramebuffer(GL30.GL_READ_FRAMEBUFFER, fbo)
            GL11.glReadPixels(0, 0, 320, 240, GL11.GL_RGBA, GL11.GL_UNSIGNED_BYTE, px)
            val glError = GL11.glGetError()
            ensure(glError == GL11.GL_NO_ERROR, 86, "GL error 0x" + Integer.toHexString(glError))
            val bad =
                (0 until 320 * 240).count { i ->
                    (0 until 3).any { c -> abs((px.get(i * 4 + c).toInt() and 0xFF) - CLEAR_RGB[c]) > 1 }
                }
            json
                .append(",\"pixel0\":[")
                .append(px.get(0).toInt() and 0xFF)
                .append(',')
                .append(px.get(1).toInt() and 0xFF)
                .append(',')
                .append(px.get(2).toInt() and 0xFF)
                .append("],\"bad_pixels\":")
                .append(bad)
            ensure(bad == 0, 88, "$bad pixels differ from the clear colour")
        } finally {
            MemoryUtil.memFree(px)
        }
        GL30.glDeleteFramebuffers(fbo)
        GL30.glDeleteRenderbuffers(rb)

        checkWindowHidden(window, json, "after_readback")
        writeHandshake()
        GLFW.glfwDestroyWindow(window)
    }

    private fun checkWindowHidden(window: Long, json: StringBuilder, label: String) {
        val visible = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_VISIBLE)
        val focused = GLFW.glfwGetWindowAttrib(window, GLFW.GLFW_FOCUSED)
        val ns = GLFWNativeCocoa.glfwGetCocoaWindow(window)
        ensure(ns != 0L, 87, "no NSWindow")
        val nsVisible = bool(JNI.invokePPP(ns, sel("isVisible"), msgSend()))
        val nsKey = bool(JNI.invokePPP(ns, sel("isKeyWindow"), msgSend()))
        val policy = policy()
        val active = appActive()
        json
            .append(",\"")
            .append(label)
            .append("\":{\"glfw_visible\":")
            .append(visible)
            .append(",\"glfw_focused\":")
            .append(focused)
            .append(",\"ns_visible\":")
            .append(nsVisible)
            .append(",\"ns_key\":")
            .append(nsKey)
            .append(",\"policy\":")
            .append(policy)
            .append(",\"app_active\":")
            .append(active)
            .append('}')
        ensure(
            visible == 0 && focused == 0 && !nsVisible && !nsKey && policy == POLICY_ACCESSORY && !active,
            87,
            "window invariants failed at $label",
        )
    }

    private fun writeHandshake() {
        val path = System.getProperty("lamo.handshake")
        if (path.isNullOrBlank()) return
        try {
            val target = Path.of(path)
            val tmp = target.resolveSibling("${target.fileName}.tmp")
            Files.writeString(tmp, "probe-fbo ok\n", StandardCharsets.UTF_8)
            Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE)
        } catch (e: Exception) {
            throw ProbeFailure(86, "handshake write failed: $e")
        }
    }

    // --- Objective-C, same calls as dev.lamo.MacActivation ---

    private fun app(): Long {
        ensure(
            DynamicLinkLoader.dlopen(
                "/System/Library/Frameworks/AppKit.framework/AppKit",
                DynamicLinkLoader.RTLD_LAZY or DynamicLinkLoader.RTLD_GLOBAL,
            ) != 0L,
            86,
            "dlopen AppKit failed",
        )
        val cls = ObjCRuntime.objc_getClass("NSApplication")
        ensure(cls != 0L, 86, "NSApplication class missing")
        val app = JNI.invokePPP(cls, sel("sharedApplication"), msgSend())
        ensure(app != 0L, 86, "sharedApplication nil")
        return app
    }

    private fun setAccessoryPolicy() {
        val ok = bool(JNI.invokePPJI(app(), sel("setActivationPolicy:"), POLICY_ACCESSORY, msgSend()).toLong())
        ensure(ok && policy() == POLICY_ACCESSORY, 86, "setActivationPolicy:Accessory failed")
    }

    private fun policy(): Long = JNI.invokePPP(app(), sel("activationPolicy"), msgSend())

    private fun appActive(): Boolean = bool(JNI.invokePPP(app(), sel("isActive"), msgSend()))

    private fun sel(name: String): Long {
        val s = ObjCRuntime.sel_getUid(name)
        ensure(s != 0L, 86, "selector missing: $name")
        return s
    }

    private fun msgSend(): Long {
        val fn = ObjCRuntime.getLibrary().getFunctionAddress("objc_msgSend")
        ensure(fn != 0L, 86, "objc_msgSend missing")
        return fn
    }

    private fun bool(raw: Long): Boolean = (raw and 0xFF) != 0L

    private fun ensure(condition: Boolean, code: Int, message: String) {
        if (!condition) throw ProbeFailure(code, message)
    }

    private fun startSelfTimeout() {
        thread(isDaemon = true, name = "probe-timeout") {
            try {
                Thread.sleep(SELF_TIMEOUT_MS)
            } catch (_: InterruptedException) {
                return@thread
            }
            println("""{"ok":false,"error":"self-timeout"}""")
            Runtime.getRuntime().halt(89)
        }
    }
}
