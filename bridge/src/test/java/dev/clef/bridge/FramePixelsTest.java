package dev.clef.bridge;

import org.junit.jupiter.api.Test;
import java.util.Random;
import static org.junit.jupiter.api.Assertions.*;

class FramePixelsTest {
 @Test void channelsAndRowsSurviveRandomImages() {
  Random random = new Random(42);
  for (int sample = 0; sample < 200; sample++) {
   int width = random.nextInt(32) + 1, height = random.nextInt(32) + 1;
   byte[] rgba = new byte[width * height * 4]; random.nextBytes(rgba);
   int[] result = FramePixels.rgbaBottomUp(rgba, width, height);
   for (int output = 0; output < result.length; output++) {
    int x = output % width, y = output / width;
    int source = ((height - y - 1) * width + x) * 4;
    assertEquals(rgba[source] & 255, (result[output] >>> 16) & 255);
    assertEquals(rgba[source + 1] & 255, (result[output] >>> 8) & 255);
    assertEquals(rgba[source + 2] & 255, result[output] & 255);
   }
  }
 }
 @Test void ignoresAlphaAndRejectsTruncatedBuffers() {
  assertArrayEquals(new int[]{0xff8000}, FramePixels.rgbaBottomUp(new byte[]{-1,-128,0,0},1,1));
  assertThrows(IllegalArgumentException.class, () -> FramePixels.rgbaBottomUp(new byte[3],1,1));
  assertThrows(IllegalArgumentException.class, () -> FramePixels.rgbaBottomUp(new byte[0],0,1));
 }
}
