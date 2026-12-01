# 0046. The project is TypeScript; Python left at tag `python-final`

- Status: accepted

## Context

The evaluator, the run viewer and the host tools were rewritten in TypeScript stage by stage (issues #169 and #189), each stage checked against the Python it replaced. Keeping both meant two programs per job, a Python test suite, Ruff and a Python in the dev shell, and the comparison harness that kept them in step (#190).

## Decision

The tracked code is TypeScript on Bun, Kotlin for the JVM (ADR-0025) and shell. No program, test or check of ours is Python. The last commit with Python is tag `python-final`.

- Two Python files stay, because each runs inside another project's Python and not ours: `liveeval/harbor_check.py` checks a Harbor export with Harbor's own code, in an interpreter that has the pinned Harbor release; `sandbox/probe/probe.py` runs inside the probe container image for the isolation tests.
- `training/` is an isolated uv project that runs inside Tinker's Python (`tinker`, `tinker-cookbook`, pinned there): it counts and renders distillation examples in Inkling's tokenizer and trains through Tinker. No other package imports it, and the merge gate does not run it.
- Output that must match what Python wrote (JSON text, numbers, line splits, dates, diffs) is checked against Python's answers frozen before it left (`core/test/vectors/`, `run-viewer/test/server/vectors/`). They are not regenerated.
- Task and scene revisions drawn by Python are reproduced from tag `python-draws`; TypeScript draws only later revisions (`liveeval/DRAW_RANDOM.md`).
- A server host runs `setup-server` as one file bundled by `bun build` and needs Bun, not a checkout's `node_modules`. On a Linux host with Nix, `server/run.sh` pins Bun as it pins the JDK.

## Consequences

- The dev shell, the merge gate and the pre-commit hook have no Python step.
- A Python behaviour not captured in the frozen vectors can no longer be asked of Python in this tree; check out `python-final` for it.
