package dev.lamo

import com.mojang.blaze3d.opengl.GlTexture
import net.minecraft.client.Minecraft
import org.lwjgl.opengl.GL32

/** One outstanding PBO. GPU completion is checked without waiting on the render thread. */
internal object GlFrameCapture {
    private val PACK_PARAMETERS = listOf(GL32.GL_PACK_ALIGNMENT, GL32.GL_PACK_ROW_LENGTH, GL32.GL_PACK_SKIP_ROWS, GL32.GL_PACK_SKIP_PIXELS)

    private var pbo = 0
    private var fbo = 0
    private var width = 0
    private var height = 0
    private var fence = 0L
    private var id = 0L
    private var capturedAt = 0L
    private var screenId = 0L
    private var screenReport: ScreenReport? = null
    private var camera: CameraAngles? = null
    private var inBlock: InBlock? = null
    private var position: Position? = null
    private var submitMs = 0.0

    fun submit(frameId: Long, at: Long, screen: Long, report: ScreenReport?, angles: CameraAngles?, feetInBlock: InBlock?, feetPosition: Position?) {
        val target = Minecraft.getInstance().mainRenderTarget
        val texture = target.colorTexture as GlTexture
        width = target.width
        height = target.height
        val start = System.nanoTime()
        val oldFbo = GL32.glGetInteger(GL32.GL_READ_FRAMEBUFFER_BINDING)
        val oldPbo = GL32.glGetInteger(GL32.GL_PIXEL_PACK_BUFFER_BINDING)
        val packState = PACK_PARAMETERS.map { it to GL32.glGetInteger(it) }
        try {
            if (pbo == 0) pbo = GL32.glGenBuffers()
            if (fbo == 0) fbo = GL32.glGenFramebuffers()
            GL32.glBindFramebuffer(GL32.GL_READ_FRAMEBUFFER, fbo)
            GL32.glFramebufferTexture2D(GL32.GL_READ_FRAMEBUFFER, GL32.GL_COLOR_ATTACHMENT0, GL32.GL_TEXTURE_2D, texture.glId(), 0)
            check(GL32.glCheckFramebufferStatus(GL32.GL_READ_FRAMEBUFFER) == GL32.GL_FRAMEBUFFER_COMPLETE) { "Capture framebuffer is incomplete" }
            GL32.glReadBuffer(GL32.GL_COLOR_ATTACHMENT0)
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, pbo)
            GL32.glBufferData(GL32.GL_PIXEL_PACK_BUFFER, width.toLong() * height * 4, GL32.GL_STREAM_READ)
            GL32.glPixelStorei(GL32.GL_PACK_ALIGNMENT, 1)
            GL32.glPixelStorei(GL32.GL_PACK_ROW_LENGTH, 0)
            GL32.glPixelStorei(GL32.GL_PACK_SKIP_ROWS, 0)
            GL32.glPixelStorei(GL32.GL_PACK_SKIP_PIXELS, 0)
            GL32.glReadPixels(0, 0, width, height, GL32.GL_RGBA, GL32.GL_UNSIGNED_BYTE, 0L)
            fence = GL32.glFenceSync(GL32.GL_SYNC_GPU_COMMANDS_COMPLETE, 0)
            check(fence != 0L) { "Capture fence allocation failed" }
            GL32.glFlush()
            id = frameId
            capturedAt = at
            screenId = screen
            screenReport = report
            camera = angles
            inBlock = feetInBlock
            position = feetPosition
        } finally {
            GL32.glBindFramebuffer(GL32.GL_READ_FRAMEBUFFER, oldFbo)
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo)
            for ((parameter, value) in packState) GL32.glPixelStorei(parameter, value)
            submitMs = (System.nanoTime() - start) / 1e6
        }
    }

    fun poll() {
        if (fence == 0L) return
        val result = GL32.glClientWaitSync(fence, 0, 0)
        if (result == GL32.GL_TIMEOUT_EXPIRED) return
        if (result == GL32.GL_WAIT_FAILED) {
            GL32.glDeleteSync(fence)
            fence = 0
            Lamo.busy.set(false)
            throw IllegalStateException("Capture fence wait failed")
        }
        val start = System.nanoTime()
        val oldPbo = GL32.glGetInteger(GL32.GL_PIXEL_PACK_BUFFER_BINDING)
        val pixels = ByteArray(width * height * 4)
        try {
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, pbo)
            val mapped =
                GL32.glMapBufferRange(GL32.GL_PIXEL_PACK_BUFFER, 0, pixels.size.toLong(), GL32.GL_MAP_READ_BIT)
                    ?: throw IllegalStateException("Capture PBO mapping failed")
            try {
                mapped.get(pixels)
            } finally {
                check(GL32.glUnmapBuffer(GL32.GL_PIXEL_PACK_BUFFER)) { "Capture PBO data lost" }
            }
        } finally {
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo)
            GL32.glDeleteSync(fence)
            fence = 0
        }
        val readback = submitMs + (System.nanoTime() - start) / 1e6
        val w = width
        val h = height
        val frameId = id
        val at = capturedAt
        val screen = screenId
        val report = screenReport
        val angles = camera
        val feetInBlock = inBlock
        val feetPosition = position
        try {
            Lamo.convert.execute {
                try {
                    val start = System.nanoTime()
                    val image = FramePixels.image(FramePixels.rgbaBottomUp(pixels, w, h), w, h)
                    Lamo.newest = Lamo.Frame(frameId, at, readback, (System.nanoTime() - start) / 1e6, image, screen, report, angles, feetInBlock, feetPosition)
                } finally {
                    Lamo.busy.set(false)
                }
            }
        } catch (e: RuntimeException) {
            Lamo.busy.set(false)
            throw e
        }
    }

    fun close() {
        if (fence != 0L) GL32.glDeleteSync(fence)
        if (pbo != 0) GL32.glDeleteBuffers(pbo)
        if (fbo != 0) GL32.glDeleteFramebuffers(fbo)
        fence = 0
        pbo = 0
        fbo = 0
    }
}
