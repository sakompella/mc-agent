package dev.lamo

import com.mojang.blaze3d.opengl.GlTexture
import net.minecraft.client.Minecraft
import org.lwjgl.opengl.GL32

/** One outstanding PBO, started only for a capture that reads pixels back. GPU completion is checked without waiting on the render thread. */
internal object GlFrameCapture {
    private val PACK_PARAMETERS = listOf(GL32.GL_PACK_ALIGNMENT, GL32.GL_PACK_ROW_LENGTH, GL32.GL_PACK_SKIP_ROWS, GL32.GL_PACK_SKIP_PIXELS)

    private var pbo = 0
    private var fbo = 0
    private var width = 0
    private var height = 0
    private var fence = 0L
    private var pending: Lamo.FrameMeta? = null
    private var submitMs = 0.0
    private var submittedAt = 0L

    /** Far past any readback. While one is awaited no frame is captured, so a fence that never signals would stop them all. */
    private const val READBACK_LIMIT_NANOS = 1_000_000_000L

    /**
     * The read-back bytes, kept from one readback to the next. The convert thread is done with them before it clears [Lamo.busy], and no capture reads pixels
     * back while that is set.
     */
    private var pixels = ByteArray(0)

    fun submit(frame: Lamo.FrameMeta) {
        val target = Minecraft.getInstance().mainRenderTarget
        val texture = checkNotNull(target.colorTexture) as GlTexture
        width = target.width
        height = target.height
        val start = System.nanoTime()
        submittedAt = start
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
            GL32.glBufferData(GL32.GL_PIXEL_PACK_BUFFER, width.toLong() * height * FramePixels.BYTES_PER_PIXEL, GL32.GL_STREAM_READ)
            GL32.glPixelStorei(GL32.GL_PACK_ALIGNMENT, 1)
            GL32.glPixelStorei(GL32.GL_PACK_ROW_LENGTH, 0)
            GL32.glPixelStorei(GL32.GL_PACK_SKIP_ROWS, 0)
            GL32.glPixelStorei(GL32.GL_PACK_SKIP_PIXELS, 0)
            GL32.glReadPixels(0, 0, width, height, GL32.GL_RGBA, GL32.GL_UNSIGNED_BYTE, 0L)
            fence = GL32.glFenceSync(GL32.GL_SYNC_GPU_COMMANDS_COMPLETE, 0)
            check(fence != 0L) { "Capture fence allocation failed" }
            GL32.glFlush()
            pending = frame
        } finally {
            GL32.glBindFramebuffer(GL32.GL_READ_FRAMEBUFFER, oldFbo)
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo)
            for ((parameter, value) in packState) GL32.glPixelStorei(parameter, value)
            submitMs = (System.nanoTime() - start) / NANOS_PER_MS
        }
    }

    fun poll() {
        if (fence == 0L) return
        val result = GL32.glClientWaitSync(fence, 0, 0)
        if (result == GL32.GL_TIMEOUT_EXPIRED) {
            if (System.nanoTime() - submittedAt > READBACK_LIMIT_NANOS) dropReadback()
            return
        }
        if (result == GL32.GL_WAIT_FAILED) {
            GL32.glDeleteSync(fence)
            fence = 0
            Lamo.busy.set(false)
            error("Capture fence wait failed")
        }
        val start = System.nanoTime()
        val oldPbo = GL32.glGetInteger(GL32.GL_PIXEL_PACK_BUFFER_BINDING)
        val size = width * height * FramePixels.BYTES_PER_PIXEL
        if (pixels.size != size) pixels = ByteArray(size)
        val bytes = pixels
        try {
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, pbo)
            val mapped = GL32.glMapBufferRange(GL32.GL_PIXEL_PACK_BUFFER, 0, bytes.size.toLong(), GL32.GL_MAP_READ_BIT) ?: error("Capture PBO mapping failed")
            try {
                mapped.get(bytes)
            } finally {
                check(GL32.glUnmapBuffer(GL32.GL_PIXEL_PACK_BUFFER)) { "Capture PBO data lost" }
            }
        } finally {
            GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo)
            GL32.glDeleteSync(fence)
            fence = 0
        }
        val readback = submitMs + (System.nanoTime() - start) / NANOS_PER_MS
        val w = width
        val h = height
        val meta = checkNotNull(pending)
        try {
            Lamo.convert.execute {
                try {
                    val start = System.nanoTime()
                    val image = FramePixels.image(FramePixels.rgbaBottomUp(bytes, w, h), w, h)
                    Lamo.newestPicture = Lamo.Frame(meta, readback, (System.nanoTime() - start) / NANOS_PER_MS, image)
                } finally {
                    Lamo.busy.set(false)
                }
            }
        } catch (@Suppress("TooGenericExceptionCaught") e: RuntimeException) { // rethrown after the busy flag is released
            Lamo.busy.set(false)
            throw e
        }
    }

    /** Gives up on the readback in flight, so that the next frame can be captured, with a buffer of its own. */
    private fun dropReadback() {
        close()
        Lamo.busy.set(false)
        Lamo.LOG.warn("A readback did not finish within a second: its picture is dropped")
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
