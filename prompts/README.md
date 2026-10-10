# Prompts

The text Sonnet sees. Both TypeScript harnesses (`agent-ts/`, `agent-ts-blocking/`) read these files at run time, so one edit changes both. The removed Python loop read the same files.

A variant is a pair of files. `v01` is `system.md` and `step.md`. They hold v0.1's exact text and are pinned by the golden requests in the tests, so new wording goes into a new variant instead. Any other variant `NAME` is `system_NAME.md` and `step_NAME.md`. Select one with `--prompt NAME` (`bun run agent-ts/src/main.ts`).

## Files

- `system.md`, `system_NAME.md`. Sent as the `system` field, as is. No placeholders. The numbers in it (pulse lengths, turn angles, control names) must match `agent-ts/src/controls.ts`; `agent-ts/test/prompt.test.ts` checks that for every variant.
- `step.md`, `step_NAME.md`. The text part of the user message, a template. The image block goes first, then this text.

## Reading a file

Read as UTF-8 and remove trailing newlines (`text.replace(/\n+$/, "")`). The files end with one newline for git. Nothing else is trimmed.

## Placeholders in step files

Written `{name}`. Replace in one pass, so a placeholder that appears inside a value is not replaced again. Do not treat any other brace as special.

| Placeholder | Value |
|---|---|
| `{objective}` | The objective text, for example `walk to the gold block`. |
| `{recent}` | The agent's last 5 steps, oldest first, one per line as `N. control amount - reason`. `amount` is empty when the control has none. With no steps the value is `(none yet)`. |
| `{notes}` | Only in variants whose system text asks for `notes` (`general_notes`). The removed Python loop filled it from the last accepted reply. Neither TypeScript harness keeps notes: `agent-ts/` always fills `(none yet)` and `agent-ts-blocking/` refuses the variant. |

TypeScript: `step.replace(/\{(objective|recent|notes)\}/g, (_, key) => values[key])`.

## Tests

`agent-ts/test/fixtures/v01_requests.json` is frozen. It holds requests made by the v0.1 Python code before the prompts moved into files, and nothing regenerates it. `agent-ts/test/prompt.test.ts` checks that `v01` still builds the same requests, key order and bytes included.
