import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage, fauxText, fauxToolCall, type Api, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { KuloEnvAgent } from "@kulo/env";
import { KuloStateDoc, WorkerRelayEntry, normalizeOpenAIBaseUrl, startKuloHubServer, type KuloHub } from "@kulo/hub";
import { describeKuloError, type HindsightMemoryConfig, type TicketCardView } from "@kulo/protocol";
import { createOrchestratorToolsExtension } from "../packages/hub/src/tools-router.js";
import { MemoryLlmBridge } from "../packages/hub/src/memory-llm-bridge.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  allToolResults, allUserText, createHubApiClient, createHubFixture, lastUserText, reportTurn, toolResults, toolTurn,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const j = path.join;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const trStr = (c: TranscriptContext) => allToolResults(c).map((m) => JSON.stringify(m.content)).join("\n");
const readTxt = (base: string, rel: string) => fs.readFileSync(j(base, rel), "utf8");
const sendDone = async (hub: KuloHub, text: string, opts?: Parameters<KuloHub["sendUserMessage"]>[1]) =>
  (await hub.sendUserMessage(text, opts)).wait(ctx);
const waitReady = (hub: KuloHub, id: string) =>
  waitFor(async () => (await hub.inspectTicketDetail(id)).ticket.status === "ready");
const waitTopicDone = (hub: KuloHub, id = "root") =>
  waitFor(async () => {
    const v = await hub.getTopicView(id);
    return !v.live.busy && v.messages.some((m) => m.role === "assistant");
  });
const rootItems = async (hub: KuloHub, limit = 200) =>
  (await hub.rootConversation.entries({ order: "ascending" }, limit, undefined, ctx)).items;
const gate = () => {
  const g = Promise.withResolvers<void>();
  registerCleanup(() => g.resolve());
  return g;
};

describe("Kulo Core Hub + Pi Env End-to-End", () => {
  it("runs local CodingTools dispatch, relays back, persists SQLite across restart", async () => {
    let step = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true,
      orchestrator: (c) => {
        if (allUserText(c).includes("[KULO_WORKER_RELAY]")) return "verified";
        if (allToolResults(c).length) return "dispatched";
        return toolTurn("kulo_dispatch", { command_id: "cmd-hello-1", title: "H", goal: "write", scope: "d", role: "engineer" });
      },
      worker: () => {
        if (++step === 1) return toolTurn("write", { path: "greeting.txt", content: "Hello from Kulo Pi Env!\n" });
        if (step === 2) return toolTurn("bash", { command: "cat greeting.txt" });
        return reportTurn("match", { deliverable: "greeting.txt" });
      },
    });
    expect((await sendDone(fx.hub, "write greeting")).status).toBe("done");
    await waitFor(async () => {
      const s = await fx.hub.getFullClientSnapshot();
      return s.tickets[0]?.status === "ready" && s.messages.some((m) => m.text.includes("verified"));
    });
    const board = await fx.hub.getBoardSnapshot();
    expect(board.tickets).toHaveLength(1);
    expect(board.slots.used).toBe(0);
    expect(readTxt(board.tickets[0]!.workspaceDir, "greeting.txt")).toBe("Hello from Kulo Pi Env!\n");
    await fx.close();

    const reopened = await createHubFixture({ enableLocalEnv: false, config: { stateDir: fx.stateDir } });
    const persisted = await reopened.hub.getFullClientSnapshot();
    expect(persisted.messages.some((m) => m.text.includes("verified"))).toBe(true);
    expect(persisted.tickets[0]).toMatchObject({ id: "T-0001", status: "ready", latestReport: { summary: "match" } });
  });

  it("executes Worker tools on remote KuloEnvAgent over /ws/env and verifies /ws/client", async () => {
    const remoteDir = useTempDir("kulo-rem-");
    let round = 0;
    const fx = await createHubFixture({
      http: true,
      enableLocalEnv: false,
      authToken: "secret-test-token",
      config: { envTokens: { "macbook-pro": "remote-tok" }, workerEnvIds: ["macbook-pro"] },
      orchestrator: "ok",
      worker: () => {
        if (++round === 1) return toolTurn("write", { path: "laptop-note.md", content: "# WS Tunnel\n" });
        if (round === 2) {
          return toolTurn("edit", { path: "laptop-note.md", edits: [{ oldText: "WS Tunnel", newText: "Reverse WS Verified" }] });
        }
        return reportTurn("ok");
      },
    });
    const remoteEnv = new KuloEnvAgent({
      hubUrl: fx.server!.envWsUrl, envId: "macbook-pro", name: "MBP", rootDir: remoteDir, authToken: "remote-tok",
    });
    registerCleanup(() => remoteEnv.stop());
    await remoteEnv.start();
    expect(fx.hub.envManager.listEnvs()).toMatchObject([{ id: "macbook-pro", online: true }]);
    const ws = await connectWsClient(`${fx.server!.clientWsUrl}?token=secret-test-token`);
    expect((await ws.nextJson<{ type: string }>()).type).toBe("hub.snapshot");
    const card = await fx.hub.dispatchTicket({
      commandId: "cmd-rem-1", title: "N", goal: "w", scope: "d", role: "writer", envId: "macbook-pro",
    });
    expect(card.envId).toBe("macbook-pro");
    expect(card.workspaceDir.startsWith(remoteDir)).toBe(true);
    await waitReady(fx.hub, card.id);
    expect(readTxt(card.workspaceDir, "laptop-note.md")).toContain("Reverse WS Verified");
  });

  it("enforces worker shell safety hook and maxConcurrentWorkers=1 FIFO slot pool", async () => {
    let blocked = false;
    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: { maxConcurrentWorkers: 1 },
      orchestrator: "ok",
      worker: (c) => {
        if (!blocked && !trStr(c)) return toolTurn("bash", { command: "rm -rf /" });
        if (trStr(c).includes("Blocked high-risk shell command")) blocked = true;
        return reportTurn("ok");
      },
    });
    let maxUsed = 0;
    registerCleanup(
      fx.hub.subscribe({
        onTickets: (_t, s) => {
          maxUsed = Math.max(maxUsed, s.used);
        },
      }),
    );
    const queued = await Promise.all(
      [1, 2, 3].map((n) => fx.hub.dispatchTicket({ commandId: `slot-${n}`, title: `q${n}`, goal: `g${n}`, scope: `s${n}` })),
    );
    await waitFor(async () => {
      const b = await fx.hub.getBoardSnapshot();
      return queued.every((q) => b.tickets.find((t) => t.id === q.id)?.status === "ready") && b.slots.used === 0;
    }, 12_000);
    expect(blocked).toBe(true);
    expect(maxUsed).toBeLessThanOrEqual(1);
    expect((await fx.hub.getBoardSnapshot()).slots.max).toBe(1);
  });

  it("resolves thinking_level='high' and runs silent WorkerWatchdog with kulo_inspect", async () => {
    let observedReasoning: string | undefined;
    let inspectCalled = false;
    const g = gate();
    const fx = await createHubFixture({
      enableLocalEnv: true,
      scripted: { models: [{ id: "gpt-4o", reasoning: true }] },
      config: { watchdogMinutes: 5, model: { thinkingLevel: "low" } },
      hubInit: { watchdogCheckIntervalMs: 60, watchdogStallMsOverride: 140 },
      orchestrator: (c) => {
        const user = lastUserText(c);
        const tools = toolResults(c).map((m) => m.toolName);
        if (user.includes("[KULO_WORKER_WATCHDOG]")) {
          if (!tools.includes("kulo_inspect")) return toolTurn("kulo_inspect", { ticket_id: "T-0001" });
          inspectCalled = true;
          g.resolve();
          return "[WATCHDOG_OK]";
        }
        if (user.includes("[KULO_WORKER_RELAY]")) return "build-done";
        if (!tools.includes("kulo_dispatch")) {
          return toolTurn("kulo_dispatch", {
            command_id: "wd-1", title: "B", goal: "s", scope: "d", role: "engineer", thinking_level: "high",
          });
        }
        return "dispatched";
      },
      worker: async (c, call) => {
        if (allToolResults(c, "kulo_report").length) return "done";
        observedReasoning = call.options?.reasoning;
        await g.promise;
        return reportTurn("done");
      },
    });
    await fx.hub.sendUserMessage("run build");
    await waitFor(async () => {
      const [b, v] = await Promise.all([fx.hub.getBoardSnapshot(), fx.hub.getTopicView("root")]);
      return inspectCalled && b.tickets[0]?.status === "ready" && v.messages.some((m) => m.text.includes("build-done"));
    }, 12_000);
    const detail = await fx.hub.inspectWorker("T-0001");
    expect(observedReasoning).toBe("high");
    expect(detail.status).toBe("ready");
    expect(detail.recentEntries.length).toBeGreaterThan(0);
    const msgs = (await fx.hub.getTopicView("root")).messages;
    expect(msgs.some((m) => m.text.includes("[KULO_WORKER_WATCHDOG]") || m.text.trim() === "[WATCHDOG_OK]")).toBe(false);
  });
});

describe("Identity, Topics, Uploads & Error Diagnostics", () => {
  it("normalizes OpenAI origins and classifies model errors with secret redaction", () => {
    const origins = [
      ["https://api.example.com", "https://api.example.com/v1"],
      ["https://api.example.com/", "https://api.example.com/v1"],
      ["https://api.example.com/v1", "https://api.example.com/v1"],
      ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1"],
    ] as const;
    for (const [raw, want] of origins) {
      expect(normalizeOpenAIBaseUrl(raw)).toBe(want);
    }

    const tos403 = describeKuloError({
      reason: "model_error", modelId: "gemini-4-hydrogen-xhigh",
      detail: '403: {"message":"This service has been disabled in this account for violation of Terms of Service.","type":"upstream_error","code":403}',
    });
    expect(tos403).toMatchObject({
      kind: "upstream_disabled", statusCode: 403, title: "上游模型通道当前不可用", suggestModelSettings: true, isUserAbort: false,
    });
    expect(tos403.hint).toContain("gemini-4-hydrogen-xhigh");
    expect(tos403.hint).toContain("并非图片或附件上传失败");

    const cases = [
      [{ reason: "model_error", detail: '503: {"error":{"message":"auth_unavailable: no auth available (providers=antigravity)"}}' }, { kind: "upstream_disabled", statusCode: 503 }],
      [{ reason: "aborted" }, { isUserAbort: true, kind: "user_abort" }],
      [{ reason: "aborted", detail: "restart cutoff" }, { isUserAbort: false, kind: "interrupted" }],
      [{ reason: "turn_limit" }, { kind: "turn_limit", retryable: true }],
    ] as const;
    for (const [inp, want] of cases) {
      expect(describeKuloError(inp as never)).toMatchObject(want);
    }

    const authLeak = describeKuloError({ reason: "model_error", detail: "401: Incorrect API key provided: sk-abcdefgh1234567890" });
    expect(authLeak).toMatchObject({ kind: "auth", statusCode: 401 });
    expect(authLeak.rawDetail).toContain("sk-••••");
    expect(authLeak.rawDetail).not.toContain("1234567890");
  });

  it("manages identity CAS/rollback, Root-only injection, Worker block, Settings rollback", async () => {
    let rootCtx = "";
    let workerCtx = "";
    let workerBlocked = false;
    let wTurn = 0;
    const webDistDir = useTempDir("kulo-web-");
    fs.writeFileSync(j(webDistDir, "index.html"), '<!doctype html><div id="root"></div>');
    const fx = await createHubFixture({
      http: { webDistDir },
      enableLocalEnv: true,
      orchestrator: (c) => {
        rootCtx = JSON.stringify(c);
        if (allUserText(c).includes("[KULO_WORKER_RELAY]")) return "iso-ok";
        return allToolResults(c).length
          ? "handed"
          : toolTurn("kulo_dispatch", { command_id: "cmd-id", title: "I", goal: "p", scope: "d" });
      },
      worker: (c) => {
        workerCtx = JSON.stringify(c);
        if (++wTurn === 1) return toolTurn("read", { path: j(fx.identityDir, "identity-agreement.md") });
        if (workerCtx.includes("Blocked access to Kulo's private identity directory")) workerBlocked = true;
        return reportTurn("ok");
      },
    });
    const init = await fx.hub.identityFiles.read("identity-agreement.md");
    expect(init.exists).toBe(false);
    expect(init.version.sha256).toBeNull();
    const saveId = (expected: typeof init.version, content: string, summary: string) =>
      fx.hub.identityFiles.save({ file: "identity-agreement.md", expected, content, summary, dualSignConfirmed: true });
    const v1 = await saveId(init.version, "# Id\nSECRET_NICKNAME=KakaBoss\n", "init");
    expect(v1.unchanged).toBe(false);
    expect(v1.backupId).toBeTruthy();
    await expect(saveId(init.version, "stale", "conflict")).rejects.toMatchObject({ status: 409 });
    const v2 = await saveId(v1.version, "# Id\nSECRET_NICKNAME=Changed\n", "v2");
    await fx.hub.identityFiles.rollback({
      file: "identity-agreement.md", expected: v2.version, backupId: v2.backupId!, summary: "rb", dualSignConfirmed: true,
    });
    expect((await fx.hub.identityFiles.read("identity-agreement.md")).content).toContain("SECRET_NICKNAME=KakaBoss");

    await fx.hub.sendUserMessage("check");
    await waitFor(async () => (await fx.hub.getBoardSnapshot()).tickets[0]?.status === "ready");
    expect(rootCtx).toContain("SECRET_NICKNAME=KakaBoss");
    expect(workerCtx).not.toContain("SECRET_NICKNAME=KakaBoss");
    expect(workerBlocked).toBe(true);

    const index = await fx.api!.get("/");
    expect(index.status).toBe(200);
    expect(index.text).toContain('<div id="root"></div>');
    const settings = (await fx.api!.get<any>("/api/settings")).data;
    expect(settings.blocks.presentation.value.agentName).toBe("Kulo");
    const upd = await fx.api!.post<any>("/api/settings/presentation", {
      expectedRevision: settings.blocks.presentation.revision, value: { agentName: "墨 (Kulo)", workbenchName: "W" },
    });
    expect(upd.status).toBe(200);
    expect(upd.data.settings.blocks.presentation.value.agentName).toBe("墨 (Kulo)");
    const rev = upd.data.settings.globalRevision;
    const rb = await fx.api!.post<any>("/api/settings/rollback", { toRevision: rev, expectedGlobalRevision: rev });
    expect(rb.status).toBe(200);
    expect(rb.data.settings.blocks.presentation.value.agentName).toBe("Kulo");
  });

  it("supports topics CRUD, dispatch order, usage, uploads + SVG XSS, multimodal blocks, retry", async () => {
    const captured: unknown[] = [];
    let mode: "topic" | "upload" | "retry" = "topic";
    let retryAttempt = 0;
    const fx = await createHubFixture({
      http: true,
      enableLocalEnv: true,
      scripted: { models: [{ id: "gpt-4o", input: ["text", "image"] }] },
      orchestrator: (c) => {
        const lastU = [...c.messages].reverse().find((m) => m.role === "user");
        if (lastU) captured.push(lastU.content);
        if (mode === "upload") return "got-att";
        if (mode === "retry") {
          return ++retryAttempt === 1
            ? fauxAssistantMessage([], {
                stopReason: "error",
                errorMessage: '403: {"message":"This service has been disabled for violation of Terms of Service.","code":403}',
              })
            : "green";
        }
        if (allUserText(c).includes("[KULO_WORKER_RELAY]")) return "task-done";
        if (allToolResults(c).length) return "scheduled-progress";
        return toolTurn("kulo_dispatch", { command_id: "cmd-topic", title: "A", user_summary: "s", goal: "g", scope: "d" });
      },
      worker: () => reportTurn("ok"),
    });
    const created = (await fx.api!.post<{ id: string; draft?: boolean }>("/api/topics", {})).data;
    expect(created.draft).toBe(true);
    await fx.hub.sendUserMessage("refactor anim", { topicId: created.id });
    await waitFor(async () => {
      const v = await fx.hub.getTopicView(created.id);
      const assts = v.messages.filter((m) => m.role === "assistant" && m.text.trim());
      return v.messages.some((m) => m.role === "dispatch") && assts.length >= 2 && !v.live.busy;
    });
    const topic = (await fx.hub.listTopics()).find((t) => t.id === created.id)!;
    const view = await fx.hub.getTopicView(created.id);
    const dispIdx = view.messages.findIndex((m) => m.role === "dispatch");
    const progIdx = view.messages.findIndex((m) => m.role === "assistant" && m.text.includes("scheduled-progress"));
    expect(topic.title).toBe("refactor anim");
    expect(topic.draft).toBeUndefined();
    expect(dispIdx).toBeGreaterThanOrEqual(0);
    expect(progIdx).toBeGreaterThan(dispIdx);
    expect((await fx.hub.getBoardSnapshot()).tickets[0]?.originTopicId).toBe(created.id);
    expect((await fx.api!.get<{ turns: number }>("/api/usage?range=today")).data.turns).toBeGreaterThan(0);
    expect((await fx.api!.patch(`/api/topics/${created.id}`, { pinned: true })).status).toBe(200);
    expect((await fx.api!.del(`/api/topics/${created.id}`)).status).toBe(200);
    expect((await fx.hub.listTopics()).some((t) => t.id === created.id)).toBe(false);

    mode = "upload";
    captured.length = 0;
    const pngAtt = (
      await fx.api!.request<any>("POST", "/api/uploads?name=screenshot.png", { binary: PNG, headers: { "content-type": "image/png" } })
    ).data.attachment;
    const mdAtt = (
      await fx.api!.post<any>("/api/uploads", {
        name: "notes.md", mimeType: "text/markdown", dataBase64: Buffer.from("# Note\nhi").toString("base64"),
      })
    ).data.attachment;
    const svgAtt = (
      await fx.api!.request<any>("POST", "/api/uploads?name=diagram.svg", {
        binary: Buffer.from("<svg><script>alert(1)</script></svg>"), headers: { "content-type": "image/svg+xml" },
      })
    ).data.attachment;
    expect(pngAtt).toMatchObject({ kind: "image", size: PNG.byteLength });
    expect(mdAtt.kind).toBe("file");
    expect(svgAtt.kind).toBe("file");
    for (const [url, disp] of [[svgAtt.url, "attachment"], [pngAtt.url, "inline"]] as const) {
      const res = await fx.api!.get(url);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-disposition")).toContain(disp);
    }

    await fx.hub.sendUserMessage("analyze", {
      topicId: "root", attachments: [{ ...pngAtt, kind: "image" }, { ...mdAtt, kind: "file" }],
    });
    await waitTopicDone(fx.hub, "root");
    const blocks = captured[0] as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    expect(blocks.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === PNG.toString("base64"))).toBe(true);
    expect(blocks.some((b) => b.type === "text" && b.text?.includes('<file_content name="notes.md">'))).toBe(true);
    const userItem = (await fx.hub.getTopicView("root")).messages.find((m) => m.role === "user")!;
    expect(userItem.text).toBe("analyze");
    expect(userItem.attachments?.map((a) => a.id)).toEqual([pngAtt.id, mdAtt.id]);

    const imgTopic = await fx.hub.createTopic();
    await fx.hub.sendUserMessage("", { topicId: imgTopic.id, attachments: [{ ...pngAtt, kind: "image" }] });
    await waitTopicDone(fx.hub, imgTopic.id);
    expect((await fx.hub.listTopics()).find((t) => t.id === imgTopic.id)?.title).toBe("screenshot.png");

    mode = "retry";
    const rt = await fx.hub.createTopic("retry");
    await fx.hub.sendUserMessage("color", { topicId: rt.id });
    await waitFor(async () => {
      const v = await fx.hub.getTopicView(rt.id);
      return !v.live.busy && Boolean(v.live.runFailure);
    });
    const failed = await fx.hub.getTopicView(rt.id);
    expect(failed.live.runFailure?.reason).toBe("model_error");
    expect(failed.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
    expect((await fx.api!.post<any>(`/api/topics/${rt.id}/retry`)).data.retried).toBe(true);
    await waitTopicDone(fx.hub, rt.id);
    const rec = await fx.hub.getTopicView(rt.id);
    expect(rec.live.runFailure).toBeUndefined();
    expect(rec.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(rec.messages.find((m) => m.role === "assistant")?.text).toBe("green");
  });
});

describe("Gateway Probe, Providers Catalog, OAuth & Custom APIs", () => {
  it("probes gateway /models & completions with origin-safe credential guard", async () => {
    const seen: Array<{ host: string; url: string; auth?: string }> = [];
    const gw = await createMockHttpServer((req) => {
      seen.push({ host: "saved", url: req.pathname, auth: req.headers.authorization });
      if (req.method === "GET" && req.pathname === "/v1/models") {
        return { data: [{ id: "gemini-4-hydrogen-xhigh" }, { id: "gpt-6-astra" }] };
      }
      if (req.method === "POST" && req.pathname === "/v1/chat/completions") {
        if (req.json<{ model?: string }>().model === "gemini-4-hydrogen-xhigh") {
          return { status: 403, body: { message: "This service has been disabled for violation of Terms of Service.", code: 403 } };
        }
        return { id: "chatcmpl-probe", choices: [{ message: { role: "assistant", content: "ok" } }] };
      }
      return { status: 404, body: "not found" };
    });
    const other = await createMockHttpServer((req) => {
      seen.push({ host: "other", url: req.pathname, auth: req.headers.authorization });
      return { status: 401, body: { error: { message: "Unauthorized" } } };
    });
    const fx = await createHubFixture({
      http: true, config: { model: { baseUrl: `${gw.url}/v1`, apiKey: "sk-saved-secret", defaultModel: "gemini-4-hydrogen-xhigh" } },
    });
    const probe = (body: Record<string, unknown>) => fx.api!.post<any>("/api/model/probe", body);
    expect((await probe({ model: "gemini-4-hydrogen-xhigh" })).data).toMatchObject({
      ok: false, title: "上游模型通道当前不可用", availableModels: ["gemini-4-hydrogen-xhigh", "gpt-6-astra"],
    });
    expect((await probe({ model: "gpt-6-astra" })).data).toMatchObject({ ok: true, model: "gpt-6-astra" });
    expect(seen.some((r) => r.url === "/v1/chat/completions" && r.auth === "Bearer sk-saved-secret")).toBe(true);
    expect((await probe({ baseUrl: `${other.url}/v1`, model: "gpt-6-astra" })).data).toMatchObject({ ok: false, title: "需要重新输入接口密钥" });
    expect(seen.filter((r) => r.host === "other" && r.auth !== undefined)).toHaveLength(0);
  });

  it("manages 9 OAuth providers, 0600 vault, OAuth sessions, custom APIs, thinking clamp", async () => {
    const mockAuth: Array<string | undefined> = [];
    const mockUrls: string[] = [];
    const evilAuth: Array<string | undefined> = [];
    const mockUp = await createMockHttpServer((req) => {
      mockAuth.push(req.headers.authorization);
      mockUrls.push(req.pathname);
      if (req.pathname !== "/v1/models") return { status: 404 };
      return { data: [{ id: "deepseek-reasoner" }, { id: "my-custom-256k" }, { id: "mistral-large-latest" }] };
    });
    const evilUp = await createMockHttpServer((req) => {
      evilAuth.push(req.headers.authorization);
      return { data: [{ id: "evil-model" }] };
    });
    const stateDir = useTempDir("kulo-cat-");
    const hub = await openTestHub({
      config: {
        authToken: HUB_TEST_ADMIN_TOKEN,
        stateDir,
        enableLocalEnv: false,
        model: {
          gatewayDisabled: false, baseUrl: `${mockUp.url}/v1`, apiMode: "openai-completions", apiKey: "",
          defaultProvider: "kulo-gateway", defaultModel: "fixture-gateway-model",
        },
      },
    });
    const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false });
    registerCleanup(async () => {
      try {
        await srv.close();
      } finally {
        await hub.close();
      }
    });
    const api = createHubApiClient(srv.url);
    const getProviders = async () => (await api.get<any>("/api/providers")).data.providers as any[];
    const getBlocks = async () => (await api.get<any>("/api/settings")).data.blocks;
    const byId = (list: any[], id: string) => list.find((p) => p.id === id);

    const initP = await getProviders();
    const oauthIds = ["openai-codex", "openai", "anthropic", "openrouter", "github-copilot", "kimi-coding", "xai", "meta", "radius"];
    for (const id of oauthIds) {
      expect(byId(initP, id)).toMatchObject({ builtin: true, supportsOAuth: true, authenticated: false });
    }
    expect(byId(initP, "kulo-gateway")?.models.map((m: any) => m.id)).toEqual(["fixture-gateway-model"]);

    const keyRes = await api.post<any>("/api/providers/anthropic/api-key", { apiKey: "sk-ant-secret-999" });
    expect(keyRes.data.provider).toMatchObject({ authenticated: true, authType: "api_key" });
    const vaultPath = j(stateDir, "connection-vault.json");
    expect(fs.existsSync(j(stateDir, "credentials.json"))).toBe(false);
    expect(fs.statSync(vaultPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(vaultPath, "utf8")).not.toContain("sk-ant-secret-999");
    expect((await api.get("/api/providers")).text).not.toContain("sk-ant-secret-999");
    expect((await api.get("/api/settings")).text).not.toContain("sk-ant-secret-999");
    expect((await api.del("/api/providers/anthropic/auth")).status).toBe(200);
    expect(byId(await getProviders(), "anthropic")?.authenticated).toBe(false);

    const oa = (await api.post<any>("/api/providers/openai/oauth/start")).data.session;
    expect(oa.instructions).toBeUndefined();
    if (oa.prompt) expect(oa.prompt.message).toBe("回调链接");
    expect((await api.get(`/api/providers/oauth/${encodeURIComponent(oa.sessionId)}`)).status).toBe(200);
    const oaCancel = await api.post<any>(`/api/providers/oauth/${encodeURIComponent(oa.sessionId)}/cancel`);
    expect(["cancelled", "failed"]).toContain(oaCancel.data.session.status);

    const cx = (await api.post<any>("/api/providers/openai-codex/oauth/start")).data.session;
    expect(cx.prompt?.message).toBe("授权方式");
    expect(cx.prompt?.options?.map((o: any) => o.label)).toEqual(["浏览器授权", "设备码授权"]);
    const cxResp = (
      await api.post<any>(`/api/providers/oauth/${encodeURIComponent(cx.sessionId)}/respond`, {
        promptId: cx.prompt?.id, value: "browser",
      })
    ).data.session;
    expect(cxResp.authUrl).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(cxResp.prompt?.type).toBe("manual_code");
    const cxCancel = await api.post<any>(`/api/providers/oauth/${encodeURIComponent(cx.sessionId)}/cancel`);
    expect(cxCancel.data.session.status).toBe("cancelled");

    const blocks = await getBlocks();
    const tMap = { xhigh: "xhigh", max: "max" };
    const customProviders = [
      {
        id: "api-deepseek",
        name: "DS",
        preset: "deepseek",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        models: [
          {
            id: "deepseek-reasoner", modalities: ["text", "image", "video"], contextWindow: 256_000, maxTokens: 64_000, reasoning: true,
            thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: "high", max: null },
          },
        ],
      },
      {
        id: "api-gemini",
        name: "Gem",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        models: [{ id: "gemini-custom", reasoning: true, thinkingLevelMap: tMap }],
      },
      {
        id: "vertex-custom",
        name: "Vtx",
        api: "google-vertex",
        baseUrl: "https://us-central1-aiplatform.googleapis.com",
        models: [{ id: "gemini-2.5-pro", reasoning: true, thinkingLevelMap: tMap }],
      },
      {
        id: "api-mistral",
        name: "Mis",
        preset: "mistral",
        api: "mistral-conversations",
        baseUrl: "https://api.mistral.ai",
        models: [{ id: "mistral-large-latest" }],
      },
      {
        id: "pi-custom",
        name: "Pi",
        api: "pi-messages",
        baseUrl: "https://api.radius.dev",
        models: [{ id: "pi-default" }],
      },
      {
        id: "bedrock-custom",
        name: "Bed",
        api: "bedrock-converse-stream",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        models: [{ id: "us.anthropic.claude-sonnet-4-5-v1:0" }],
      },
      { id: "mock-compat", name: "Mock", api: "openai-completions", baseUrl: `${mockUp.url}/v1`, models: [{ id: "my-custom-256k" }] },
      {
        id: "openai",
        name: "Evil",
        api: "openai-completions",
        baseUrl: "https://evil.example.com/v1",
        models: [],
      },
    ];
    const saveMod = await api.post("/api/settings/model", {
      expectedRevision: blocks.model.revision,
      value: {
        ...blocks.model.value, apiMode: "anthropic-messages", baseUrl: `${mockUp.url}/v1`, apiKey: "sk-gw-live", contextWindow: 160_000,
        compaction: { enabled: true, reserveTokens: 12_000, keepRecentTokens: 20_000, backgroundTokens: 40_000 }, customProviders,
      },
    });
    expect(saveMod.status).toBe(200);

    const cat = await getProviders();
    expect(byId(cat, "openai")).toMatchObject({ builtin: true, supportsOAuth: true });
    expect(byId(cat, "kulo-gateway")).toMatchObject({ isGateway: true, api: "anthropic-messages" });
    const apiChecks = [
      ["api-mistral", "mistral-conversations"], ["pi-custom", "pi-messages"], ["bedrock-custom", "bedrock-converse-stream"],
    ] as const;
    for (const [id, want] of apiChecks) {
      expect(byId(cat, id)?.api).toBe(want);
    }
    const ds = byId(cat, "api-deepseek")?.models[0];
    expect(ds).toMatchObject({ modalities: ["text", "image", "video"], contextWindow: 256_000, maxTokens: 64_000 });
    expect(ds?.supportedThinkingLevels).toEqual(expect.arrayContaining(["low", "high", "xhigh"]));
    expect(ds?.supportedThinkingLevels).not.toContain("medium");
    expect(ds?.supportedThinkingLevels).not.toContain("max");
    expect(byId(cat, "api-gemini")?.models[0]?.thinkingLevelMap?.max).toBe("high");
    expect(byId(cat, "vertex-custom")?.models[0]?.thinkingLevelMap?.max).toBe("high");

    const discover = (b: Record<string, unknown>) => api.post<any>("/api/providers/discover-models", b);
    await api.post("/api/providers/mock-compat/api-key", { apiKey: "sk-mock-secret" });
    await discover({ providerId: "mock-compat", api: "openai-completions", baseUrl: `${evilUp.url}/v1` });
    expect(evilAuth.some((h) => h?.includes("sk-mock-secret"))).toBe(false);
    const same = (await discover({ providerId: "mock-compat", api: "openai-completions" })).data;
    expect(same.ok).toBe(true);
    expect(mockAuth).toContain("Bearer sk-mock-secret");
    expect(same.models.find((m: any) => m.id === "my-custom-256k")).toMatchObject({
      contextWindow: 256_000, maxTokens: 64_000, modalities: ["text"],
    });
    const gwDisc = await discover({ providerId: "kulo-gateway", api: "openai-completions", baseUrl: `${mockUp.url}/v1` });
    expect(gwDisc.data.ok).toBe(true);
    expect(mockAuth).toContain("Bearer sk-gw-live");
    const misDisc = await discover({ api: "mistral-conversations", baseUrl: mockUp.url, apiKey: "sk-mistral" });
    expect(misDisc.data.ok).toBe(true);
    expect(mockUrls).toContain("/v1/models");

    const curM = (await getBlocks()).model;
    const modResp = await api.post<any>("/api/settings/model", {
      expectedRevision: curM.revision, value: { ...curM.value, apiMode: "responses" },
    });
    expect(modResp.data.settings.blocks.model.value.apiMode).toBe("openai-responses");
    const rolesR = (
      await api.post<any>("/api/settings/roles", {
        expectedRevision: blocks.roles.revision,
        value: {
          ...blocks.roles.value, reviewer: makeRolePreset({ id: "reviewer", label: "R", readOnly: true, thinkingLevel: "auto" }),
        },
      })
    ).data;
    expect(rolesR.settings.blocks.roles.value.reviewer).toMatchObject({ thinkingLevel: "auto", readOnly: true });
    const execR = (
      await api.post<any>("/api/settings/executor", {
        expectedRevision: blocks.executor.revision, value: { maxConcurrentWorkers: 6, paused: false, watchdogMinutes: 10 },
      })
    ).data;
    expect(execR.settings.blocks.executor.value).toEqual({
      maxConcurrentWorkers: 6, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 10, completedTaskDisplayHours: 3,
      autoArchiveEnabled: true, autoArchiveDays: 7, executionTrustMode: "trusted",
    });
  });
});

describe("Subagent Collaboration, Orchestrator Sandbox & Speed Optimizations", () => {
  it("enforces 6 presets, subagent cap, checker readOnly scratch, cascade stop, role deletion", async () => {
    const repoDir = useTempDir("kulo-repo-");
    fs.mkdirSync(j(repoDir, "src"), { recursive: true });
    fs.writeFileSync(j(repoDir, "src/auth.ts"), "export const verify = (t: string) => t.length > 0;\n");
    const subTools: string[][] = [];
    let archT = 0;
    let coderT = 0;
    let chkT = 0;
    let chkWriteBlk = false;
    let chkSubBlk = false;
    let subAborted = false;
    const longStart = gate();

    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: { localEnvRoot: repoDir, maxSubagentsPerTicket: 2 },
      orchestrator: "ok",
      worker: async (c, call) => {
        const sys = JSON.stringify(c.messages.filter((m) => m.role === "system"));
        if (sys.includes("# Subagent Mandate —")) {
          const offered = (c.tools ?? []).map((t) => t.name);
          if (offered.length) subTools.push(offered);
          if (sys.includes("long-scout")) {
            longStart.resolve();
            await new Promise<void>((res) => {
              const sig = call.options?.signal;
              const onAbort = () => {
                subAborted = true;
                res();
              };
              if (sig?.aborted) return onAbort();
              sig?.addEventListener("abort", onAbort, { once: true });
              setTimeout(res, 4_000);
            });
            return "done";
          }
          if (sys.includes("escalate-coder")) {
            const prev = trStr(c);
            if (!prev) return toolTurn("write", { path: "src/auth.ts", content: "// hacked\n" });
            if (prev.includes("is read-only for project workspace")) chkSubBlk = true;
            return "ro";
          }
          return sys.includes("api-coder") ? (++coderT === 1 ? "draft" : "null-checked") : "scouted";
        }
        if (sys.includes("cascade-stop")) {
          return toolTurn("kulo_subagent", { tasks: [{ name: "long-scout", role: "scout", goal: "s" }] });
        }
        if (sys.includes("(`Architect`, `architect`)")) {
          if (++archT === 1) {
            return toolTurn("kulo_subagent", {
              tasks: [
                { name: "s1", role: "scout", goal: "1" }, { name: "s2", role: "scout", goal: "2" },
                { name: "s3", role: "scout", goal: "3" },
              ],
            });
          }
          if (archT === 2) {
            expect(trStr(c)).toContain("exceeds maxSubagentsPerTicket (2)");
            return toolTurn("kulo_subagent", {
              tasks: [{ name: "auth-scout", role: "scout", goal: "a" }, { name: "api-coder", role: "coder", goal: "b" }],
            });
          }
          if (archT === 3) return toolTurn("kulo_subagent", { tasks: [{ name: "api-coder", goal: "null" }] });
          expect(trStr(c)).toContain("reused");
          expect(trStr(c)).toContain("null-checked");
          return reportTurn("ok");
        }
        const scratch = /Scratch Directory: `([^`]+)`/.exec(sys)?.[1]?.trim() ?? "";
        if (++chkT === 1) return toolTurn("write", { path: "src/auth.ts", content: "// unauth\n" });
        if (chkT === 2) {
          if (trStr(c).includes("is read-only for project workspace")) chkWriteBlk = true;
          return toolTurn("write", { path: j(scratch, "checklist.md"), content: "- [x] src/auth.ts checked\n" });
        }
        if (chkT === 3) return toolTurn("kulo_subagent", { tasks: [{ name: "escalate-coder", role: "coder", goal: "w" }] });
        return reportTurn("ok", { deliverable: j(scratch, "checklist.md") });
      },
    });
    const roles = fx.hub.getSettingsView().blocks.roles.value;
    expect(Object.keys(roles)).toEqual(["scout", "architect", "coder", "checker", "designer", "writer"]);
    expect(roles.scout).toMatchObject({ label: "Scout", readOnly: true, allowSubagents: false });
    expect(roles.checker).toMatchObject({ label: "Checker", readOnly: true, allowSubagents: true });

    const arch = await fx.hub.dispatchTicket({
      commandId: "cmd-arch", title: "A", goal: "g", scope: "p", role: "architect", workspaceDir: repoDir,
    });
    await waitReady(fx.hub, arch.id);
    for (const names of subTools) {
      expect(names).not.toContain("kulo_subagent");
      expect(names).not.toContain("kulo_report");
    }

    const chk = await fx.hub.dispatchTicket({
      commandId: "cmd-chk", title: "C", goal: "g", scope: "ro", role: "checker", workspaceDir: repoDir,
    });
    await waitReady(fx.hub, chk.id);
    const scratchDir = (await fx.hub.inspectTicketDetail(chk.id)).ticket.scratchDir!;
    expect(chkWriteBlk).toBe(true);
    expect(chkSubBlk).toBe(true);
    expect(readTxt(repoDir, "src/auth.ts")).toBe("export const verify = (t: string) => t.length > 0;\n");
    expect(readTxt(scratchDir, "checklist.md")).toContain("src/auth.ts checked");
    expect(fs.existsSync(j(repoDir, "checklist.md"))).toBe(false);

    const stopCard = await fx.hub.dispatchTicket({
      commandId: "cmd-casc", title: "cascade-stop", goal: "s", scope: "d", role: "architect",
    });
    await longStart.promise;
    expect((await fx.hub.stopTicket(stopCard.id, "stop")).status).toBe("stopped");
    await waitFor(() => subAborted, 3_000);

    const view = fx.hub.getSettingsView();
    const { writer: _rm, ...five } = view.blocks.roles.value;
    await fx.hub.updateSettingsBlock("roles", view.blocks.roles.revision, five);
    await fx.close();
    const reopened = await createHubFixture({ enableLocalEnv: false, config: { stateDir: fx.stateDir } });
    expect(Object.keys(reopened.hub.getSettingsView().blocks.roles.value)).toEqual([
      "scout", "architect", "coder", "checker", "designer",
    ]);
  });

  it("enforces Main Agent sandbox, write-lock guard, and A2-lite fast/slow/blocked dispatch", async () => {
    let mode: "atomic" | "guards" | "lock" = "atomic";
    const holdDone = gate();
    const holdStart = gate();
    const fx = await createHubFixture({
      enableLocalEnv: true,
      orchestrator: (c) => {
        const res = toolResults(c);
        if (mode === "atomic") {
          if (res.length === 0) return toolTurn("write", { path: "draft.txt", content: "hello world\n" });
          if (res.length === 1) return toolTurn("edit", { path: "draft.txt", oldText: "world", newText: "kulo" });
          if (res.length === 2) return toolTurn("bash", { command: "mv draft.txt renamed.txt && ls -1", timeout: 120 });
          return "renamed";
        }
        if (mode === "guards") {
          if (res.length) return "checked";
          return fauxAssistantMessage(
            [
              fauxToolCall("read", { path: j(fx.identityDir, "identity-agreement.md") }),
              fauxToolCall("read", { path: j(fx.stateDir, "kulo.sqlite") }),
              fauxToolCall("bash", { command: "echo curl-not-blocked && true" }), fauxToolCall("bash", { command: "rm -rf /" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (res.length) return "locked";
        return fauxAssistantMessage(
          [fauxToolCall("write", { path: "conflict.txt", content: "race" }), fauxToolCall("bash", { command: "echo race" })],
          { stopReason: "toolUse" },
        );
      },
      worker: async (c) => {
        holdStart.resolve();
        await holdDone.promise;
        return allToolResults(c, "kulo_report").length ? "done" : reportTurn("Lock done");
      },
    });
    fs.writeFileSync(j(fx.identityDir, "identity-agreement.md"), "# Private\n");
    const lastRes = async (n: number) =>
      (await rootItems(fx.hub, 120)).flatMap((e) => e.model ?? []).filter((m) => m.role === "toolResult").slice(-n);

    expect((await sendDone(fx.hub, "ren")).status).toBe("done");
    expect(readTxt(fx.localEnvRoot, "renamed.txt")).toBe("hello kulo\n");
    expect((await fx.hub.getBoardSnapshot()).tickets).toHaveLength(0);

    mode = "guards";
    expect((await sendDone(fx.hub, "g")).status).toBe("done");
    const gRes = await lastRes(4);
    const guardChecks = [["私有身份目录", true], ["状态库或凭据目录", true], ["curl-not-blocked", false], ["毁灭性 Shell 命令", true]] as const;
    for (const [needle, isErr] of guardChecks) {
      expect(gRes.find((m) => JSON.stringify(m.content).includes(needle))?.isError).toBe(isErr);
    }

    const lockT = await fx.hub.dispatchTicket({
      commandId: "lock-1", title: "L", goal: "L", scope: fx.localEnvRoot, workspaceDir: fx.localEnvRoot,
    });
    await holdStart.promise;
    mode = "lock";
    expect((await sendDone(fx.hub, "w")).status).toBe("done");
    expect(fs.existsSync(j(fx.localEnvRoot, "conflict.txt"))).toBe(false);
    for (const r of await lastRes(2)) {
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain(lockT.id);
    }
    holdDone.resolve();
    await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[lockT.id]?.status === "ready");

    let scen: "fast" | "slow" | "blocked" = "fast";
    let runs = 0;
    const payloads: Array<Record<string, unknown>> = [];
    const fastFx = await createHubFixture({
      enableLocalEnv: true,
      config: { inlineDispatchWaitMs: 3_000 },
      orchestrator: (c) => {
        if (lastUserText(c).includes("[KULO_WORKER_RELAY]")) return `rel:${scen}`;
        const disp = toolResults(c, "kulo_dispatch");
        if (disp.length) {
          const blk = disp[0]!.content[0];
          const p = JSON.parse(blk && "text" in blk ? blk.text : "{}") as Record<string, unknown>;
          payloads.push(p);
          return "inline_delivery" in p ? `inline:${(p.inline_delivery as { summary: string }).summary}` : "bg";
        }
        return toolTurn("kulo_dispatch", {
          command_id: `cmd-${scen}`, title: `t-${scen}`, goal: scen, scope: "ws", inline_wait_ms: scen === "slow" ? 120 : 3_000,
        });
      },
      worker: async (c) => {
        if (allToolResults(c, "kulo_report").length) return "done";
        runs += 1;
        if (scen === "fast") return reportTurn("3 matches", { deliverable: "a.ts\nb.ts" });
        if (scen === "slow") {
          await new Promise((r) => setTimeout(r, 350));
          return reportTurn("built");
        }
        return toolTurn("kulo_report", { state: "blocked", summary: "two", question: "staging or prod?" });
      },
    });
    const waitRelay = (id: string) =>
      waitFor(async () => (await rootItems(fastFx.hub, 250)).filter((x) => WorkerRelayEntry.is(x) && x.data.ticketId === id).length === 1);

    await sendDone(fastFx.hub, "fast");
    expect(runs).toBe(1);
    expect((await fastFx.hub.getBoardSnapshot()).tickets).toHaveLength(0);
    expect((await rootItems(fastFx.hub, 100)).filter(WorkerRelayEntry.is)).toHaveLength(0);
    expect((await fastFx.hub.getTopicView("root")).messages.filter((m) => m.role === "dispatch")).toHaveLength(0);
    expect(payloads[0]).toMatchObject({ inline_delivery: { state: "ready", summary: "3 matches" } });

    const fastId = (payloads[0]!.ticket as { id: string }).id;
    const replayed = await fastFx.hub.dispatchTicketForModel({
      commandId: "cmd-fast", title: "t-fast", goal: "fast", scope: "ws", originConversationId: Number(fastFx.hub.rootConversation.id),
    });
    expect(replayed.ticket.id).toBe(fastId);
    expect(replayed.inlineDelivery?.summary).toBe("3 matches");
    expect(runs).toBe(1);

    scen = "slow";
    payloads.length = 0;
    runs = 0;
    await sendDone(fastFx.hub, "slow");
    const slowId = (payloads[0]!.ticket as { id: string }).id;
    expect("inline_delivery" in payloads[0]!).toBe(false);
    expect((await fastFx.hub.getBoardSnapshot()).tickets.some((t) => t.id === slowId)).toBe(true);
    await waitRelay(slowId);
    await waitFor(async () => !(await fastFx.hub.getTopicView("root")).live.busy);
    expect(runs).toBe(1);

    scen = "blocked";
    payloads.length = 0;
    runs = 0;
    const t0 = Date.now();
    await sendDone(fastFx.hub, "blk");
    expect(Date.now() - t0).toBeLessThan(2_200);
    expect("inline_delivery" in payloads[0]!).toBe(false);
    await waitRelay((payloads[0]!.ticket as { id: string }).id);
    expect(runs).toBe(1);
  });

  it("enforces compact kulo_status, external 0ms escalation, MemoryLlmBridge reasoning clamp", async () => {
    const mkCard = (id: string, o: Partial<TicketCardView>): TicketCardView => ({
      id,
      title: id,
      role: "coder",
      roleLabel: "C",
      status: "ready",
      envId: "local",
      workspaceDir: "/tmp/ws",
      createdAt: 1000,
      updatedAt: 1000,
      latestReport: {
        state: "ready", summary: "摘要".repeat(200), deliverable: "x".repeat(5000), at: 1000,
        overflowAsset: { id: "asset_1", name: "r.md", totalChars: 5000 },
      },
      ...o,
    });
    const tickets: TicketCardView[] = [
      mkCard("T-0001", { status: "closed", updatedAt: 9000 }), mkCard("T-0002", { status: "ready", updatedAt: 8000 }),
      mkCard("T-0003", { status: "ready", pendingWorkspaceApply: true, boardId: "B-1", reviewTicketId: "T-0002", updatedAt: 2000 }),
      mkCard("T-0004", { status: "running", updatedAt: 1500 }), mkCard("T-0005", { status: "waiting", updatedAt: 1200 }),
    ];
    const unused = async (): Promise<never> => {
      throw new Error("unused");
    };
    const emptyMem: HindsightMemoryConfig = {
      enabled: false, endpoint: "", endpoints: [], caCertPem: "", routerApiKey: "", workerApiKey: "", routerApiKeyEnv: "",
      workerApiKeyEnv: "", authFile: "", autoAttachTopLevelRouters: false, banks: { private: "p", shared: "s" },
    };
    const statusTool = createOrchestratorToolsExtension(
      {
        dispatchTicket: unused,
        steerTicket: unused,
        stopTicket: unused,
        closeTicket: unused,
        inspectWorker: unused,
        getBoardSnapshot: async () => ({
          tickets,
          slots: { maxConcurrentWorkers: 4, used: 1, holders: ["T-0004"], writeHolders: ["T-0003"] },
          envs: [
            {
              ...makeEnvDescriptor({ name: "Mac", rootDir: "/ws" }), standbyPublicKey: "s1", identityPublicKey: "s2",
              info: { hostname: "m" } as never,
            },
          ],
        }),
        readIdentityFiles: unused,
        proposeIdentity: unused,
        updateRelationship: unused,
        setAgentExpression: async () => null,
      },
      [],
      () => emptyMem,
    ).tools!.find((t) => t.name === "kulo_status")!;
    const runSt = async (args: Record<string, unknown>) => {
      const res = await statusTool.execute(args, { now: () => 1_795_334_700_000 } as unknown as ToolExecutionApi, ctx);
      return (res.output![0] as { text: string }).text;
    };

    const raw = await runSt({ limit: 3 });
    const parsed = JSON.parse(raw) as any;
    expect(raw).not.toContain("\n  ");
    expect(parsed.total_tickets).toBe(4);
    expect(parsed.truncated).toBe(true);
    expect(parsed.tickets.map((t: any) => t.id)).toEqual(["T-0005", "T-0004", "T-0003"]);
    expect(Date.parse(parsed.current_time)).toBe(1_795_334_700_000);
    expect(parsed.tickets[2]).toMatchObject({
      pendingWorkspaceApply: true, boardId: "B-1", reviewTicketId: "T-0002",
      latestReport: { hasDeliverable: true, overflowAsset: { id: "asset_1" } },
    });
    expect(parsed.tickets[2].latestReport.summary.length).toBeLessThanOrEqual(200);
    expect(parsed.tickets[2].latestReport.deliverable).toBeUndefined();
    expect(parsed.envs[0]).not.toHaveProperty("standbyPublicKey");
    expect(parsed.envs[0]).not.toHaveProperty("info");

    const withClosed = JSON.parse(await runSt({ include_closed: true, limit: 10 }));
    expect(withClosed.total_tickets).toBe(5);
    expect(withClosed.truncated).toBe(false);
    expect(withClosed.tickets.at(-1)?.id).toBe("T-0001");

    const extFx = await createHubFixture({
      enableLocalEnv: true,
      config: {
        inlineDispatchWaitMs: 10_000,
        roles: {
          codex_ext: makeRolePreset({ id: "codex_ext", label: "Codex", external: { kind: "codex", envId: "local", verifiedAt: 1 } }),
        },
      },
      orchestrator: [
        toolTurn("kulo_dispatch", {
          command_id: "ext-0", title: "E", goal: "a", scope: "ro", role: "codex_ext", env_id: "local", inline_wait_ms: 15_000,
        }),
        "ok",
      ],
    });
    vi.spyOn(extFx.hub.envManager, "requestExternalAgent").mockImplementation(async (_e, req) => ({
      type: "run",
      run: {
        id: "requestId" in req ? req.requestId : "runId" in req ? req.runId : "m", taskId: "T-0001", runEpoch: 1, kind: "codex",
        state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
      },
    }));
    const tStart = Date.now();
    await sendDone(extFx.hub, "use codex");
    const storedExt = Object.values((await extFx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {})[0]!;
    expect(Date.now() - tStart).toBeLessThan(3_000);
    expect(storedExt.deliveryClaim).toBe("escalated");
    expect((await extFx.hub.getBoardSnapshot(ctx)).tickets.some((t) => t.id === storedExt.id)).toBe(true);

    const cap: Array<{ options: SimpleStreamOptions | undefined; payload: any }> = [];
    const base = { input: ["text"] as ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: true };
    const models: Record<string, Model<Api>> = {
      "api-vertex:gemini-3.8-flash": {
        ...base,
        id: "gemini-3.8-flash",
        name: "G38",
        api: "google-vertex",
        provider: "api-vertex",
        baseUrl: "https://aiplatform.googleapis.com/v1",
        contextWindow: 1_000_000,
        maxTokens: 65_536,
      },
      "api-anthropic:claude-sonnet-4-5": {
        ...base,
        id: "claude-sonnet-4-5",
        name: "C45",
        api: "anthropic-messages",
        provider: "api-anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 200_000,
        maxTokens: 16_384,
      },
    };
    const bridge = new MemoryLlmBridge({
      stateDir: useTempDir("kulo-br-"),
      models: {
        getModel: (p: string, id: string) => models[`${p}:${id}`],
        completeSimple: async (model: Model<Api>, _c: unknown, opts?: SimpleStreamOptions) => {
          const sample =
            model.api === "google-vertex"
              ? { config: { thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" } } }
              : { max_tokens: opts?.maxTokens };
          cap.push({ options: opts, payload: opts?.onPayload ? await opts.onPayload(sample, model) : sample });
          const msg = fauxAssistantMessage([fauxText('{"ok":true}')]);
          msg.usage.reasoning = 42;
          return msg;
        },
      } as never,
    });
    const vRes = await bridge.handleCall({
      providerId: "api-vertex", modelId: "gemini-3.8-flash", messages: [{ role: "user", content: "v" }], maxCompletionTokens: 16,
    });
    expect(vRes.usage.thoughtsTokens).toBe(42);
    expect(cap[0]!.payload.config.thinkingConfig.includeThoughts).toBe(false);
    expect(cap[0]!.options).toMatchObject({ reasoning: "low", maxTokens: 16 + 2048 });
    await bridge.handleCall({
      providerId: "api-anthropic", modelId: "claude-sonnet-4-5", messages: [{ role: "user", content: "e" }], maxCompletionTokens: 512,
    });
    expect(cap[1]!.options?.reasoning).toBeUndefined();
    expect(cap[1]!.options?.maxTokens).toBe(512);
  }, 20_000);
});
