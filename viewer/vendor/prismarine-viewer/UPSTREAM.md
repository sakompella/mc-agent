# Upstream: prismarine-viewer

- Repository: https://github.com/PrismarineJS/prismarine-viewer
- Commit: `8a3ce60b40f1ff7a26422a8f8904fbedbe808688`
- Licence: MIT, copyright 2020 PrismarineJS (`LICENSE`, copied from the repository root at that commit).

| File here | Upstream path |
| --- | --- |
| `models.js` | `viewer/lib/models.js` |
| `modelsBuilder.js` | `viewer/lib/modelsBuilder.js` |
| `atlas.js` | `viewer/lib/atlas.js` |
| `missing_texture.png` | `viewer/lib/missing_texture.png` (read by `atlas.js`) |
| `LICENSE` | `LICENSE` |

## Local patches

Only `models.js` is patched, so that the browser bundle can load it as an ES module without pulling in all of minecraft-data:

1. Line 1: `const { Vec3 } = require('vec3')` became `import { Vec3 } from 'vec3'`.
2. Line 3: `const tints = require('minecraft-data')('1.16.2').tints` became `import tints from '../minecraft-data/tints.json'`, the same 1.16.2 table vendored in `../minecraft-data/`.
3. Last line: `module.exports = { getSectionGeometry }` became `export { getSectionGeometry }`.

`modelsBuilder.js` and `atlas.js` are unchanged. They stay CommonJS and run only under bun at asset build time (`scripts/build-assets.ts`).

Check the patches with:

```sh
diff <(curl -s https://raw.githubusercontent.com/PrismarineJS/prismarine-viewer/8a3ce60b40f1ff7a26422a8f8904fbedbe808688/viewer/lib/models.js) models.js
```

## Local additions

The `*.d.ts` files next to the JS files are ours. They type the parts of the upstream API the viewer calls.

## Lint

This folder is upstream JavaScript, so `.oxlintrc.json` ignores `viewer/vendor/**`, as it does for `tools/oxlint/anti-slop/`.
