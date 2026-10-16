# Upstream: minecraft-data

- Repository: https://github.com/PrismarineJS/minecraft-data
- Commit: `201ca802a1b2c968b02e7fa5b31dd74e8bff3d8b`
- File: `data/pc/1.16.2/tints.json`, unchanged. Identical to the copy in the `minecraft-data` npm package 3.117.0.
- Licence: MIT. See `LICENSE`.

prismarine-viewer's `models.js` reads this table for biome tints of grass, foliage, water and redstone. The rest of minecraft-data is not needed in the browser, so only this file is vendored. Biomes added after 1.16.2 (for example `cherry_grove` or `pale_garden`) are not in it and get the table's default tint.

The newer `data/pc/1.21.11/tints.json` has a different shape (no `default`, colour 0 for colormap-driven biomes), so `models.js` cannot use it as is.
