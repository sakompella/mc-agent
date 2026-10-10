# Upstream: anti-slop

- Source: https://github.com/dmmulroy/anti-slop (MIT)
- Commit: `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b` (2026-09-10)
- Installed by: the `install-anti-slop` skill at the same commit, kept in `.agents/skills/install-anti-slop/`.

## Installed paths

- `tools/oxlint/anti-slop/` is a byte-for-byte copy of `skills/install-anti-slop/assets/anti-slop/` at the commit above. This includes `vendor/eslint-stylistic/` with its own `LICENSE` and `UPSTREAM.md`.
- `.oxlintrc.json` registers `./tools/oxlint/anti-slop/index.ts` and sets every generic rule, plus `oxc/no-accumulating-spread`, to `error`.
- `package.json` and `bun.lock` at the repo root hold lint tooling only. `oxlint` and `@oxlint/plugins` are pinned at `1.87.0`.

## Deviations

None in the vendored files. The Effect rules in `effect/` are copied but not registered, because no package declares `effect` as a direct dependency.

Config differences from the skill's defaults: `node_modules`, `logs`, `backups` and `_research` are added to `ignorePatterns`.

## Updating

Follow `.agents/skills/install-anti-slop/references/update.md`. The commit above is the recoverable base for a three-way merge.
