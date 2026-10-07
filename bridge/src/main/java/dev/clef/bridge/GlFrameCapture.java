package dev.clef.bridge;

import com.mojang.blaze3d.opengl.GlTexture;
import net.minecraft.client.Minecraft;
import org.lwjgl.opengl.GL32;
import java.awt.image.BufferedImage;
import java.nio.ByteBuffer;

/** One outstanding PBO. GPU completion is checked without waiting on the render thread. */
final class GlFrameCapture {
 private static int pbo, fbo, width, height;
 private static long fence, id, capturedAt;
 private static double submitMs;

 static void submit(long frameId, long at) {
  var target = Minecraft.getInstance().getMainRenderTarget();
  var texture = (GlTexture) target.getColorTexture();
  width = target.width; height = target.height;
  long start = System.nanoTime();
  int oldFbo = GL32.glGetInteger(GL32.GL_READ_FRAMEBUFFER_BINDING);
  int oldPbo = GL32.glGetInteger(GL32.GL_PIXEL_PACK_BUFFER_BINDING);
  int alignment = GL32.glGetInteger(GL32.GL_PACK_ALIGNMENT);
  int rowLength = GL32.glGetInteger(GL32.GL_PACK_ROW_LENGTH);
  int skipRows = GL32.glGetInteger(GL32.GL_PACK_SKIP_ROWS);
  int skipPixels = GL32.glGetInteger(GL32.GL_PACK_SKIP_PIXELS);
  try {
   if (pbo == 0) pbo = GL32.glGenBuffers();
   if (fbo == 0) fbo = GL32.glGenFramebuffers();
   GL32.glBindFramebuffer(GL32.GL_READ_FRAMEBUFFER, fbo);
   GL32.glFramebufferTexture2D(GL32.GL_READ_FRAMEBUFFER, GL32.GL_COLOR_ATTACHMENT0, GL32.GL_TEXTURE_2D, texture.glId(), 0);
   if (GL32.glCheckFramebufferStatus(GL32.GL_READ_FRAMEBUFFER) != GL32.GL_FRAMEBUFFER_COMPLETE)
    throw new IllegalStateException("Capture framebuffer is incomplete");
   GL32.glReadBuffer(GL32.GL_COLOR_ATTACHMENT0);
   GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, pbo);
   GL32.glBufferData(GL32.GL_PIXEL_PACK_BUFFER, (long) width * height * 4, GL32.GL_STREAM_READ);
   GL32.glPixelStorei(GL32.GL_PACK_ALIGNMENT, 1);
   GL32.glPixelStorei(GL32.GL_PACK_ROW_LENGTH, 0);
   GL32.glPixelStorei(GL32.GL_PACK_SKIP_ROWS, 0);
   GL32.glPixelStorei(GL32.GL_PACK_SKIP_PIXELS, 0);
   GL32.glReadPixels(0, 0, width, height, GL32.GL_RGBA, GL32.GL_UNSIGNED_BYTE, 0L);
   fence = GL32.glFenceSync(GL32.GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
   if (fence == 0) throw new IllegalStateException("Capture fence allocation failed");
   GL32.glFlush();
   id = frameId; capturedAt = at;
  } finally {
   GL32.glBindFramebuffer(GL32.GL_READ_FRAMEBUFFER, oldFbo);
   GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo);
   GL32.glPixelStorei(GL32.GL_PACK_ALIGNMENT, alignment);
   GL32.glPixelStorei(GL32.GL_PACK_ROW_LENGTH, rowLength);
   GL32.glPixelStorei(GL32.GL_PACK_SKIP_ROWS, skipRows);
   GL32.glPixelStorei(GL32.GL_PACK_SKIP_PIXELS, skipPixels);
   submitMs = (System.nanoTime() - start) / 1e6;
  }
 }

 static void poll() {
  if (fence == 0) return;
  int result = GL32.glClientWaitSync(fence, 0, 0);
  if (result == GL32.GL_TIMEOUT_EXPIRED) return;
  if (result == GL32.GL_WAIT_FAILED) {
   GL32.glDeleteSync(fence); fence = 0;
   ClefBridge.BUSY.set(false);
   throw new IllegalStateException("Capture fence wait failed");
  }
  long start = System.nanoTime();
  int oldPbo = GL32.glGetInteger(GL32.GL_PIXEL_PACK_BUFFER_BINDING);
  byte[] pixels = new byte[width * height * 4];
  try {
   GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, pbo);
   ByteBuffer mapped = GL32.glMapBufferRange(GL32.GL_PIXEL_PACK_BUFFER, 0, pixels.length, GL32.GL_MAP_READ_BIT);
   if (mapped == null) throw new IllegalStateException("Capture PBO mapping failed");
   try { mapped.get(pixels); }
   finally { if (!GL32.glUnmapBuffer(GL32.GL_PIXEL_PACK_BUFFER)) throw new IllegalStateException("Capture PBO data lost"); }
  } finally {
   GL32.glBindBuffer(GL32.GL_PIXEL_PACK_BUFFER, oldPbo);
   GL32.glDeleteSync(fence); fence = 0;
  }
  double readback = submitMs + (System.nanoTime() - start) / 1e6;
  final int w = width, h = height;
  final long frameId = id, at = capturedAt;
  try {
   ClefBridge.CONVERT.execute(() -> {
    try {
     int[] rgb = FramePixels.rgbaBottomUp(pixels, w, h);
     BufferedImage image = new BufferedImage(w, h, BufferedImage.TYPE_INT_RGB);
     image.setRGB(0, 0, w, h, rgb, 0, w);
     ClefBridge.newest = new ClefBridge.Frame(frameId, at, readback, image);
    } finally { ClefBridge.BUSY.set(false); }
   });
  } catch (RuntimeException e) { ClefBridge.BUSY.set(false); throw e; }
 }

 static void close() {
  if (fence != 0) GL32.glDeleteSync(fence);
  if (pbo != 0) GL32.glDeleteBuffers(pbo);
  if (fbo != 0) GL32.glDeleteFramebuffers(fbo);
  fence = 0; pbo = fbo = 0;
 }
}
