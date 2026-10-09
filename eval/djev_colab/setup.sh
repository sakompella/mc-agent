#!/usr/bin/env bash
# Colab G4: vLLM (djev-spark stack) + djev structured server + quick tunnel.
set -uo pipefail
RELAY="$1"
D=/content/djev; L=$D/logs; mkdir -p $L
exec >>$L/setup.log 2>&1
stage() { echo "$(date -u +%FT%TZ) $*" | tee -a $L/stage.log; }
report() { # name file
  curl -fsS -m 20 -X POST --data-binary @"$2" "$RELAY/report/$1" >/dev/null 2>&1 || true; }
reporter() {
  while true; do
    for f in stage setup install download vllm server tunnel replay; do
      [ -f $L/$f.log ] && { tail -c 6000 $L/$f.log > $L/.t_$f; report $f.log $L/.t_$f; }
    done
    nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv > $L/.smi 2>&1; report smi.txt $L/.smi
    [ -f $D/public.json ] && report public.json $D/public.json
    [ -f $D/replay.jsonl ] && report replay.jsonl $D/replay.jsonl
    sleep 15
  done
}
reporter & echo $! > $D/reporter.pid

stage "start"
curl -fsSL "$RELAY/overlay_vllm.py" -o $D/overlay_vllm.py || { stage "fetch overlay FAILED"; exit 1; }
nvidia-smi > $L/.nv 2>&1; cat $L/.nv; df -h /content | tail -1; free -g | head -2; nproc
DRV=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1 | cut -d. -f1)
CU=cu130; VSUF=""; [ "${DRV:-0}" -lt 580 ] && { CU=cu129; VSUF=".cu129"; }
stage "driver $DRV -> $CU"

VLLM_BASE=e9757321527ca1ecd514c07c1418dd2c53da3d19
VLLM_REF=2751ece02505565231a1368b21f43825a1637192
DJEV_REF=e5841cf
MODEL_REPO=snowicarus/diffusiongemma-26b-djev-v10-step160
MODEL_REV=858cc14441718ff52ea4dd6c9491d5316cc9834f
MODEL=$D/model

(
  set -e
  pip install -q uv
  uv venv -q -p 3.12 $D/venv
  . $D/venv/bin/activate
  uv pip install "vllm==0.29.1rc1.dev573+ge97573215$VSUF" \
     --extra-index-url https://wheels.vllm.ai/$VLLM_BASE/$CU --torch-backend=$CU --index-strategy unsafe-best-match
  uv pip install "huggingface_hub[hf_xet]"
  git init -q $D/fork && cd $D/fork
  git remote add origin https://github.com/mmastrac/vllm.git
  git fetch -q --depth 1 origin $VLLM_REF && git fetch -q --depth 1 origin $VLLM_BASE
  git checkout -q $VLLM_REF
  git diff --name-only $VLLM_BASE $VLLM_REF -- vllm > changed.txt
  git diff --name-only --diff-filter=A $VLLM_BASE $VLLM_REF -- vllm > added.txt
  cat changed.txt
  python $D/overlay_vllm.py $D/fork $VLLM_BASE
  git clone -q https://github.com/mmastrac/djev.git $D/djevsrc && git -C $D/djevsrc checkout -q $DJEV_REF
  python -c "import vllm, torch; print('vllm', vllm.__version__, 'torch', torch.__version__, torch.cuda.get_device_name(0))"
) > $L/install.log 2>&1 &
INSTALL=$!
(
  set -e
  pip install -q "huggingface_hub[hf_xet]"
  hf download $MODEL_REPO --revision $MODEL_REV --local-dir $MODEL
  du -sh $MODEL
) > $L/download.log 2>&1 &
DOWNLOAD=$!
wget -q -O $D/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x $D/cloudflared
wait $INSTALL || { stage "install FAILED"; exit 1; }
stage "install ok"
wait $DOWNLOAD || { stage "download FAILED"; exit 1; }
stage "download ok"

. $D/venv/bin/activate
CANVAS=${CANVAS:-256}
DIFFUSION_CONFIG='{"canvas_length": 256, "max_samples": 32, "canvas_length_per_batch_size": [[1, 2, 256], [3, 6, 128], [7, 32, 64]]}'
stage "vllm starting"
nohup vllm serve $MODEL --served-model-name dgemma --trust-remote-code \
  ${LM_ONLY---language-model-only} --async-scheduling \
  --max-num-seqs 16 --max-model-len 8192 \
  --attention-backend TRITON_ATTN --gpu-memory-utilization 0.90 \
  --kv-cache-memory $(( 4 * 1073741824 )) \
  --max-logprobs 128 --enable-prefix-caching \
  --reasoning-parser gemma4 \
  --diffusion-config "$DIFFUSION_CONFIG" \
  --override-generation-config '{"max_new_tokens": null}' \
  --port 8010 > $L/vllm.log 2>&1 &
echo $! > $D/vllm.pid
for i in $(seq 1 360); do
  curl -fs -m 2 http://127.0.0.1:8010/health >/dev/null && break
  kill -0 $(cat $D/vllm.pid) 2>/dev/null || { stage "vllm exited"; exit 1; }
  sleep 5
done
curl -fs -m 2 http://127.0.0.1:8010/health >/dev/null || { stage "vllm not healthy"; exit 1; }
stage "vllm ready"

export API_KEY=$(python -c 'import secrets; print(secrets.token_urlsafe(24))')
nohup python $D/djevsrc/structured_server.py --upstream http://127.0.0.1:8010 --model dgemma \
  --tokenizer $MODEL --canvas 256 --port 8011 --max-samples 32 --constrained --engine-samples \
  > $L/server.log 2>&1 &
echo $! > $D/server.pid
for i in $(seq 1 60); do curl -fs -m 2 http://127.0.0.1:8011/health >/dev/null && break; sleep 2; done
stage "server up"
nohup $D/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8011 > $L/tunnel.log 2>&1 &
echo $! > $D/tunnel.pid
for i in $(seq 1 60); do
  URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' $L/tunnel.log | head -1); [ -n "$URL" ] && break; sleep 2; done
python - "$URL" <<EOF > $D/public.json
import json, os, sys; print(json.dumps({"url": sys.argv[1], "api_key": os.environ["API_KEY"]}))
EOF
echo "$API_KEY" > $D/api_key; chmod 600 $D/api_key $D/public.json
stage "tunnel ready"
