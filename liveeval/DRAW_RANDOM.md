# draw-random v1

A generator belongs to one task or scene family and one integer seed. The key is the UTF-8 text `<name>:<seed>`, such as `T4:7`. The revision is not part of the key. Seeds are JavaScript safe integers, written in decimal without a plus sign.

## Algorithm

1. Take the first 16 bytes of SHA-256 of the key. Read them as four little-endian unsigned 32-bit words `s0..s3`. The all-zero state is invalid.
2. Use xoshiro128** 1.1. An output is `rotl(s1 * 5, 7) * 9`. Then update, in order, `t = s1 << 9; s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = rotl(s3, 11)`. All arithmetic wraps modulo 2^32.
3. `float()` takes outputs `a`, then `b`, and returns `((a >>> 5) * 2^26 + (b >>> 6)) / 2^53`, in [0, 1).
4. `below(n)`, for integer `1 <= n <= 2^32`, computes `limit = 2^32 - (2^32 mod n)`. Reject outputs at or above `limit`. Return the accepted output modulo `n`.
5. `int(lo, hi)` returns `lo + below(hi - lo + 1)`. Both endpoints are included. Endpoints must be safe integers and the span must fit `below`.
6. `uniform(lo, hi)` returns `lo + (hi - lo) * float()`. Endpoints and span must be finite and ordered. Equal endpoints are allowed. IEEE-754 rounding can produce `hi`.
7. `pick(items)` indexes by `below(length)`. Empty input is invalid.
8. `sample(items, count)` copies the input. For `i = 0..count-1`, choose `j = i + below(length - i)` and swap positions `i` and `j`. Return the first `count` items in draw order. Count must be an integer in [0, length]. Positions are distinct, even if input values repeat.
9. `shuffle(items)` is `sample(items, length)`. Both return a new array and leave input untouched.

The reference vector for state `[1, 2, 3, 4]` starts `11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849, 3729100597, 4258142804`. This is the xoshiro128** 1.1 vector from `rand_xoshiro`, generated with the C reference. The keyed and derived-draw vectors are in `test/draw-random.test.ts`.

Changing these rules changes draws and requires a new spec version and task revision.

## Python revisions

`src/draw-revision.ts` records the last revisions drawn by Python. Families without an explicit revision use 0 in that table. `drawRandomForRevision` refuses those revisions with `RevisionDrawnByPython`. Its message is a command to run `python_draws.py` from the immutable `python-draws` tag. The exporter reads only Python task and scene data. It does not contact the game. Its JSON includes the verifier configuration, not callbacks or runtime scoring state.

Fixed tasks (T1, T9a, T9b, T11, T12) do not request a generator. Their revisions do not change merely because the evaluator language changes. The drawing tasks and both scene families are drawn in TypeScript (`src/bench-tasks.ts`, `src/scene.ts`) one revision past Python's, and a scene names its family's revision, which goes into the task version. The runner still plays every run from the Python draws until the orchestration migration in [#188](https://github.com/sakompella/mc-agent-tampering/issues/188) switches it to TypeScript. The `play` stage of the comparison harness (`tools/src/compare/README.md`) proves the TypeScript tasks, scenes and verifiers against Python's.
