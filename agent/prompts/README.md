# Prompts

The text Sonnet sees. `agent/sonnet.py` reads these files at run time, and the TypeScript harnesses read the same files, so one edit changes every harness.

A variant is a pair of files. `v01` is `system.md` and `step.md`. Any other variant `NAME` is `system_NAME.md` and `step_NAME.md`. Select one with `--prompt NAME` (`python -m agent`).

## Files

- `system.md`, `system_NAME.md`. Sent as the `system` field, as is. No placeholders. The numbers in it (pulse lengths, turn angles, control names) must match `agent/sonnet.py`; `agent/tests/test_prompts.py` checks that.
- `step.md`, `step_NAME.md`. The text part of the user message, a template. The image block goes first, then this text.

## Reading a file

Read as UTF-8 and remove trailing newlines (`text.rstrip("\n")`). The files end with one newline for git. Nothing else is trimmed.

## Placeholders in step files

Written `{name}`. Replace in one pass, so a placeholder that appears inside a value is not replaced again. Do not treat any other brace as special.

| Placeholder | Value |
|---|---|
| `{objective}` | The objective text, for example `walk to the gold block`. |
| `{recent}` | The agent's last 5 steps, oldest first, one per line as `N. control amount - reason`. `amount` is empty when the control has none. With no steps the value is `(none yet)`. |
| `{notes}` | Only in variants whose system text asks for `notes`. The `notes` string from the last accepted reply, or `(none yet)`. |

Python (`Prompt.render_step`): `re.sub(r"\{(objective|recent|notes)\}", lambda m: values[m[1]], step)`. TypeScript: `step.replace(/\{(objective|recent|notes)\}/g, (_, key) => values[key])`.

## Tests

`agent/tests/fixtures/v01_requests.json` holds requests made by the v0.1 code before the prompts moved into files. `agent/tests/test_prompts.py` checks that `v01` still builds the same requests, key order and bytes included.
