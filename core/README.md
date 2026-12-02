# @lamo/core

Zero-dependency helpers for the TypeScript packages: Python-compatible JSON, numbers and text, plus safe directory copying. It has no dependencies (no Effect, better-result or TypeBox), so the workspace packages import it by name (`@lamo/core/python-json`) and `sandbox/` and `testbots/` may import it by relative path. `mcsdk/` does not import it.

- `json.ts`: the JSON value types (`Json`; `RecordJson`, with bigints past 2^53; `PythonJson`, with `PythonFloat` for Python's floats), `isFields`, `fieldOf` and `matchJson`.
- `python-json.ts`: `parseJson`, `parsePython` and `pythonDumps`, Python's `json.dumps` text with its `sort_keys`, `separators` and `indent`, and a policy for whether a number is written as an int or a float.
- `python-numbers.ts`: `round`, `repr` of a float (`pythonFloat`), `f"{x:.nf}"`, `f"{x:g}"`, `sum`, `math.fsum`, `statistics.fmean` and `statistics.median`.
- `lines.ts`: `contentLines`, the lines of a JSON-lines text that hold something; each reader keeps its own policy for a line that is not a record.
- `python-text.ts`: order by code point, `str.splitlines`, `str.strip`, `len` and slices by code point, `repr` and `str` of a JSON value.
- `copy-tree.ts`: `copyTree`, copies only directories and regular files (opening files with `O_NOFOLLOW | O_NONBLOCK` and checking `fstatSync`), skipping symlinks and special files.

## Tests

The expected answers are Python 3.14's, frozen in `test/vectors/` (ADR-0046). They are not regenerated; tag `python-final` has `core/test/freeze.ts`, which drew them.
