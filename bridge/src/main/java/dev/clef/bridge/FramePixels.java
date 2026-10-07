package dev.clef.bridge;

/** Converts bottom-up GL RGBA bytes to top-down RGB pixels. */
final class FramePixels {
 static int[] rgbaBottomUp(byte[] pixels, int width, int height) {
  if (width < 1 || height < 1 || (long) width * height * 4 != pixels.length)
   throw new IllegalArgumentException("Invalid RGBA image dimensions");
  int[] rgb = new int[width * height];
  for (int y = 0; y < height; y++) for (int x = 0; x < width; x++) {
   int offset = (x + y * width) * 4;
   rgb[x + (height - 1 - y) * width] = ((pixels[offset] & 255) << 16)
    | ((pixels[offset + 1] & 255) << 8) | (pixels[offset + 2] & 255);
  }
  return rgb;
 }
}
