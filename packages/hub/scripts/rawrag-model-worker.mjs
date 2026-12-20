import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import * as ort from "onnxruntime-web/wasm";

const require = createRequire(import.meta.url);
const MAX_SEQ_LEN = 512;
const MAX_QUERY_PAIR_LEN = 128;
const EMBED_BATCH_SIZE = 8;
const RERANK_BATCH_SIZE = 4;

const wasmPath = require.resolve("onnxruntime-web/ort-wasm-simd-threaded.wasm");
let wasmInitMode = "single";

function resolveWasmThreads() {
  const envVal = Number(process.env.KULO_RAWRAG_WASM_THREADS);
  if (Number.isInteger(envVal) && envVal >= 1) return Math.min(16, envVal);
  const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(8, Math.floor((cores || 2) / 2)));
}

function fallbackSingleThreadOrtWasm() {
  ort.env.wasm.wasmPaths = undefined;
  ort.env.wasm.wasmBinary = fs.readFileSync(wasmPath);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = "error";
  wasmInitMode = "single";
}

function initOrtWasm() {
  const threads = resolveWasmThreads();
  ort.env.wasm.proxy = false;
  ort.env.logLevel = "error";
  if (threads > 1) {
    ort.env.wasm.wasmBinary = undefined;
    ort.env.wasm.wasmPaths = path.dirname(wasmPath) + "/";
    ort.env.wasm.numThreads = threads;
    wasmInitMode = "threaded";
  } else {
    fallbackSingleThreadOrtWasm();
  }
}

async function createSessionWithFallback(modelBytes) {
  try {
    return await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
  } catch (err) {
    if (wasmInitMode === "threaded" && ort.env.wasm.numThreads > 1) {
      fallbackSingleThreadOrtWasm();
      return await ort.InferenceSession.create(modelBytes, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
    }
    throw err;
  }
}

function loadUnigramTokenizer(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const vocab = raw?.model?.vocab;
  if (!Array.isArray(vocab) || !vocab.length) {
    throw new Error("Invalid tokenizer.json: missing model.vocab");
  }
  const special = new Map();
  if (Array.isArray(raw?.added_tokens)) {
    for (const tok of raw.added_tokens) {
      if (tok && typeof tok.content === "string" && typeof tok.id === "number") {
        special.set(tok.content, tok.id);
      }
    }
  }
  const bosId = special.get("<s>") ?? 0;
  const padId = special.get("<pad>") ?? 1;
  const eosId = special.get("</s>") ?? 2;
  const unkId = typeof raw?.model?.unk_id === "number" ? raw.model.unk_id : (special.get("<unk>") ?? 3);

  const pieces = new Map();
  let maxLen = 1;
  let minScore = 0;
  for (let i = 0; i < vocab.length; i++) {
    const entry = vocab[i];
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const piece = entry[0];
    const score = typeof entry[1] === "number" && Number.isFinite(entry[1]) ? entry[1] : -10;
    if (score < minScore) minScore = score;
    if (piece.length > 0 && !special.has(piece)) {
      const chars = Array.from(piece);
      if (chars.length > maxLen) maxLen = chars.length;
      if (!pieces.has(piece)) pieces.set(piece, { id: i, score });
    }
  }
  const unkPenalty = minScore - 10;

  function normalizeForMetaspace(text) {
    const collapsed = String(text ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
    if (!collapsed) return "";
    return "\u2581" + collapsed.replace(/ /g, "\u2581");
  }

  function encodeCore(text) {
    const norm = normalizeForMetaspace(text);
    if (!norm) return [];
    const chars = Array.from(norm);
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const prev = new Int32Array(n + 1).fill(-1);
    const tokId = new Int32Array(n + 1).fill(unkId);
    best[0] = 0;

    for (let i = 0; i < n; i++) {
      const base = best[i];
      if (base === -Infinity) continue;
      let matchedAny = false;
      const limit = Math.min(n, i + maxLen);
      let sub = "";
      for (let j = i; j < limit; j++) {
        sub += chars[j];
        const hit = pieces.get(sub);
        if (hit) {
          matchedAny = true;
          const cand = base + hit.score;
          if (cand > best[j + 1]) {
            best[j + 1] = cand;
            prev[j + 1] = i;
            tokId[j + 1] = hit.id;
          }
        }
      }
      if (!matchedAny) {
        const cand = base + unkPenalty;
        if (cand > best[i + 1]) {
          best[i + 1] = cand;
          prev[i + 1] = i;
          tokId[i + 1] = unkId;
        }
      }
    }

    const rev = [];
    for (let pos = n; pos > 0;) {
      const id = tokId[pos];
      if (id !== unkId || rev[rev.length - 1] !== unkId) rev.push(id);
      pos = prev[pos];
      if (pos < 0) break;
    }
    rev.reverse();
    return rev;
  }

  return {
    bosId,
    padId,
    eosId,
    unkId,
    encodeSingle(text, maxLen = MAX_SEQ_LEN) {
      const core = encodeCore(text).slice(0, Math.max(1, maxLen - 2));
      return [bosId, ...core, eosId];
    },
    encodePair(query, doc, maxLen = MAX_SEQ_LEN) {
      const qCore = encodeCore(query).slice(0, Math.min(MAX_QUERY_PAIR_LEN, maxLen - 6));
      const docBudget = Math.max(1, maxLen - 4 - qCore.length);
      const dCore = encodeCore(doc).slice(0, docBudget);
      return [bosId, ...qCore, eosId, eosId, ...dCore, eosId];
    },
  };
}

function buildBatchFeeds(sequences, padId, inputNames) {
  const batch = sequences.length;
  let seqLen = 0;
  for (const s of sequences) if (s.length > seqLen) seqLen = s.length;
  const ids = new BigInt64Array(batch * seqLen);
  const mask = new BigInt64Array(batch * seqLen);
  for (let b = 0; b < batch; b++) {
    const seq = sequences[b];
    const rowOff = b * seqLen;
    for (let t = 0; t < seqLen; t++) {
      if (t < seq.length) {
        ids[rowOff + t] = BigInt(seq[t]);
        mask[rowOff + t] = 1n;
      } else {
        ids[rowOff + t] = BigInt(padId);
        mask[rowOff + t] = 0n;
      }
    }
  }
  const feeds = {
    input_ids: new ort.Tensor("int64", ids, [batch, seqLen]),
    attention_mask: new ort.Tensor("int64", mask, [batch, seqLen]),
  };
  if (inputNames.includes("token_type_ids")) {
    feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(batch * seqLen), [batch, seqLen]);
  }
  return { feeds, batch, seqLen, mask };
}

function meanPoolAndNormalize(outputTensor, mask, batch, seqLen) {
  const dims = outputTensor.dims;
  const data = outputTensor.data;
  if (dims.length === 2) {
    const dim = dims[1];
    const out = [];
    for (let b = 0; b < batch; b++) {
      const off = b * dim;
      let normSq = 0;
      for (let d = 0; d < dim; d++) normSq += data[off + d] * data[off + d];
      const inv = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 0;
      const vec = new Array(dim);
      for (let d = 0; d < dim; d++) vec[d] = data[off + d] * inv;
      out.push(vec);
    }
    return { dim, vectors: out };
  }
  const dim = dims[2];
  const out = [];
  for (let b = 0; b < batch; b++) {
    const sum = new Float64Array(dim);
    let count = 0;
    for (let t = 0; t < seqLen; t++) {
      if (mask[b * seqLen + t] === 0n) continue;
      count += 1;
      const off = (b * seqLen + t) * dim;
      for (let d = 0; d < dim; d++) sum[d] += data[off + d];
    }
    const denom = count > 0 ? count : 1;
    let normSq = 0;
    for (let d = 0; d < dim; d++) {
      sum[d] /= denom;
      normSq += sum[d] * sum[d];
    }
    const inv = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 0;
    const vec = new Array(dim);
    for (let d = 0; d < dim; d++) vec[d] = sum[d] * inv;
    out.push(vec);
  }
  return { dim, vectors: out };
}

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

const slots = { embedding: null, rerank: null };

async function releaseSlot(role) {
  const cur = slots[role];
  slots[role] = null;
  if (cur?.session?.release) await cur.session.release().catch(() => {});
}

async function handle(req) {
  if (req.op === "load") {
    const role = req.role === "rerank" ? "rerank" : "embedding";
    if (slots[role]?.dir === req.dir && slots[role]?.mode === req.mode) {
      return { ok: true, dim: slots[role].dim, inputNames: slots[role].session.inputNames };
    }
    await releaseSlot(role);
    const modelPath = path.join(req.dir, "model_quantized.onnx");
    const tokPath = path.join(req.dir, "tokenizer.json");
    const tokenizer = loadUnigramTokenizer(tokPath);
    const modelBytes = fs.readFileSync(modelPath);
    const session = await createSessionWithFallback(modelBytes);
    let dim = 0;
    if (role === "embedding") {
      const seq = [tokenizer.encodeSingle(req.mode === "e5" ? "query: ping" : "ping", 32)];
      const { feeds, batch, seqLen, mask } = buildBatchFeeds(seq, tokenizer.padId, session.inputNames);
      const outMap = await session.run(feeds);
      const firstOut = outMap[session.outputNames[0]];
      dim = meanPoolAndNormalize(firstOut, mask, batch, seqLen).dim;
    } else {
      const seq = [tokenizer.encodePair("ping", "ping", 32)];
      const { feeds } = buildBatchFeeds(seq, tokenizer.padId, session.inputNames);
      await session.run(feeds);
    }
    slots[role] = { dir: req.dir, mode: req.mode, tokenizer, session, dim };
    return { ok: true, dim, inputNames: session.inputNames };
  }

  if (req.op === "embed") {
    const slot = slots.embedding;
    if (!slot) throw new Error("Embedding session not loaded");
    const prefix = slot.mode === "e5" ? (req.inputType === "query" ? "query: " : "passage: ") : "";
    const texts = Array.isArray(req.texts) ? req.texts : [];
    if (!texts.length) return { ok: true, dim: slot.dim, vectors: [] };
    const reqMaxLen = Number(req.maxLen);
    const maxLen = Number.isFinite(reqMaxLen) && reqMaxLen >= 32 ? Math.min(MAX_SEQ_LEN, Math.trunc(reqMaxLen)) : MAX_SEQ_LEN;
    const encoded = texts.map((t, index) => ({
      index,
      seq: slot.tokenizer.encodeSingle(prefix + String(t ?? ""), maxLen),
    }));
    if (encoded.length > 1) {
      encoded.sort((a, b) => a.seq.length - b.seq.length || a.index - b.index);
    }
    const vectors = new Array(texts.length);
    let dim = slot.dim;
    for (let i = 0; i < encoded.length; i += EMBED_BATCH_SIZE) {
      const slice = encoded.slice(i, i + EMBED_BATCH_SIZE);
      const seqs = slice.map((item) => item.seq);
      const { feeds, batch, seqLen, mask } = buildBatchFeeds(seqs, slot.tokenizer.padId, slot.session.inputNames);
      const outMap = await slot.session.run(feeds);
      const tensor = outMap.sentence_embedding ?? outMap.last_hidden_state ?? outMap[slot.session.outputNames[0]];
      const pooled = meanPoolAndNormalize(tensor, mask, batch, seqLen);
      dim = pooled.dim;
      for (let b = 0; b < slice.length; b++) {
        vectors[slice[b].index] = pooled.vectors[b];
      }
    }
    return { ok: true, dim, vectors };
  }

  if (req.op === "rerank") {
    const slot = slots.rerank;
    if (!slot) throw new Error("Rerank session not loaded");
    const query = String(req.query ?? "");
    const docs = Array.isArray(req.documents) ? req.documents : [];
    if (!docs.length) return { ok: true, scores: [] };
    const reqMaxLen = Number(req.maxLen);
    const maxLen = Number.isFinite(reqMaxLen) && reqMaxLen >= 64 ? Math.min(MAX_SEQ_LEN, Math.trunc(reqMaxLen)) : MAX_SEQ_LEN;
    const encoded = docs.map((d, index) => ({
      index,
      seq: slot.tokenizer.encodePair(query, String(d ?? ""), maxLen),
    }));
    if (encoded.length > 1) {
      encoded.sort((a, b) => a.seq.length - b.seq.length || a.index - b.index);
    }
    const scores = new Array(docs.length);
    for (let i = 0; i < encoded.length; i += RERANK_BATCH_SIZE) {
      const slice = encoded.slice(i, i + RERANK_BATCH_SIZE);
      const seqs = slice.map((item) => item.seq);
      const { feeds, batch } = buildBatchFeeds(seqs, slot.tokenizer.padId, slot.session.inputNames);
      const outMap = await slot.session.run(feeds);
      const tensor = outMap.logits ?? outMap[slot.session.outputNames[0]];
      const cols = tensor.dims.length >= 2 ? tensor.dims[tensor.dims.length - 1] : 1;
      for (let b = 0; b < batch; b++) {
        let score;
        if (cols === 1) {
          score = sigmoid(Number(tensor.data[b]));
        } else {
          const a = Number(tensor.data[b * cols]);
          const c = Number(tensor.data[b * cols + 1]);
          const max = Math.max(a, c);
          const ea = Math.exp(a - max), ec = Math.exp(c - max);
          score = ec / (ea + ec);
        }
        scores[slice[b].index] = score;
      }
    }
    return { ok: true, scores };
  }

  if (req.op === "unload") {
    if (req.role === "all" || req.role === "embedding") await releaseSlot("embedding");
    if (req.role === "all" || req.role === "rerank") await releaseSlot("rerank");
    return { ok: true };
  }

  throw new Error(`Unsupported worker op: ${String(req.op)}`);
}

initOrtWasm();

if (process.argv.includes("--self-test")) {
  process.stdout.write(JSON.stringify({ ok: true, wasm: true }) + "\n");
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    let id = null;
    try {
      const req = JSON.parse(trimmed);
      id = req.id ?? null;
      const res = await handle(req);
      process.stdout.write(JSON.stringify({ id, ...res }) + "\n");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stdout.write(JSON.stringify({ id, ok: false, error: message }) + "\n");
    }
  });
});

rl.on("close", () => {
  void chain.finally(async () => {
    await releaseSlot("embedding");
    await releaseSlot("rerank");
    process.exit(0);
  });
});
