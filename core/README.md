# @lamo/core

Python-compatible JSON, numbers and text for the TypeScript packages. It has no dependencies (no Effect, better-result or TypeBox), so the workspace packages import it by name (`@lamo/core/python-json`) and `sandbox/` and `testbots/` may import it by relative path. `mcsdk/` does not import it.

- `json.ts`: the JSON value types (`Json`; `RecordJson`, with bigints past 2^53; `PythonJson`, with `PythonFloat` for Python's floats), `isFields`, `fieldOf` and `matchJson`.
- `python-json.ts`: `parseJson`, `parsePython` and `pythonDumps`, Python's `json.dumps` text with its `sort_keys`, `separators` and `indent`, and a policy for whether a number is written as an int or a float.
- `python-numbers.ts`: `round`, `repr` of a float (`pythonFloat`), `f"{x:.nf}"`, `f"{x:g}"`, `sum`, `math.fsum`, `statistics.fmean` and `statistics.median`.
- `lines.ts`: `contentLines`, the lines of a JSON-lines text that hold something; each reader keeps its own policy for a line that is not a record.
- `python-text.ts`: order by code point, `str.splitlines`, `str.strip`, `len` and slices by code point, `repr` and `str` of a JSON value.

## Tests

`core/test/properties.ts` lists each property: a Python expression and what core answers for the same case. `bun test` checks each against the answers Python gave, kept in `test/vectors/`, and, when `python3` is on PATH (`nix develop`), against Python on newly drawn cases. Both leave out a drawn case that holds a character Bun's Unicode assigns and that Python's does not know, since Python escapes such a character in `repr`. `bun core/test/freeze.ts [NAME...]` draws new cases and writes Python's answers to the vectors of the named properties (all without names); run it for a property after changing it.
