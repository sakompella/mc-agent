"""SAM 3.1 text-prompted detector over single images.

Wraps the detector half of the SAM 3.1 multiplex predictor (facebook/sam3.1). The video predictor
re-encodes the image for every text prompt; here the image is encoded once and all prompts are run
as one batch of grounding queries against it, which is the same computation the tracker performs
per prompt.

Scores. The SAM 3.1 detector sets `supervise_joint_box_scores`, so `pred_logits` already contain the
presence score. The confidence is sigmoid(pred_logits). `Sam3Processor` (the SAM 3 image helper)
multiplies by the presence score again, which double-counts it for this checkpoint; it is not used.
"""

import os
import time
from dataclasses import dataclass

import numpy as np
import torch
from PIL import Image


@dataclass(frozen=True)
class Timing:
    encode_ms: float
    ground_ms: float


class Sam3Detector:
    RESOLUTION = 1008

    def __init__(self, checkpoint: str | None, device: str, prompt_batch: int, min_conf: float):
        os.environ["SAM3_DEVICE"] = device  # read once, when sam3.device_utils is imported
        from sam3.device_utils import bf16_autocast
        from sam3.model.data_misc import FindStage
        from sam3.model_builder import build_sam3_multiplex_video_predictor

        self.device = torch.device(device)
        self.autocast = bf16_autocast
        self.FindStage = FindStage
        predictor = build_sam3_multiplex_video_predictor(checkpoint_path=checkpoint)
        self.detector = predictor.model.detector
        self.prompt_batch = prompt_batch
        self.min_conf = min_conf
        self.mean = torch.tensor([0.5, 0.5, 0.5], device=self.device).view(1, 3, 1, 1)

    def sync(self) -> None:
        if self.device.type == "mps":
            torch.mps.synchronize()

    def _prepare(self, image: Image.Image) -> torch.Tensor:
        resized = image.convert("RGB").resize((self.RESOLUTION, self.RESOLUTION), Image.Resampling.BILINEAR)
        tensor = torch.from_numpy(np.asarray(resized)).to(self.device).permute(2, 0, 1)[None].float() / 255.0
        return (tensor - self.mean) / 0.5

    def _find_stage(self, n: int):
        zeros = torch.zeros(n, dtype=torch.long, device=self.device)
        return self.FindStage(
            img_ids=zeros,
            text_ids=torch.arange(n, dtype=torch.long, device=self.device),
            input_boxes=None,
            input_boxes_mask=None,
            input_boxes_label=None,
            input_points=None,
            input_points_mask=None,
        )

    @torch.inference_mode()
    def detect(self, image: Image.Image, prompts: list[str]) -> tuple[list[dict], Timing]:
        width, height = image.size
        det = self.detector
        self.sync()
        start = time.perf_counter()
        with self.autocast():
            backbone_out = det.backbone.forward_image(self._prepare(image))
            self.sync()
            encoded = time.perf_counter()
            detections: list[dict] = []
            for lo in range(0, len(prompts), self.prompt_batch):
                chunk = prompts[lo : lo + self.prompt_batch]
                backbone_out.update(det.backbone.forward_text(chunk, device=self.device))
                out = det.forward_grounding(
                    backbone_out=backbone_out,
                    find_input=self._find_stage(len(chunk)),
                    geometric_prompt=det._get_dummy_prompt(num_prompts=len(chunk)),
                    find_target=None,
                )
                detections += self._rows(out, chunk, lo, width, height)
        self.sync()
        end = time.perf_counter()
        detections.sort(key=lambda d: -d["conf"])
        return detections, Timing((encoded - start) * 1000, (end - encoded) * 1000)

    def _rows(self, out: dict, chunk: list[str], offset: int, width: int, height: int) -> list[dict]:
        conf = out["pred_logits"].float().sigmoid().squeeze(-1)  # (prompts, queries)
        boxes = out["pred_boxes_xyxy"].float() * torch.tensor([width, height, width, height], device=conf.device)
        masks = out["pred_masks"]  # (prompts, queries, h, w) logits
        rows = []
        for p, q in (conf >= self.min_conf).nonzero().tolist():
            mask = masks[p, q]
            rows.append(
                {
                    "cls": offset + p,
                    "name": chunk[p],
                    "conf": round(float(conf[p, q]), 4),
                    "box": [round(float(v), 1) for v in boxes[p, q]],
                    "mask_area": int(round(float((mask > 0).float().mean()) * width * height)),
                }
            )
        return rows

