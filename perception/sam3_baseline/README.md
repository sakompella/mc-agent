# Zero-shot SAM 3.1 baseline on Minecraft frames

Status: the detector direction was dropped on 2026-10-18. The agent gets entities from the mod's entities-in-view read and hazards from the height grid, with no detector training or fine-tuning. This benchmark stays as a dated reference; its scored rows are in `eval/DECISION_MODELS.md` section 2.

Throwaway benchmark of Meta's SAM 3.1 (`facebook/sam3.1`, text-prompted concept segmentation) on
Minecraft screenshots, no fine-tuning. Third perception baseline after `perception/rfdetr_baseline/`
(stock RF-DETR, COCO head) and a YOLOE-26 zero-shot run (`perception/zeroshot_baseline/`, not in git). Findings are in `FINDINGS.md`.

Own uv environment (Python 3.12, torch 2.14). Nothing is installed into other envs.

Licence: SAM 3.1 weights and code are under Meta's **SAM License** (custom, not AGPL): redistribution and
derivative works stay under that licence, a research publication must acknowledge SAM, and military,
weapons and sanctioned uses are excluded. The checkpoint is gated; accept the licence on the Hugging Face
repo and pass the token through the environment (`HF_TOKEN`). Never commit weights, the HF cache or logs.

## How SAM 3.1 runs on a Mac

`facebookresearch/sam3` `main` is CUDA-only (hard-coded `.cuda()`). `facebook/sam3.1` is a bare checkpoint
(`sam3.1_multiplex.pt`, 3.5 GB) with no Hugging Face Transformers class. Open pull request
[facebookresearch/sam3#627](https://github.com/facebookresearch/sam3/pull/627) adds MPS and CPU support for the
SAM 3.1 multiplex predictor; `pyproject.toml` pins its head commit (`c5a0282`). The diff was read before use
(device selection, `.cuda()` replacements, a lazy triton import; no network or process calls).

SAM 3.1's changes (Object Multiplex) are for video tracking. The detector that answers a text prompt on one
image is the detector half of the multiplex predictor, and `sam3_baseline/model.py` drives that directly:

- the image is encoded once per frame, then each text prompt is one grounding pass against it
- confidence is `sigmoid(pred_logits)`. This checkpoint trains joint box scores, so the logits already contain the
  presence score. `Sam3Processor` multiplies by the presence score again and would double-count it.
- bf16 autocast stays on (the 3.1 multiplex path casts features to bf16 itself)

## Frames

Same two sets as the other baselines: `eval/images/` (168 labelled 640x360 scenes) and the decision frames of
`logs/runs/*/frames/`. `sam3_baseline/frames.py` is `rfdetr_baseline/frames.py` unchanged.

## Run

```sh
huggingface-cli download facebook/sam3.1 sam3.1_multiplex.pt config.json   # HF_TOKEN in the environment, HF_HOME inside the sandbox dir
UV_PROJECT_ENVIRONMENT=<dir>/.venv-sam3 uv sync --frozen
HF_HUB_OFFLINE=1 PYTORCH_ENABLE_MPS_FALLBACK=0 uv run --frozen python -m sam3_baseline.detect \
    --checkpoint <path>/sam3.1_multiplex.pt --device mps --out ../../logs/sam3/<timestamp> \
    [--frames-file stage/frames.jsonl]        # staged frames, as in the YOLOE README
```

`--prompt-batch` runs several prompts as one grounding batch. On the M5 (16 GB) the default of 20 was far
slower than 1 (memory pressure), so use 1.

Analysis. The shared RF-DETR analyser runs with `--detector sam3.1-mps --mask-hud`, then the SAM-specific one:

```sh
PYTHONPATH=../rfdetr_baseline python -m rfdetr_baseline.analyze $OUT --detector sam3.1-mps --mask-hud
PYTHONPATH=../rfdetr_baseline python -m sam3_baseline.evaluate $OUT --detector sam3.1-mps
```

The eval questions (hostile mob visible, hazard, gold side) are not scored by either: `eval/score.py --detections $OUT/sam3.1-mps.jsonl` scores them with the decision models' scorer (`eval/DECISION_MODELS.md`, section 2).

`evaluate` needs the main checkout's `logs/runs` and `liveeval` (it rebuilds each run's scene from its family and
seed and projects the gold block and lava pools into the frame with the server's pose at capture time).

## Output (per run directory)

`frames.jsonl`; `sam3.1-mps.jsonl` rows `{frame_id, detector, latency_ms, encode_ms, ground_ms, detections}` with
detections `{cls, name, conf, box, mask_area}` (mask area in pixels of the source frame, from the low-resolution
mask); `.meta.json`; `overlays/`; `analysis_hudmask.json`; `sam3_eval.json`.
