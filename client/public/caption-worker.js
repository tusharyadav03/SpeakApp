// ─── Live captions: speech-to-text in the host's browser ────────────────────
// Runs the open Whisper speech model inside a Web Worker, so nothing has to be
// installed and no audio is sent to a paid service. For every piece of speech
// it works out WHICH LANGUAGE is being spoken and writes down what was said.
//
// The library and the model are downloaded once (then kept by the browser):
//   library  cdn.jsdelivr.net   @huggingface/transformers (pinned version)
//   model    huggingface.co     onnx-community/whisper-*
//
// Messages in:   {type:'load', quality: 'base'|'small'}
//                {type:'run', id, audio: Float32Array(16 kHz), lang, hint, allowed, interim}
// Messages out:  {type:'progress', pct} {type:'ready', device, quality}
//                {type:'result', id, text, lang, prob, ms, interim}
//                {type:'error', id?, message, fatal?}

const LIB = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2";

let T = null;
let processor = null;
let tokenizer = null;
let model = null;
let langTokens = null; // [[code, tokenId], …]
let chain = Promise.resolve(); // one job at a time

const post = (m) => self.postMessage(m);

function progressReporter() {
  const files = new Map();
  let last = -1;
  return (e) => {
    if (!e || !e.file || !/\.onnx/.test(e.file)) return;
    if (e.status === "progress" && e.total) files.set(e.file, [e.loaded || 0, e.total]);
    else if (e.status === "done") {
      const f = files.get(e.file);
      if (f) f[0] = f[1];
    } else return;
    let loaded = 0;
    let total = 0;
    for (const [l, t] of files.values()) {
      loaded += l;
      total += t;
    }
    const pct = total ? Math.min(99, Math.floor((loaded / total) * 100)) : 0;
    if (pct !== last) {
      last = pct;
      post({ type: "progress", pct });
    }
  };
}

const MODELS = {
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
};

// What to try, best first. The graphics card (WebGPU) runs the heavy half of
// the model many times faster than the CPU; where it is missing or fails the
// plain CPU build is used, which works everywhere but is slower.
async function plans(quality) {
  let gpu = false;
  let f16 = false;
  try {
    const adapter = self.navigator?.gpu && (await self.navigator.gpu.requestAdapter());
    gpu = !!adapter;
    f16 = !!adapter?.features?.has("shader-f16");
  } catch {
    gpu = false;
  }
  const list = [];
  if (quality === "small" && gpu && f16) {
    list.push({
      quality: "small",
      device: "webgpu",
      dtype: { encoder_model: "fp16", decoder_model_merged: "q4" },
    });
  }
  if (gpu) {
    list.push({
      quality: "base",
      device: { encoder_model: "webgpu", decoder_model_merged: "wasm" },
      dtype: { encoder_model: f16 ? "fp16" : "fp32", decoder_model_merged: "q8" },
    });
  }
  list.push({ quality: "base", device: "wasm", dtype: "q8" });
  return list;
}

async function load({ quality }) {
  T = await import(/* @vite-ignore */ LIB);
  T.env.allowLocalModels = false;
  let lastErr = null;
  for (const plan of await plans(quality)) {
    const modelId = MODELS[plan.quality];
    try {
      post({ type: "progress", pct: 0 });
      processor = await T.AutoProcessor.from_pretrained(modelId);
      tokenizer = await T.AutoTokenizer.from_pretrained(modelId);
      model = await T.WhisperForConditionalGeneration.from_pretrained(modelId, {
        device: plan.device,
        dtype: plan.dtype,
        progress_callback: progressReporter(),
      });
      const map = model.generation_config.lang_to_id || {};
      langTokens = Object.entries(map).map(([tok, id]) => [tok.replace(/[<|>]/g, ""), id]);
      // The first run compiles the model. Doing it now makes the first real
      // caption fast, and proves this setup actually works on this device.
      const probe = new Float32Array(16000);
      const { input_features } = await processor(probe);
      await detectLanguage(input_features, null);
      await transcribe(probe, "en", 1, input_features);
      post({ type: "ready", device: plan.device === "wasm" ? "wasm" : "webgpu", quality: plan.quality });
      return;
    } catch (e) {
      lastErr = e;
      try { await model?.dispose?.(); } catch { /* nothing to release */ }
      model = null;
    }
  }
  throw lastErr || new Error("The speech model could not be loaded");
}

function disposeAll(obj) {
  for (const v of Object.values(obj || {})) {
    try {
      if (v && typeof v.dispose === "function") v.dispose();
    } catch {
      /* already released */
    }
  }
}

// Which language is this? One decoder step: the model's first output is a
// language tag, so the most likely tag among the allowed ones is the answer.
async function detectLanguage(input_features, allowed) {
  const sot = model.generation_config.decoder_start_token_id;
  const ids = new T.Tensor("int64", BigInt64Array.from([BigInt(sot)]), [1, 1]);
  const out = await model({ input_features, decoder_input_ids: ids });
  const logits = out.logits.data;
  const pool = allowed && allowed.length ? langTokens.filter(([c]) => allowed.includes(c)) : langTokens;
  let best = "en";
  let bestV = -Infinity;
  for (const [code, id] of pool) {
    const v = Number(logits[id]);
    if (v > bestV) {
      bestV = v;
      best = code;
    }
  }
  let sum = 0;
  for (const [, id] of pool) sum += Math.exp(Number(logits[id]) - bestV);
  disposeAll(out);
  return { lang: best, prob: sum > 0 ? 1 / sum : 0 };
}

async function transcribe(audio, lang, seconds, features) {
  const input_features = features || (await processor(audio)).input_features;
  const out = await model.generate({
    input_features,
    language: lang,
    task: "transcribe",
    // A limit tied to the length of the audio stops the model from rambling
    // when it mishears noise (some scripts need several tokens per word).
    max_new_tokens: Math.min(224, 40 + Math.ceil(seconds * 16)),
  });
  const text = tokenizer.batch_decode(out, { skip_special_tokens: true })[0] || "";
  if (out && typeof out.dispose === "function") out.dispose();
  return text.trim();
}

async function run({ id, audio, lang, hint, allowed, interim }) {
  const t0 = performance.now();
  const seconds = audio.length / 16000;
  const { input_features } = await processor(audio);
  let use = lang && lang !== "auto" ? lang : null;
  let prob = 1;
  if (!use) {
    // Short interim guesses reuse the language already found for this speaker.
    if (interim && hint) use = hint;
    else {
      const det = await detectLanguage(input_features, allowed);
      prob = det.prob;
      // Change an established language only on strong evidence.
      const switchOk = det.prob >= 0.7 && seconds >= 2;
      use = !hint || det.lang === hint || switchOk ? det.lang : hint;
    }
  }
  const text = await transcribe(audio, use, seconds, input_features);
  if (input_features && typeof input_features.dispose === "function") input_features.dispose();
  post({ type: "result", id, text, lang: use, prob, ms: Math.round(performance.now() - t0), interim: !!interim });
}

self.onmessage = (e) => {
  const m = e.data || {};
  if (m.type === "load") {
    chain = chain.then(() => load(m)).catch((err) => {
      post({ type: "error", fatal: true, message: String(err?.message || err) });
    });
  } else if (m.type === "run") {
    chain = chain.then(() => {
      if (!model) throw new Error("not loaded");
      return run(m);
    }).catch((err) => {
      post({ type: "error", id: m.id, message: String(err?.message || err) });
    });
  }
};
