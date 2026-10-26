// BlueMap's low-res tiles (5.16: core LowresTile and LowresLayer, the web app's LowresFragmentShader). At LOD 1 a pixel is a block:
// tile (tx, tz) pixel (px, pz) is block (tx * size + px, tz * size + pz). A tile image is size + 1 wide and twice size + 1 tall: the
// colours on top, and below them each block's height (green high byte, blue low byte, 16-bit signed) and block light (red). The extra
// column and row repeat the next tiles' first, so a block's east and south neighbours are always on its own tile.
import type { Box } from './view/arena-map.ts';

export interface Tile {
  tx: number;
  tz: number;
}

export function tiles(box: Box, size: number): Tile[] {
  const out: Tile[] = [];

  for (let tx = Math.floor(box.x0 / size); tx <= Math.floor((box.x1 - 1) / size); tx++) {
    for (let tz = Math.floor(box.z0 / size); tz <= Math.floor((box.z1 - 1) / size); tz++) out.push({ tx, tz });
  }

  return out;
}

/**
 * The box's blocks from above as RGBA, one pixel a block, row by row from the north-west corner. A block a step above its east and
 * south neighbours is lighter and one below them darker, as BlueMap shades them in daylight. Blocks on no rendered tile stay clear.
 */
export function compose(box: Box, size: number, pixels: (tile: Tile) => Uint8ClampedArray | undefined): Uint8ClampedArray<ArrayBuffer> {
  const width = box.x1 - box.x0, row = size + 1, out = new Uint8ClampedArray(width * (box.z1 - box.z0) * 4);

  const height = (image: Uint8ClampedArray, px: number, pz: number): number => {
    const at = ((row + pz) * row + px) * 4, unsigned = (image[at + 1] ?? 0) * 256 + (image[at + 2] ?? 0);

    return unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
  };

  for (let bz = box.z0; bz < box.z1; bz++) {
    for (let bx = box.x0; bx < box.x1; bx++) {
      const tx = Math.floor(bx / size), tz = Math.floor(bz / size), image = pixels({ tx, tz });

      if (!image) continue;
      const px = bx - tx * size, pz = bz - tz * size, from = (pz * row + px) * 4, to = ((bz - box.z0) * width + bx - box.x0) * 4;
      const h = height(image, px, pz), shade = 255 * Math.min(0.04, Math.max(-0.2, 0.06 * (2 * h - height(image, px + 1, pz) - height(image, px, pz + 1))));

      for (let k = 0; k < 3; k++) out[to + k] = (image[from + k] ?? 0) + shade;
      out[to + 3] = image[from + 3] ?? 0;
    }
  }

  return out;
}
