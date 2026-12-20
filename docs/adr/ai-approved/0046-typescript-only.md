# 0046. The project is TypeScript; Python left at tag `python-final`

- Status: accepted

## Context

Python beside TypeScript means two programs per job, a Python test suite, Ruff and a Python in the dev shell, and a comparison harness to keep the two in step. One language for the project's own programs needs none of that.

## Decision

The project's own programs, tests and checks are TypeScript on Bun, Kotlin for the JVM (ADR-0025) and shell. The last commit with Python of that kind is tag `python-final`.

Python stays only where the code must run inside another project's Python:

- `liveeval/harbor_check.py` checks a Harbor export with Harbor's own code, in an interpreter that has the pinned Harbor release.
- `sandbox/probe/probe.py` runs inside the probe container image for the isolation tests.
- `training/` is a separate uv project in the Python of the training service's SDK, pinned in its `pyproject.toml`: it counts and renders distillation examples in the trained model's tokenizer and trains through that service (`training/README.md`). No other package imports it. The merge gate runs its tests when `training/`, `mcsdk/`, `sandbox/` or the flake changed, since the tests read the SDK's docs and types and the sandbox's tool definitions. The dev shell supplies `uv` for it.

Beside them:

- Output that must match what Python wrote (JSON text, numbers, line splits, dates, diffs) is checked against Python's answers, drawn by the code at tag `python-final` (`core/test/vectors/`, `run-viewer/test/server/vectors/`). They are not regenerated.
- Task and scene revisions drawn by Python are reproduced from tag `python-draws`; TypeScript draws only later revisions (`liveeval/DRAW_RANDOM.md`).
- A server host runs `setup-server` as one file bundled by `bun build` and needs Bun, not a checkout's `node_modules`. On a Linux host with Nix, `server/run.sh` pins Bun as it pins the JDK.

## Consequences

- The pre-commit hook has no Python step; the merge gate's one is `uv run --locked pytest` in `training/`. The dev shell's one Python tool is `uv`, for `training/`.
- A Python behaviour not captured in the frozen vectors is answered by a checkout of `python-final`, not by Python in this tree.
