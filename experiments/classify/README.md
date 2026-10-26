# classify experiment

Scores local vision models as decision models on the 30 eval action cases in `sample.json` (5 per category, the sample that `agent/vote_eval.py` drew, now only in git history).

- `classify.mjs` registered a pi-ai classifier that sent the image to llama-server (`/v1/chat/completions` with logprobs) and reused pi-ai's prompt and softmax. pi-ai's own `llama-cpp-classify` rejects images. `--api systemone-raw` posted to llama-server's native `/v1/systemone` instead. The experiment is finished and nothing ran it since, so the script and its `package.json` were deleted (#120); git history keeps them.
- `score.py`, which scored `results/*.jsonl` next to Haiku's vote results, was deleted with the other one-offs (#175); git history keeps it.
- It ran on the M5, one `llama-server` at a time (llama.cpp b11521, Qwen3.5-4B Q4_K_M with its F16 mmproj, d1-3B Q4_K_M with its Q8_0 mmproj).
- Results and what they mean: ../../docs/history/agent-loop-2026-10-09.md.
