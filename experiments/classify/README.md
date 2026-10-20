# classify experiment

Scores local vision models as decision models on the 30 eval action cases in `sample.json` (5 per category, the sample that `agent/vote_eval.py` drew, now only in git history).

- `classify.mjs` registers a pi-ai classifier that sends the image to llama-server (`/v1/chat/completions` with logprobs) and reuses pi-ai's prompt and softmax. pi-ai's own `llama-cpp-classify` rejects images. `--api systemone-raw` posts to llama-server's native `/v1/systemone` instead.
- `score.py` scores `results/*.jsonl` next to Haiku's vote results.
- Originally run on the M5. Use one `llama-server` at a time (llama.cpp b11521, Qwen3.5-4B Q4_K_M with its F16 mmproj, d1-3B Q4_K_M with its Q8_0 mmproj), with `node classify.mjs --server http://127.0.0.1:8080 --cases sample.json --images eval/images --out results.jsonl --model <name>`. Install with `npm install @earendil-works/pi-ai` (Node 22.19 or newer).
- Results and what they mean: ../../docs/history/agent-loop-2026-10-09.md.
