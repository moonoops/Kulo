import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as P from "@kulo/protocol";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { embedWithProvider, rerankWithProvider, RawRagClientError } from "../packages/hub/src/rawrag-client.js";
import { downloadPresetToDir } from "../packages/hub/src/rawrag-local-cache.js";
import {
  DEFAULT_LOCAL_EMBEDDING_PRESET, DEFAULT_LOCAL_RERANK_PRESET,
  isAllowedModelDownloadHost, LOCAL_EMBEDDING_PRESETS, LOCAL_RERANK_PRESETS, LocalRawRagRuntime,
  type LocalRawRagPresetSpec,
} from "../packages/hub/src/rawrag-local-runtime.js";
import { createHubFixture, sendAndWait, textTurn, waitForTopicSettled } from "./helpers/hub-harness.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startMockServer(handler: (req: { path: string; headers: http.IncomingHttpHeaders; body: unknown }) => { status?: number; json: unknown }) {
  const calls: Array<{ path: string; headers: http.IncomingHttpHeaders; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: unknown = undefined;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined; } catch {}
      const entry = { path: req.url ?? "/", headers: req.headers, body };
      calls.push(entry);
      const out = handler(entry);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { origin, calls };
}

function semanticVec(text: string): number[] {
  const v = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  if (/机场|地铁|交通|航班/.test(text)) { v[0] = 0.95; v[1] = 0.3; }
  if (/咖啡|拿铁|饮料|茶/.test(text)) { v[2] = 0.95; v[3] = 0.25; }
  if (/部署|服务器|端口|生产/.test(text)) { v[4] = 0.95; v[5] = 0.25; }
  if (/机密|项目乙|秘密/.test(text)) { v[6] = 0.95; v[7] = 0.25; }
  return v;
}

describe("RawRAG protocol, model discovery, and adapters", () => {
  it("classifies embedding and rerank models accurately without polluting chat models", () => {
    for (const id of [
      "text-embedding-3-small", "gemini-embedding-001", "BAAI/bge-m3", "bge-m3:latest",
      "intfloat/multilingual-e5-small", "Qwen/Qwen3-Embedding-0.6B", "qwen3-embedding:0.6b", "nomic-embed-text:latest",
    ]) {
      expect(P.inferModelPurpose({ id }), id).toBe("embedding");
      expect(P.isConversationModel({ id }), id).toBe(false);
    }
    for (const id of [
      "BAAI/bge-reranker-v2-m3", "BAAI/bge-reranker-base", "jina-reranker-v2-base-multilingual",
      "rerank-multilingual-v3.0", "Qwen/Qwen3-Reranker-0.6B", "gte-rerank-v2",
    ]) {
      expect(P.inferModelPurpose({ id }), id).toBe("rerank");
      expect(P.isConversationModel({ id }), id).toBe(false);
    }
    for (const id of ["gpt-4o", "claude-sonnet-4", "deepseek-chat", "qwen3-8b"]) {
      expect(P.inferModelPurpose({ id }), id).toBe("chat");
      expect(P.isConversationModel({ id }), id).toBe(true);
    }
    expect(P.defaultProtocolAdapterForModel("embedding", "text-embedding-3-small", "openai-completions")).toBe("openai-embedding");
    expect(P.defaultProtocolAdapterForModel("embedding", "gemini-embedding-001", "google-generative-ai")).toBe("gemini-embedding");
    expect(P.defaultProtocolAdapterForModel("embedding", "text-embedding-004", "google-vertex")).toBe("vertex-embedding");
    expect(P.defaultProtocolAdapterForModel("rerank", "BAAI/bge-reranker-v2-m3", "openai-completions")).toBe("standard-rerank");
    expect(P.defaultProtocolAdapterForModel("rerank", "gte-rerank-v2", "openai-completions")).toBe("dashscope-rerank");
  });

  it("discovers embedding and rerank models with proper purposes from /v1/models", async () => {
    const srv = await startMockServer(() => ({
      json: {
        data: [
          { id: "qwen3:8b" },
          { id: "BAAI/bge-m3" },
          { id: "BAAI/bge-reranker-v2-m3" },
          { id: "text-embedding-3-small" },
        ],
      },
    }));
    const list = await fetchLiveProviderModels({ baseUrl: `${srv.origin}/v1`, api: "openai-completions", signal: AbortSignal.timeout(5_000) });
    expect(list.map((m) => [m.id, m.purpose ?? "chat"])).toEqual([
      ["qwen3:8b", "chat"],
      ["BAAI/bge-m3", "embedding"],
      ["BAAI/bge-reranker-v2-m3", "rerank"],
      ["text-embedding-3-small", "embedding"],
    ]);
  });

  it("supports all 5 embedding/rerank adapters and enforces auth + local endpoint guardrails", async () => {
    const srv = await startMockServer(({ path: p, body }) => {
      const b = body as Record<string, unknown>;
      if (p === "/v1/embeddings") {
        const inputs = (b.input as string[]) ?? [];
        return { json: { data: inputs.map((_, i) => ({ index: inputs.length - 1 - i, embedding: [3, 4, 0, 0] })) } };
      }
      if (p.includes(":batchEmbedContents")) {
        const reqs = (b.requests as unknown[]) ?? [];
        return { json: { embeddings: reqs.map(() => ({ values: [0, 3, 4, 0] })) } };
      }
      if (p.includes(":predict")) {
        const inst = (b.instances as unknown[]) ?? [];
        return { json: { predictions: inst.map(() => ({ embeddings: { values: [0, 0, 3, 4] } })) } };
      }
      if (p === "/v1/rerank") {
        return { json: { results: [{ index: 1, relevance_score: 0.92 }, { index: 0, relevance_score: 0.11 }] } };
      }
      if (p.includes("/services/rerank/text-rerank/text-rerank")) {
        return { json: { output: { results: [{ index: 0, relevance_score: 0.87 }] } } };
      }
      return { status: 404, json: { error: "not found" } };
    });

    const oai = await embedWithProvider({
      providerId: "local", modelId: "bge-m3", baseUrl: `${srv.origin}/v1`, api: "openai-completions", authMode: "none",
    }, ["a", "b"]);
    expect(oai).toHaveLength(2);
    expect(oai[0]![0]).toBeCloseTo(0.6, 5);
    expect(oai[0]![1]).toBeCloseTo(0.8, 5);

    const gem = await embedWithProvider({
      providerId: "g", modelId: "gemini-embedding-001", baseUrl: `${srv.origin}/v1beta`, api: "google-generative-ai",
      protocolAdapter: "gemini-embedding", apiKey: "gk",
    }, ["hello"], { inputType: "query" });
    expect(gem[0]![1]).toBeCloseTo(0.6, 5);

    const vtx = await embedWithProvider({
      providerId: "v", modelId: "text-embedding-004", baseUrl: `${srv.origin}/v1`, api: "google-vertex",
      protocolAdapter: "vertex-embedding", apiKey: "vk",
    }, ["hello"]);
    expect(vtx[0]![3]).toBeCloseTo(0.8, 5);

    const rr = await rerankWithProvider({
      providerId: "r", modelId: "BAAI/bge-reranker-v2-m3", baseUrl: `${srv.origin}/v1`, api: "openai-completions", authMode: "none",
    }, "q", ["d0", "d1"], { topN: 2 });
    expect(rr).toEqual([{ index: 1, score: 0.92 }, { index: 0, score: 0.11 }]);

    const ds = await rerankWithProvider({
      providerId: "ds", modelId: "gte-rerank-v2", baseUrl: `${srv.origin}/compatible-mode/v1`, api: "openai-completions",
      protocolAdapter: "dashscope-rerank", apiKey: "dk",
    }, "q", ["d0", "d1"]);
    expect(ds).toEqual([{ index: 0, score: 0.87 }]);

    await expect(embedWithProvider({
      providerId: "remote", modelId: "text-embedding-3-small", baseUrl: "https://api.openai.com/v1", api: "openai-completions",
    }, ["x"])).rejects.toMatchObject({ code: "rawrag_missing_credential" });

    await expect(embedWithProvider({
      providerId: "badlocal", modelId: "bge-m3", baseUrl: "https://api.openai.com/v1", api: "openai-completions", authMode: "none",
    }, ["x"])).rejects.toBeInstanceOf(RawRagClientError);
  });

  it("verifies local GPU runtime download gates, async prepare/cancel, preset deletion, and legacy cache cleanup", async () => {
    expect(DEFAULT_LOCAL_EMBEDDING_PRESET).toBe("local-qwen3-embedding-4b");
    expect(DEFAULT_LOCAL_RERANK_PRESET).toBe("local-qwen3-reranker-0.6b");

    expect(isAllowedModelDownloadHost("huggingface.co")).toBe(true);
    expect(isAllowedModelDownloadHost("us.aws.cdn.hf.co")).toBe(true);
    expect(isAllowedModelDownloadHost("modelscope.cn")).toBe(true);
    expect(isAllowedModelDownloadHost("cdn-lfs-cn-1.modelscope.cn")).toBe(true);
    expect(isAllowedModelDownloadHost("evil.example.com")).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-rawrag-local-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Seed legacy ONNX cached models from previous Kulo versions + an orphaned temp prepare dir
    const cacheRoot = path.join(tmp, "cache", "rawrag-models");
    fs.mkdirSync(path.join(cacheRoot, "local-e5-small"), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, "local-e5-small", "model_quantized.onnx"), Buffer.alloc(4096));
    fs.mkdirSync(path.join(cacheRoot, "local-bge-reranker-base"), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, "local-bge-reranker-base", "model_quantized.onnx"), Buffer.alloc(8192));
    fs.mkdirSync(path.join(cacheRoot, ".prepare-stale-123"), { recursive: true });

    const rt = new LocalRawRagRuntime({
      stateDir: tmp,
      fetch: async () => new Response("corrupt", { status: 200, headers: { "content-length": "7" } }),
    });
    cleanups.push(() => rt.close());

    // Detects legacy models and cleans up orphaned .prepare-* directories
    const legacy = await rt.listLegacyModels();
    expect(legacy.map((m) => m.id)).toEqual(["local-bge-reranker-base", "local-e5-small"]);
    expect(fs.existsSync(path.join(cacheRoot, ".prepare-stale-123"))).toBe(false);

    // Rejects size mismatch on download
    await expect(rt.prepare("embedding", "local-qwen3-embedding-0.6b")).rejects.toMatchObject({ code: "rawrag_download_size" });
    expect((await rt.getStatus("embedding", "local-qwen3-embedding-0.6b")).state).toBe("error");

    // Deletes a single legacy model and then clears remaining legacy models cleanly
    expect(await rt.deletePreset("local-e5-small")).toEqual({ deleted: true, isLegacy: true });
    expect((await rt.listLegacyModels()).map((m) => m.id)).toEqual(["local-bge-reranker-base"]);
    expect(await rt.deleteAllLegacyModels()).toBe(1);
    expect(await rt.listLegacyModels()).toEqual([]);

    // Rejects path traversal attempts on deletePreset
    await expect(rt.deletePreset("../escape")).rejects.toMatchObject({ code: "invalid_rawrag_delete" });

    // Deleting a prepared current preset removes files and resets status to unprepared
    const embSpec = LOCAL_EMBEDDING_PRESETS.find((p) => p.id === "local-qwen3-embedding-0.6b")!;
    const presetDir = path.join(cacheRoot, embSpec.id);
    fs.mkdirSync(presetDir, { recursive: true });
    const fd = fs.openSync(path.join(presetDir, embSpec.localName), "w");
    fs.ftruncateSync(fd, embSpec.bytes);
    fs.closeSync(fd);
    const rt2 = new LocalRawRagRuntime({ stateDir: tmp });
    cleanups.push(() => rt2.close());
    expect((await rt2.getStatus("embedding", embSpec.id)).state).toBe("ready");
    expect(await rt2.deletePreset(embSpec.id)).toEqual({ deleted: true, isLegacy: false });
    expect(fs.existsSync(presetDir)).toBe(false);
    expect((await rt2.getStatus("embedding", embSpec.id)).state).toBe("unprepared");
  });

  it("rejects duplicate/out-of-range embedding indices and aborts in-flight local slot spawns on deletePreset", async () => {
    let embedReplyData: unknown[] = [];
    const badSrv = await startMockServer(() => ({ json: { data: embedReplyData } }));
    const conn = {
      providerId: "oai-bad", modelId: "text-embedding-3-small",
      baseUrl: `${badSrv.origin}/v1`, api: "openai-completions" as const, authMode: "none" as const,
    };
    for (const badData of [
      [{ index: 0, embedding: [1, 0, 0, 0] }, { index: 0, embedding: [0, 1, 0, 0] }],
      [{ index: 99, embedding: [0, 1, 0, 0] }, { index: -5, embedding: [1, 0, 0, 0] }],
      [{ index: 0.5, embedding: [1, 0, 0, 0] }, { index: 1, embedding: [0, 1, 0, 0] }],
    ]) {
      embedReplyData = badData;
      await expect(embedWithProvider(conn, ["doc0", "doc1"])).rejects.toMatchObject({ code: "rawrag_invalid_response" });
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-rawrag-idx-del-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const mockScript = path.join(tmp, "mock-llama.mjs");
    const pidFile = path.join(tmp, "spawned.pid");
    fs.writeFileSync(
      mockScript,
      'import fs from "node:fs"; if (process.argv[2] && !process.argv[2].startsWith("--")) fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n',
    );
    const cacheRoot = path.join(tmp, "cache", "rawrag-models");
    const embSpec = LOCAL_EMBEDDING_PRESETS.find((p) => p.id === "local-qwen3-embedding-0.6b")!;
    const rerSpec = LOCAL_RERANK_PRESETS.find((p) => p.id === "local-qwen3-reranker-0.6b")!;
    for (const spec of [embSpec, rerSpec]) {
      const dir = path.join(cacheRoot, spec.id);
      fs.mkdirSync(dir, { recursive: true });
      const fd = fs.openSync(path.join(dir, spec.localName), "w");
      fs.ftruncateSync(fd, spec.bytes);
      fs.closeSync(fd);
    }

    // 1. Local embed & rerank index bounds/uniqueness
    let localEmbedRows: unknown[] = [];
    const rtIdx = new LocalRawRagRuntime({
      stateDir: tmp,
      serverCommand: [process.execPath, mockScript],
      localFetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/health")) return new Response("ok", { status: 200 });
        if (u.endsWith("/v1/embeddings")) return new Response(JSON.stringify({ data: localEmbedRows }), { status: 200 });
        return new Response(JSON.stringify({
          results: [
            { index: 0, relevance_score: 0.8 },
            { index: 0, relevance_score: 0.95 },
            { index: 1.5, relevance_score: 0.7 },
            { index: -1, relevance_score: 0.6 },
            { index: 99, relevance_score: 0.5 },
          ],
        }), { status: 200 });
      },
    });
    cleanups.push(() => rtIdx.close());

    for (const badRows of [
      [{ index: 0, embedding: [1, 0, 0, 0] }, { index: 0, embedding: [0, 1, 0, 0] }],
      [{ index: 99, embedding: [0, 1, 0, 0] }, { index: -5, embedding: [1, 0, 0, 0] }],
    ]) {
      localEmbedRows = badRows;
      await expect(rtIdx.embed(embSpec.id, ["a", "b"], "query")).rejects.toMatchObject({ code: "rawrag_worker_error" });
    }
    const localHits = await rtIdx.rerank(rerSpec.id, "q", ["d0", "d1"]);
    expect(localHits).toEqual([{ index: 0, score: 0.8 }]);
    await rtIdx.close();

    // 2. deletePreset during in-flight #ensureSlot kills spawned child & rejects embed
    let resolveHealth!: () => void;
    let markHealthHit!: () => void;
    const healthHit = new Promise<void>((r) => { markHealthHit = r; });
    const healthGate = new Promise<void>((r) => { resolveHealth = r; });
    const rtDel = new LocalRawRagRuntime({
      stateDir: tmp,
      serverCommand: [process.execPath, mockScript, pidFile],
      localFetch: async (url) => {
        if (String(url).endsWith("/health")) {
          const waitDeadline = Date.now() + 3_000;
          while (!fs.existsSync(pidFile) && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
          markHealthHit();
          await healthGate;
          return new Response("ok", { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }), { status: 200 });
      },
    });
    cleanups.push(() => rtDel.close());

    let embedErr: unknown;
    const inflightEmbed = rtDel.embed(embSpec.id, ["hello"], "query").catch((e) => { embedErr = e; });
    try {
      await healthHit;
      const spawnedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(spawnedPid) && spawnedPid > 0).toBe(true);

      const delRes = await rtDel.deletePreset(embSpec.id);
      expect(delRes).toEqual({ deleted: true, isLegacy: false });
      expect(fs.existsSync(path.join(cacheRoot, embSpec.id))).toBe(false);
      let alive = true;
      try { process.kill(spawnedPid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally {
      resolveHealth();
    }
    await inflightEmbed;
    expect(embedErr).toMatchObject({ code: "rawrag_worker_stopped" });
  });

  it("does not abort large streaming model downloads after header timeout elapses, while still failing over on stalled headers", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-rawrag-dl-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const payload = Buffer.from("qwen3-gguf-stream-body-0123456789abcdef");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const spec: LocalRawRagPresetSpec = {
      id: "local-test-stream",
      role: "embedding",
      tier: "high",
      label: "Test Stream",
      sizeMb: 1,
      bytes: payload.byteLength,
      dim: 1024,
      ctxSize: 2048,
      ubatchSize: 2048,
      pooling: "last",
      mode: "qwen3-embed",
      localName: "test.gguf",
      sources: [
        {
          mirror: "modelscope",
          url: "https://modelscope.cn/models/Qwen/test/resolve/master/test.gguf",
          bytes: payload.byteLength,
          sha256,
        },
        {
          mirror: "huggingface",
          url: "https://huggingface.co/Qwen/test/resolve/main/test.gguf",
          bytes: payload.byteLength,
          sha256,
        },
      ],
    };

    const makeSlowStreamResponse = (signal?: AbortSignal | null) => {
      const chunks = [payload.subarray(0, 12), payload.subarray(12, 24), payload.subarray(24)];
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const onAbort = () => controller.error(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          signal?.addEventListener("abort", onAbort, { once: true });
          try {
            for (const chunk of chunks) {
              await new Promise((r) => setTimeout(r, 45));
              if (signal?.aborted) return;
              controller.enqueue(chunk);
            }
            controller.close();
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        },
      });
      return new Response(body, { status: 200, headers: { "content-length": String(payload.byteLength) } });
    };

    // 1) Body takes ~135ms (> headerTimeoutMs=40ms): must complete cleanly without aborting the stream
    const targetSlow = path.join(tmp, "slow-ok");
    const progressEvents: number[] = [];
    await downloadPresetToDir({
      cacheRoot: tmp,
      spec,
      targetDir: targetSlow,
      activePrepDirs: new Set(),
      lifeSignal: new AbortController().signal,
      cancelSignal: new AbortController().signal,
      headerTimeoutMs: 40,
      stallTimeoutMs: 500,
      customFetch: async (_url, init) => makeSlowStreamResponse(init?.signal),
      onProgress: (_pct, done) => progressEvents.push(done),
    });
    expect(fs.readFileSync(path.join(targetSlow, "test.gguf"))).toEqual(payload);
    expect(progressEvents.at(-1)).toBe(payload.byteLength);

    // 2) First mirror stalls on headers (> headerTimeoutMs=40ms): must abort and fail over to second mirror
    const targetFailover = path.join(tmp, "failover-ok");
    const visited: string[] = [];
    await downloadPresetToDir({
      cacheRoot: tmp,
      spec,
      targetDir: targetFailover,
      activePrepDirs: new Set(),
      lifeSignal: new AbortController().signal,
      cancelSignal: new AbortController().signal,
      headerTimeoutMs: 40,
      stallTimeoutMs: 500,
      customFetch: async (input, init) => {
        const href = String(input);
        visited.push(new URL(href).hostname);
        if (visited.length === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
          });
        }
        return makeSlowStreamResponse(init?.signal);
      },
      onProgress: () => {},
    });
    expect(visited).toEqual(["modelscope.cn", "huggingface.co"]);
    expect(fs.readFileSync(path.join(targetFailover, "test.gguf"))).toEqual(payload);

    // 3) All mirrors stall on headers: rejects with clean terminal timeout error (not "正在切换镜像")
    await expect(downloadPresetToDir({
      cacheRoot: tmp,
      spec,
      targetDir: path.join(tmp, "all-timeout"),
      activePrepDirs: new Set(),
      lifeSignal: new AbortController().signal,
      cancelSignal: new AbortController().signal,
      headerTimeoutMs: 30,
      stallTimeoutMs: 500,
      customFetch: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      }),
      onProgress: () => {},
    })).rejects.toMatchObject({
      code: "rawrag_download_header_timeout",
      message: expect.not.stringContaining("正在切换镜像"),
    });
  });

  it("applies Qwen3-Embedding query instruction prefix for external provider endpoints", async () => {
    const srv = await startMockServer(({ path: p, body }) => {
      const b = body as Record<string, unknown>;
      if (p === "/v1/embeddings") {
        const inputs = (b.input as string[]) ?? [];
        return { json: { data: inputs.map((_, index) => ({ index, embedding: [3, 4, 0, 0] })) } };
      }
      return { status: 404, json: {} };
    });
    await embedWithProvider({
      providerId: "local", modelId: "Qwen3-Embedding-4B", baseUrl: `${srv.origin}/v1`, api: "openai-completions", authMode: "none",
    }, ["明天去机场"], { inputType: "query" });
    await embedWithProvider({
      providerId: "local", modelId: "Qwen3-Embedding-4B", baseUrl: `${srv.origin}/v1`, api: "openai-completions", authMode: "none",
    }, ["明天坐地铁去机场"], { inputType: "document" });
    const qBody = srv.calls[0]!.body as { input: string[] };
    const dBody = srv.calls[1]!.body as { input: string[] };
    expect(qBody.input[0]).toContain("Instruct:");
    expect(qBody.input[0]).toContain("Query: 明天去机场");
    expect(dBody.input[0]).toBe("明天坐地铁去机场");
  });
});

describe("RawRAG end-to-end integration in KuloHub", () => {
  it("runs paraphrase semantic recall + rerank, respects isolation/redaction, cascades deletion, and falls back on errors", async () => {
    let failUpstream = false;
    const srv = await startMockServer(({ path: p, body }) => {
      if (failUpstream) return { status: 500, json: { error: "boom" } };
      const b = body as Record<string, unknown>;
      if (p === "/v1/embeddings") {
        const inputs = (b.input as string[]) ?? [];
        return { json: { data: inputs.map((t, index) => ({ index, embedding: semanticVec(t) })) } };
      }
      if (p === "/v1/rerank") {
        const q = String(b.query ?? "");
        const docs = (b.documents as string[]) ?? [];
        const qv = semanticVec(q);
        const results = docs.map((d, index) => {
          const dv = semanticVec(d);
          let s = 0;
          for (let i = 0; i < qv.length; i++) s += qv[i]! * dv[i]!;
          return { index, relevance_score: s };
        });
        return { json: { results } };
      }
      return { status: 404, json: {} };
    });

    const fx = await createHubFixture({
      prefix: "kulo-rawrag-",
      http: true,
      orchestrator: [textTurn("好的，已记下"), textTurn("明白，没问题"), textTurn("收到")],
    });

    // Register a keyless local provider with both embedding & rerank models + a chat model
    const mb = fx.hub.getSettingsView().blocks.model;
    await fx.hub.updateSettingsBlock("model", mb.revision, {
      ...mb.value,
      customProviders: [
        ...(mb.value.customProviders ?? []),
        {
          id: "api-local-rag",
          name: "Local RAG",
          api: "openai-completions",
          baseUrl: `${srv.origin}/v1`,
          authMode: "none",
          models: [
            { id: "bge-m3", purpose: "embedding", protocolAdapter: "openai-embedding" },
            { id: "bge-reranker-v2-m3", purpose: "rerank", protocolAdapter: "standard-rerank" },
            { id: "chat-only", purpose: "chat" },
          ],
        },
      ],
    });

    const bm = fx.hub.memoryRuntime.builtinMemory;
    const api = fx.api!;
    const authHdr = { headers: { Origin: fx.server!.url } };

    // HTTP GET /api/builtin-memory/rawrag works & starts disabled with Qwen3 defaults (4B embed + 0.6B rerank)
    const httpInit = await api.get<P.RawRagStateView>("/api/builtin-memory/rawrag");
    expect(httpInit.status).toBe(200);
    expect(httpInit.data.config.enabled).toBe(false);
    expect(httpInit.data.config.embedding).toEqual({ source: "local", presetId: "local-qwen3-embedding-4b" });
    expect(httpInit.data.config.rerank).toEqual({ source: "local", presetId: "local-qwen3-reranker-0.6b" });
    expect(httpInit.data.localPresets.embedding.map((p) => p.id)).toEqual(["local-qwen3-embedding-4b", "local-qwen3-embedding-0.6b"]);
    expect(httpInit.data.localPresets.rerank.map((p) => p.id)).toEqual(["local-qwen3-reranker-0.6b", "local-qwen3-reranker-4b"]);

    // Legacy models in cache/rawrag-models/ are exposed via HTTP GET and deletable via HTTP POST /delete
    const legacyDir = bm.rawRag.local.presetDir("local-e5-small");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "model_quantized.onnx"), Buffer.alloc(2048));
    const withLegacy = await api.get<P.RawRagStateView>("/api/builtin-memory/rawrag");
    expect(withLegacy.data.legacyModels.map((m) => m.id)).toEqual(["local-e5-small"]);
    const afterDelLegacy = await api.post<P.RawRagStateView>("/api/builtin-memory/rawrag/delete", { presetId: "local-e5-small" }, authHdr);
    expect(afterDelLegacy.status).toBe(200);
    expect(afterDelLegacy.data.legacyModels).toEqual([]);
    expect(fs.existsSync(legacyDir)).toBe(false);

    const initial = httpInit.data;

    // Rejects chat model for embedding and rejects enabled=true with null embedding
    await expect(bm.rawRag.updateConfig({
      expectedRevision: initial.config.revision, enabled: true, embedding: null,
    })).rejects.toMatchObject({ code: "rawrag_embedding_required" });

    await expect(bm.rawRag.updateConfig({
      expectedRevision: initial.config.revision, enabled: true,
      embedding: { source: "provider", providerId: "api-local-rag", modelId: "chat-only" },
    })).rejects.toMatchObject({ code: "rawrag_invalid_embedding" });

    // Enable RawRAG via HTTP POST /api/builtin-memory/rawrag
    const httpEnabled = await api.post<P.RawRagStateView>("/api/builtin-memory/rawrag", {
      expectedRevision: initial.config.revision,
      enabled: true,
      embedding: { source: "provider", providerId: "api-local-rag", modelId: "bge-m3" },
      rerank: { source: "provider", providerId: "api-local-rag", modelId: "bge-reranker-v2-m3" },
    }, authHdr);
    expect(httpEnabled.status).toBe(200);
    expect(httpEnabled.data.config.enabled).toBe(true);
    expect(httpEnabled.data.status.active).toBe(true);

    // Conflict on stale revision via HTTP
    const conflictRes = await api.post<{ code: string }>("/api/builtin-memory/rawrag", {
      expectedRevision: initial.config.revision, enabled: false,
    }, authHdr);
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.data.code).toBe("rawrag_conflict");

    // HTTP POST /api/builtin-memory/rawrag/test passes
    const testRes = await api.post<P.RawRagTestResult>("/api/builtin-memory/rawrag/test", {}, authHdr);
    expect(testRes.status).toBe(200);
    expect(testRes.data.ok).toBe(true);
    expect(testRes.data.embedding?.dim).toBe(8);
    expect(testRes.data.rerank?.ok).toBe(true);

    // Record personal chat turn with ZERO literal overlap with "机场交通" (uses "坐地铁") + a distractor turn
    await sendAndWait(fx.hub, "明天早上去机场坐地铁最稳妥");
    await waitForTopicSettled(fx.hub, "root");
    await sendAndWait(fx.hub, "我平时喜欢喝无糖拿铁咖啡");
    await waitForTopicSettled(fx.hub, "root");
    await bm.history.drain();
    await bm.rawRag.drainIndexing();

    const stats = (await bm.rawRag.getStateView()).status.indexing;
    expect(stats.totalChunks).toBeGreaterThanOrEqual(2);
    expect(stats.indexedChunks).toBe(stats.totalChunks);

    // Paraphrase query "机场交通" — pure keyword match fails on "坐地铁", RawRAG finds it as #1!
    const rootConvId = Number(fx.hub.rootConversation.id);
    const hitRes = await bm.history.search(rootConvId, { query: "机场交通", scope: "personal", limit: 5 });
    expect(hitRes.matches.length).toBeGreaterThanOrEqual(1);
    expect(hitRes.matches[0]!.excerpt).toContain("去机场坐地铁");

    // Explicit keyword search promises all terms in a single message, even
    // with a live semantic provider that would match a partial paraphrase.
    const callsBeforeLiteral = srv.calls.length;
    const literal = (query: string) => bm.history.search(rootConvId, { query, mode: "keywords" });
    expect((await literal("机场 拿铁")).matches).toEqual([]);
    const both = (await literal("机场 地铁")).matches;
    expect(both.map(m => m.excerpt)).toEqual(["明天早上去机场坐地铁最稳妥"]);
    expect(srv.calls.length).toBe(callsBeforeLiteral);

    // Verify redaction before sending to embedding/rerank endpoint
    const secretVal = "sk-ant-api03-secretTokenValueForRedactionCheck1234567890";
    await bm.rawRag.embedQueryForRecall(`帮我查一下 ${secretVal} 的部署配置`, { timeoutMs: 3_000 });
    const sentBodies = JSON.stringify(srv.calls.map((c) => c.body));
    expect(sentBodies).not.toContain(secretVal);

    // Also test built-in memory store vector + rerank recall
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(rootConvId) },
      bank: "private",
      content: "明天早上去机场坐地铁二号线",
      callId: "rr-mem-1",
    });
    await bm.rawRag.drainIndexing();
    const memHits = await bm.recallForTool({
      caller: { role: "router", conversationId: String(rootConvId) },
      bank: "private",
      query: "机场交通",
      limit: 5,
    });
    expect(memHits.some((h) => h.content.includes("坐地铁二号线"))).toBe(true);

    // Graceful fallback to FTS5 when upstream fails
    failUpstream = true;
    const fbRes = await bm.history.search(rootConvId, { query: "无糖拿铁", scope: "personal", limit: 5 });
    expect(fbRes.matches.some((m) => m.excerpt.includes("无糖拿铁"))).toBe(true);
    const degraded = await bm.rawRag.getStateView();
    expect(degraded.status.degradedReason).toBeTruthy();

    // Clear built-in memory cascades and wipes semantic chunks & vectors cleanly
    failUpstream = false;
    const bmState = await bm.getStateView();
    await bm.clearAll({ confirm: true, expectedEpoch: bmState.clearTargetEpoch, operationId: createHash("sha256").update("op1").digest("hex") });
    await bm.history.drain();
    const afterClear = (await bm.rawRag.getStateView()).status.indexing;
    expect(afterClear.totalChunks).toBe(0);
    expect(afterClear.indexedChunks).toBe(0);
    expect(afterClear.totalMemories).toBe(0);
  });
});
