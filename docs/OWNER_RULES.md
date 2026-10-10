# Owner rules

Standing rules from the owner. Follow them unless the owner changes them.

## Goal

An agent plays Minecraft from what a normal player sees: the screenshot, an objective and its own past actions. Privileged state (coordinates, block or entity data, RCON) may be used only by the evaluator to score runs. It must never reach the model.

## Machines

- Minecraft clients run only on the M4 (`mac-a`, 32 GB). The Paper server runs in the Linux VM `mac-b-vm` on the M5 (the owner's explicit exception). Nothing Minecraft runs on the M5's macOS itself.
- The M5 is for model inference only (MLX Clef-Flash), and only when asked.
- The server is moving into a Linux VM on the M5 (mac-b-vm). See [STACK.md](STACK.md) and `../RUNBOOK.md` for the current state.

## Models

- For now there are no Jev or Jev-like decision models. Claude Sonnet 5.5 does everything in the loop. The Jev policy and backends went away with the Python agent (ADR-0018). Only the offline adapters in `eval/adapters.py` remain.
- Workers use Sonnet 5.5 at medium effort or higher for real work.
- Verify every worker's output yourself before reporting. Run the tests, read the diffs and check live state.

## Server

- Match vanilla gameplay.
- Leave exploits exploitable. Keep fixes only for plain bugs that have no gameplay use.
- Keep crash and DoS protections.
- Fast redstone (Alternate Current) is on. Anti-xray is off. bStats is on.
- Every setting that differs from the defaults is in `../server/PAPER_CONFIG.md`.

## Player name

The player is `lamo`, a play on "LM" (language model). The name lives in one place, `client/player_name.txt`. Code reads it from there.

## Commits

- Use `git -c user.name=clef-agent -c user.email=clef-agent@localhost`.
- Use Conventional Commits.
- Do not push.
- Keep secrets out of git.
- Explain the plan briefly before each chunk of work.
