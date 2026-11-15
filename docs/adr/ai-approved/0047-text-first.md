# 0047. The agent plays from text first; frames available, not required

- Status: accepted
- Date: 2026-10-29
- Approved by: none yet (agent decision, recording Aditya's statement of 2026-10-29)
- Amended by an agent, 2026-11-15, recording Aditya's statement of that day: frames are available but not required, and code can play without them (#245).

## Context

The project began vision first: the frame was the agent's main input, and structured reads were hints beside it. The reads then grew one at a time under ADR-0030: the open screen and HUD, menu slots, the hotbar, the camera's pitch and yaw, the feet's position within their block, the turn and displacement an action reports and whether a move was blocked, events, and the helper reads, on by default since 2026-10-29. Aditya, 2026-10-29: "we pivoted to basically slightly more complicated kbm to runebench style (from vision first -> text)". RuneBench's agent plays from the game's state as text through a small set of actions. Aditya, 2026-11-15: orient around code with no vision; frames are a crutch at most.

## Decision

The agent plays from text first, RuneBench style, with input at keyboard-and-mouse level.

- **Text first.** What the agent reads first is structured text: each observation's open screen, HUD, hotbar, menu slots and carried stack, camera and in-block position; what each action reports (`turn`, `moved`, `blocked`); chat and the other events; and the helper reads (crosshair target, entities in view, height grid), on unless a run spec turns them off (ADR-0030, ADR-0042).
- **Keyboard-and-mouse input**, a little richer than RuneBench's actions: `move`, `look`, `aim`, `interact` and `gui.click` (ADR-0034, ADR-0039). The agent still writes its own behaviour on top (ADR-0042).
- **Frames available, not required; code can play without them.** The fair text reads must be enough for agent code to perceive the visible game and write its own behaviour. By default every observation carries its frame, and its pixels on request, and the main loop sees one when its code saves it and `read` opens it (ADR-0042, "Images"). A run spec's `agent.frames: false` withholds every image from agent code and model calls; the client still draws frames for the text reads and the evaluator still records them. The manifest records the switch, so runs with and without frames are different conditions.
- **Core reports plumbing; porcelain may report state.** ADR-0044's rule, that an action reports that its input went out and not its effect, covers `mcsdk.core`. Results in two stages, the input and then the state and changes that followed, are porcelain, in a new tier, `mcsdk.bot` (Aditya, 2026-10-29).
- **The fairness line is unchanged** (ADR-0030): only what a player sees on screen. No coordinates, nothing out of view or behind what is drawn, and nothing F3 shows beyond the camera's pitch and yaw and the in-block position. A new text read passes ADR-0030's structured-read tests and needs the user's approval.

Apart from `mcsdk.bot`, this changes no production default; it states the stance the defaults already have. The human-approved ADRs it touches (ADR-0012, ADR-0030, ADR-0042, ADR-0044) were reworded to match, approved by Aditya, 2026-10-29.

## Consequences

- A gap the agent reports in what it can know is answered with a fair text read where one passes ADR-0030, not with advice to look harder at frames. A capability that only a frame gives is a missing read.
- Pixel perception stays measurable (the offline set at tag `eval-final`, ADR-0017) but is no longer the main question.
