// Asks the same recorded frame N times with and without `thinking.display: "summarized"`, interleaved, and writes every call to a file.
// Usage: bun run scripts/thinking_probe.ts [N=20] [OUT=/tmp/thinking_probe.json]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apiKeyFromModelsFile, buildRequest, ENDPOINT_URL, SONNET_5_5 } from "../src/model.ts";
import { loadPrompts } from "../src/prompt.ts";

const N = Number(process.argv[2] ?? 20);
const key = apiKeyFromModelsFile();
const prompts = loadPrompts();
const image = readFileSync(join(import.meta.dir, "..", "test", "fixtures", "lava-start.png"));
const base = buildRequest(SONNET_5_5, prompts, { objective: "walk to the gold block", memory: [], owner: [], image });
const variants: Record<string, object> = { omitted_default: base, summarized: { ...base, thinking: { type: "adaptive", display: "summarized" } } };
const rows: any[] = [];
for (let i = 0; i < N; i++) {
  for (const [name, body] of Object.entries(variants)) {
    const t0 = performance.now();
    const res = await fetch(`${ENDPOINT_URL}/v1/messages`, { method: "POST", headers: { "x-api-key": key, Authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(body) });
    const ms = performance.now() - t0;
    const json: any = await res.json();
    const blocks = (json.content ?? []).map((b: any) => ({ type: b.type, chars: (b.thinking ?? b.text ?? "").length }));
    const thinking = (json.content ?? []).filter((b: any) => b.type === "thinking");
    rows.push({ variant: name, i, status: res.status, ms, usage: json.usage, blocks, thinkingText: thinking.map((b: any) => b.thinking), text: (json.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join(""), stop: json.stop_reason, error: res.ok ? undefined : JSON.stringify(json).slice(0, 300) });
  }
}
await Bun.write(process.argv[3] ?? "/tmp/thinking_probe.json", JSON.stringify(rows, null, 1));
console.log("done", rows.length);
