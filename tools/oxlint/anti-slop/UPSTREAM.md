# Upstream: anti-slop

- Source: https://github.com/dmmulroy/anti-slop (MIT)
- Commit: `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b` (2026-09-10)
- Installed by: the `install-anti-slop` skill at the same commit, kept in `.agents/skills/install-anti-slop/`.

## Installed paths

- `tools/oxlint/anti-slop/` is a byte-for-byte copy of `skills/install-anti-slop/assets/anti-slop/` at the commit above. This includes `vendor/eslint-stylistic/` with its own `LICENSE` and `UPSTREAM.md`.
- `.oxlintrc.json` registers `./tools/oxlint/anti-slop/index.ts` and sets every generic rule, plus `oxc/no-accumulating-spread`, to `error`.
- `.oxlintrc.json` registers `./tools/oxlint/anti-slop/effect/index.ts` in an `overrides` entry for the Bun workspace packages (`liveeval/`, `run-viewer/`, `tools/`) only, with all five Effect rules at `error`.
- The root `package.json` pins `oxlint` and `@oxlint/plugins` at `1.87.0`.

## Deviations

None in the vendored files.

Config differences from the skill's defaults: `node_modules`, `logs`, `backups` and `_research` are added to `ignorePatterns`. The Effect rules apply to the workspace packages only, not repo-wide: `sandbox/`, `mcsdk/`, `testbots/` and `viewer/` do not use Effect, and `prefer-effect-match` would ask them to replace chained ternaries with Effect's `Match`.

## Updating

Follow `.agents/skills/install-anti-slop/references/update.md`. The commit above is the recoverable base for a three-way merge.
