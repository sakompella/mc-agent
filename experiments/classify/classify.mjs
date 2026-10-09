// Scores a vision model on llama.cpp's llama-server as a pi-ai classifier on the sampled eval action cases.
// pi-ai's built-in llama-cpp-classify rejects images, so this registers a small classifier API that sends the
// image through /v1/chat/completions with logprobs and reuses pi-ai's own prompt, softmax and answer helpers.
//
//   node classify.mjs --server http://127.0.0.1:8080 --cases sample.json --images ./images --out results.jsonl [--api systemone-raw]
//
// --api systemone-raw posts SystemOne requests to llama-server's native /v1/systemone, for models that llama.cpp lists
// with output modality "decisions" (d1-3B does). pi-ai's own typesafe-system-one API refuses images, so this is a plain fetch.
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { renderQuestion, labelProbabilities, answerFromProbabilities, llamaServerRoot } from "@earendil-works/pi-ai/api/llama-cpp-classify";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const server = arg("server", "http://127.0.0.1:8080");
const casesFile = arg("cases", "sample.json");
const imagesDir = arg("images", "./images");
const out = arg("out", "results.jsonl");
const modelId = arg("model", "local");
const rawSystemOne = arg("api", "") === "systemone-raw";
const temperatures = arg("temps", "1,2,4").split(",").map(Number);
const TOP_LOGPROBS = 50;
const MISSING_LOGPROB = -30;
const SYSTEM = "You answer one question about the state and the image. Reply with only the label of your answer.";

const visionClassifier = {
  async classify(model, context, options) {
    const output = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "stop", timestamp: Date.now() };
    try {
      for (const [id, question] of Object.entries(context.questions)) {
        const { content, labels, keys } = renderQuestion(context, id);
        const images = (context.images ?? []).map((i) => ({ type: "image_url", image_url: { url: `data:${i.mimeType};base64,${i.data}` } }));
        const reply = await fetch(`${llamaServerRoot(model.baseUrl)}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: model.id,
            messages: [{ role: "system", content: SYSTEM }, { role: "user", content: [...images, { type: "text", text: content }] }],
            max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: TOP_LOGPROBS,
            chat_template_kwargs: { enable_thinking: false },
          }),
        });
        if (!reply.ok) throw new Error(`llama-server ${reply.status}: ${(await reply.text()).slice(0, 200)}`);
        const top = (await reply.json()).choices[0].logprobs.content[0].top_logprobs;
        const byLabel = new Map();
        for (const { token, logprob } of top) byLabel.set(token.trim(), Math.max(logprob, byLabel.get(token.trim()) ?? -Infinity));
        const logprobs = labels.map((label) => byLabel.get(label) ?? MISSING_LOGPROB);
        output.answers[id] = answerFromProbabilities(question, keys, labelProbabilities(logprobs, options?.temperature ?? 1));
      }
    } catch (error) {
      output.stopReason = "error";
      output.errorMessage = String(error);
    }
    return output;
  },
};

const provider = createProvider({
  id: "local-llama",
  auth: { apiKey: { name: "llama.cpp", resolve: async () => ({ auth: {} }) } },
  models: [{ type: "classifier", id: modelId, name: modelId, api: "llama-cpp-vision-classify", provider: "local-llama",
             baseUrl: server,
             input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768 }],
  classifiers: { "llama-cpp-vision-classify": visionClassifier },
});
const models = createModels();
models.setProvider(provider);
const model = models.getModelOfType("classifier", "local-llama", modelId);

writeFileSync(out, "");
if (rawSystemOne) {
  // pi-ai's System One adapter refuses images, so post the SystemOne request by hand.
  for (const c of JSON.parse(readFileSync(casesFile, "utf8"))) {
    const data = readFileSync(`${imagesDir}/${c.id}.png`).toString("base64");
    const body = {
      state: c.objective, images: [`data:image/png;base64,${data}`],
      questions: { action: { type: "choice", instructions: c.text, criteria: Object.fromEntries(c.choices.map((x) => [x.id, x.description])) } },
    };
    const started = performance.now();
    const reply = await fetch(`${server}/v1/systemone`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: modelId, ...body }) });
    const json = await reply.json();
    const record = { id: c.id, category: c.category, acceptable: c.acceptable, ms: Math.round(performance.now() - started),
                     byTemperature: { 1: reply.ok ? json.answers.action : { error: JSON.stringify(json).slice(0, 300) } } };
    appendFileSync(out, JSON.stringify(record) + "\n");
    console.log(c.id, record.ms, "ms");
  }
  process.exit(0);
}
for (const c of JSON.parse(readFileSync(casesFile, "utf8"))) {
  const data = readFileSync(`${imagesDir}/${c.id}.png`).toString("base64");
  const context = {
    state: { objective: c.objective },
    images: [{ type: "image", data, mimeType: "image/png" }],
    questions: { action: { type: "choice", instructions: c.text, criteria: Object.fromEntries(c.choices.map((x) => [x.id, x.description])) } },
  };
  const record = { id: c.id, category: c.category, acceptable: c.acceptable, byTemperature: {} };
  const started = performance.now();
  for (const temperature of temperatures) {
    const result = await models.classify(model, context, { temperature });
    record.byTemperature[temperature] = result.stopReason === "error" ? { error: result.errorMessage } : result.answers.action;
  }
  record.ms = Math.round(performance.now() - started);
  appendFileSync(out, JSON.stringify(record) + "\n");
  console.log(c.id, record.ms, "ms");
}
