import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as P from "@kulo/protocol";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { embedWithProvider, rerankWithProvider, RawRagClientError } from "../packages/hub/src/rawrag-client.js";
import { isAllowedHfDownloadHost, LocalRawRagRuntime } from "../packages/hub/src/rawrag-local-runtime.js";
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

  it("verifies local ONNX worker self-test and HF download security gates", async () => {
    const workerPath = fileURLToPath(new URL("../packages/hub/scripts/rawrag-model-worker.mjs", import.meta.url));
    const stdout = execFileSync(process.execPath, [workerPath, "--self-test"], { encoding: "utf8", timeout: 15_000 });
    expect(JSON.parse(stdout.trim())).toEqual({ ok: true, wasm: true });

    expect(isAllowedHfDownloadHost("huggingface.co")).toBe(true);
    expect(isAllowedHfDownloadHost("us.aws.cdn.hf.co")).toBe(true);
    expect(isAllowedHfDownloadHost("evil.example.com")).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-rawrag-local-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const rt = new LocalRawRagRuntime({
      stateDir: tmp,
      fetch: async () => new Response("corrupt", { status: 200, headers: { "content-length": "7" } }),
    });
    cleanups.push(() => rt.close());
    await expect(rt.prepare("embedding", "local-e5-small")).rejects.toMatchObject({ code: "rawrag_download_size" });
    expect((await rt.getStatus("embedding", "local-e5-small")).state).toBe("error");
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

    // HTTP GET /api/builtin-memory/rawrag works & starts disabled
    const httpInit = await api.get<P.RawRagStateView>("/api/builtin-memory/rawrag");
    expect(httpInit.status).toBe(200);
    expect(httpInit.data.config.enabled).toBe(false);
    expect(httpInit.data.localPresets.embedding.length).toBeGreaterThanOrEqual(1);
    expect(httpInit.data.localPresets.rerank.length).toBeGreaterThanOrEqual(1);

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
