# Stock RF-DETR baseline on Minecraft frames

Status: the detector direction was dropped on 2026-10-18. The agent gets entities from the mod's entities-in-view read and hazards from the height grid, with no detector training or fine-tuning. This benchmark stays as a dated reference; its scored rows are in `eval/DECISION_MODELS.md` section 2.

Throwaway benchmark of Roboflow's pretrained RF-DETR (COCO weights, no fine-tuning)
on Minecraft screenshots. Findings are in `FINDINGS.md` here (copy at `_research/rfdetr_baseline.md`, which is gitignored).
RF-DETR is Roboflow's detector. YOLO is Ultralytics; it is not used here.

Own uv environment (`rfdetr` 1.11.2, torch 2.14, Python 3.14). Nothing is installed into other envs.
Weights download on first use to `~/.roboflow/models/` (Nano 349 MB). They are not in the repo.

## Frames

- `eval/images/`: 168 labeled 640x360 screenshots (obstacle, hazard, hostile, perception, ...). Labels come from `eval/manifest.jsonl`.
- `logs/runs/*/frames/`: the frames the agent saw in live runs, in decision order (2107 frames from 65 runs when this was written on 2026-10-16, more now; none of this needs the game). Where a run has `server.jsonl`, analysis uses per-tick player pose and damage events as ground truth for camera and body motion.

## Run

Needs the main checkout's `logs/runs` (found through `git rev-parse --git-common-dir`). Run from this directory.

```sh
OUT=../../logs/rfdetr/$(date +%Y%m%d-%H%M%S)   # logs/ is gitignored
for device in mps cpu; do
  for model in nano small; do
    uv run python -m rfdetr_baseline.detect --model $model --device $device --out $OUT \
      $( [ $device = cpu ] && echo --no-overlays )
  done
done
uv run python -m rfdetr_baseline.analyze $OUT          # writes analysis.json
uv run python -m rfdetr_baseline.analyze $OUT --mask-hud   # analysis_hudmask.json, drops hotbar, hand, crosshair boxes
uv run python -m rfdetr_baseline.montage $OUT rfdetr-nano-mps   # crops per detected class
```

Run the benchmark while nothing heavy is using the machine; the latency numbers include whatever else is running.
`detect` records the load average in `<detector>.meta.json`. Check it before trusting a latency row: the 2026-10-16 M4 rows ran at load 9 to 50 and are inflated.

## Running on another host (the M5)

Stage frames flat as `images/<frame_id with / replaced by _>.png` next to a `frames.jsonl` whose `path` is the file name, copy this directory over, make a separate venv (`UV_PROJECT_ENVIRONMENT=.venv-rfdetr uv sync --frozen`) and run:

```sh
uv run --frozen python -m rfdetr_baseline.detect --model nano --device mps --out out/<name> \
  --frames-file rfdetr_m5_stage/frames.jsonl --weights-dir weights --no-overlays
```

Copy `out/<name>` back and analyse it on the M4 with the original `frames.jsonl` (the staged one has relative paths). The 2026-10-16 M5 run lives in `~/sandbox/clef-minecraft-bench/rfdetr-baseline` with its own `.venv-rfdetr`; Clef's and d1's environments were not touched.

## Output (per run directory)

- `frames.jsonl`: one row per frame (`frame_id`, `source`, `path`, `run`, `index`, `t_ms`, `labels`).
- `<detector>.jsonl` (for example `rfdetr-nano-mps.jsonl`): one row per frame: `frame_id`, `detector`, `latency_ms`, `detections` (`cls`, `name`, `conf`, `box` xyxy in source pixels). Detections are kept down to confidence 0.05.
- `<detector>.meta.json`: threshold, load time, warm-up, torch version, load average.
- `overlays/<detector>/*.png`: boxes with confidence >= 0.1 (red >= 0.5, yellow below). All eval frames, every 10th run frame.
- `montages/<detector>/<class>.png`: crops of what each class fired on.
- `analysis.json`: latency, class counts, mob hits, scene class rates, temporal stability, change signal.

Another detector (fine-tuned RF-DETR, a VLM that returns boxes) slots in by writing the same `<detector>.jsonl` rows and running `analyze --detector <name>`.

The eval questions (hostile mob visible, hazard, gold side) are not scored here. `eval/score.py --detections <run dir>/<detector>.jsonl` scores the same rows with the decision models' scorer, and `eval/DECISION_MODELS.md` (section 2) holds the table. `analyze` keeps what only a detector has: classes, boxes, stability, change signal, latency.

## Method notes

- Latency is the warm wall time of `model.predict(PIL image)`: resize, normalise, forward, postprocess. Five warm-up passes, load time excluded, MPS synchronised before and after.
- Frames are 640x360. RF-DETR squashes them to a square (Nano 384, Small 512). Boxes are scaled back to source pixels.
- The DETR head has no NMS, so low-confidence output holds near-duplicate boxes. Analysis dedupes with class-aware NMS (IoU 0.7) and reports raw counts too.
