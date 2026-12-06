import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels, createProvider, fauxAssistantMessage, fauxText, fauxToolCall,
  type Api, type AssistantMessage, type Model, type Models,
  type ModelsSimpleStreamOptions, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  AssistantEntry, createRegistry, defineExtension, defineTool, Harness,
  MemoryStorage, type ConversationId, type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import {
  describeKuloError, redactSensitiveText, type CustomModelConfig,
  type ThinkingLevelOption, type TicketCardView,
} from "@kulo/protocol";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import { normalizeOpenAIBaseUrl, resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import {
  createCredentialRedactionExtension, redactCredentialData,
  scrubStoredConversationSecrets, wrapRedactedStorage,
} from "../packages/hub/src/credential-redaction.js";
import { MemoryLlmBridge } from "../packages/hub/src/memory-llm-bridge.js";
import {
  MAX_NATIVE_CONTENT_BYTES, addNativeWebSearch, nativeContentHash,
  supportsNativeWebSearch, withNativeToolsModels, type NativeSearchMessage,
} from "../packages/hub/src/model-native-tools.js";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { KuloProviderManager, toProviderModelItem } from "../packages/hub/src/providers.js";
import { KuloSettingsDoc, applySettingsBlockUpdate } from "../packages/hub/src/settings.js";
import { migrateGoogleXhighOnHydrate } from "../packages/hub/src/settings-roles.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { createOrchestratorToolsExtension } from "../packages/hub/src/tools-router.js";
import {
  makeEnvDescriptor, makeHindsightConfig, makeRolePreset, makeTicketCard,
} from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  allToolResults, allToolResultsText, allUserText, collectContextTools, createHubApiClient,
  createHubFixture, extractSkillCatalog, extractSystemText, lastUserText, reportTurn,
  sendAndWait, textTurn, toolResultText, toolResults, toolTurn,
  waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import {
  TINY_PNG, TINY_PNG_B64, createGate, registerCleanup, useTempDir, waitFor, writeFile,
} from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());
const j = path.join;
const rd = (b: string, r: string) => fs.readFileSync(j(b, r), "utf8");
const items = async (h: KuloHub, n = 200) =>
  (await h.rootConversation.entries({ order: "ascending" }, n, undefined, ctx)).items;
const mkHub = (o: Parameters<typeof createHubFixture>[0] = {}) =>
  createHubFixture({ enableLocalEnv: true, ...o });
const reopenHub = (stateDir: string) =>
  createHubFixture({ enableLocalEnv: false, config: { stateDir } });
const disp = (h: KuloHub, id: string, extra: Record<string, unknown> = {}) =>
  h.dispatchTicket({ commandId: id, title: id, goal: id, scope: "d", ...extra });
const dispTool = (id: string, extra: Record<string, unknown> = {}) =>
  toolTurn("kulo_dispatch", { command_id: id, title: id, goal: id, scope: "d", ...extra });
const brd = (h: KuloHub) => h.getBoardSnapshot();
const tv = (h: KuloHub, id = "root") => h.getTopicView(id);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const has = (s: string, sub: string) => expect(s).toContain(sub);

describe("Kulo Core Hub + Pi Env End-to-End", () => {
  it("runs local CodingTools dispatch, relays back, persists SQLite across restart", async () => {
    const fx = await mkHub({
      orchestrator: (c) =>
        allUserText(c).includes("[KULO_WORKER_RELAY]") ? "verified"
          : allToolResults(c).length ? "dispatched"
            : dispTool("cmd-hello-1", { role: "engineer" }),
      worker: [
        toolTurn("write", { path: "greeting.txt", content: "Hello from Kulo Pi Env!\n" }),
        toolTurn("bash", { command: "cat greeting.txt" }),
        reportTurn("match", { deliverable: "greeting.txt" }),
      ],
    });
    eq((await sendAndWait(fx.hub, "write greeting")).status, "done");
    await waitFor(async () => {
      const s = await fx.hub.getFullClientSnapshot();
      return s.tickets[0]?.status === "ready" && s.messages.some((m) => m.text.includes("verified"));
    });
    const b = await brd(fx.hub);
    eq([b.tickets.length, b.slots.used, rd(b.tickets[0]!.workspaceDir, "greeting.txt")], [1, 0, "Hello from Kulo Pi Env!\n"]);
    await fx.close();

    const p = await (await reopenHub(fx.stateDir)).hub.getFullClientSnapshot();
    eq(p.messages.some((m) => m.text.includes("verified")), true);
    mo(p.tickets[0], { id: "T-0001", status: "ready", latestReport: { summary: "match" } });
  });

  it("executes Worker tools on remote KuloEnvAgent over /ws/env and verifies /ws/client", async () => {
    const remDir = useTempDir("kulo-rem-");
    const fx = await createHubFixture({
      http: true,
      enableLocalEnv: false,
      authToken: "secret-test-token",
      config: { envTokens: { "macbook-pro": "remote-tok" }, workerEnvIds: ["macbook-pro"] },
      orchestrator: "ok",
      worker: [
        toolTurn("write", { path: "laptop-note.md", content: "# WS Tunnel\n" }),
        toolTurn("edit", { path: "laptop-note.md", edits: [{ oldText: "WS Tunnel", newText: "Reverse WS Verified" }] }),
        reportTurn("ok"),
      ],
    });
    await startEnvAgent({
      hubUrl: fx.server!.envWsUrl, envId: "macbook-pro", name: "MBP", rootDir: remDir, authToken: "remote-tok",
    });
    mo(fx.hub.envManager.listEnvs(), [{ id: "macbook-pro", online: true }]);
    const ws = await connectWsClient(`${fx.server!.clientWsUrl}?token=secret-test-token`);
    eq((await ws.nextJson<{ type: string }>()).type, "hub.snapshot");
    const card = await disp(fx.hub, "cmd-rem-1", { role: "writer", envId: "macbook-pro" });
    eq([card.envId, card.workspaceDir.startsWith(remDir)], ["macbook-pro", true]);
    await waitForTicketStatus(fx.hub, card.id);
    has(rd(card.workspaceDir, "laptop-note.md"), "Reverse WS Verified");
  });

  it("enforces worker shell safety hook and maxConcurrentWorkers=1 FIFO slot pool", async () => {
    let blocked = false;
    const fx = await mkHub({
      config: { maxConcurrentWorkers: 1 },
      orchestrator: "ok",
      worker: (c) => {
        const res = allToolResultsText(c);
        if (!blocked && !res) return toolTurn("bash", { command: "rm -rf /" });
        if (res.includes("Blocked high-risk shell command")) blocked = true;
        return reportTurn("ok");
      },
    });
    let maxUsed = 0;
    registerCleanup(fx.hub.subscribe({
      onTickets: (_t, s) => {
        maxUsed = Math.max(maxUsed, s.used);
      },
    }));
    const queued = await Promise.all([1, 2, 3].map((n) => disp(fx.hub, `slot-${n}`)));
    await waitFor(async () => {
      const b = await brd(fx.hub);
      return queued.every((q) => b.tickets.find((t) => t.id === q.id)?.status === "ready") && b.slots.used === 0;
    }, 12_000);
    eq([blocked, maxUsed <= 1, (await brd(fx.hub)).slots.max], [true, true, 1]);
  });

  it("resolves thinking_level='high' and runs silent WorkerWatchdog with kulo_inspect", async () => {
    let reasoning: string | undefined;
    let inspected = false;
    const g = createGate();
    const fx = await mkHub({
      scripted: { models: [{ id: "gpt-4o", reasoning: true }] },
      config: { watchdogMinutes: 5, model: { thinkingLevel: "low" } },
      hubInit: { watchdogCheckIntervalMs: 60, watchdogStallMsOverride: 140 },
      orchestrator: (c) => {
        const u = lastUserText(c);
        const ts = toolResults(c).map((m) => m.toolName);
        if (u.includes("[KULO_WORKER_WATCHDOG]")) {
          if (!ts.includes("kulo_inspect")) return toolTurn("kulo_inspect", { ticket_id: "T-0001" });
          inspected = true;
          g.resolve();
          return "[WATCHDOG_OK]";
        }
        if (u.includes("[KULO_WORKER_RELAY]")) return "build-done";
        return ts.includes("kulo_dispatch") ? "dispatched" : dispTool("wd-1", { role: "engineer", thinking_level: "high" });
      },
      worker: async (c, call) => {
        if (allToolResults(c, "kulo_report").length) return "done";
        reasoning = call.options?.reasoning;
        await g.promise;
        return reportTurn("done");
      },
    });
    await fx.hub.sendUserMessage("run build");
    await waitFor(async () => {
      const [b, v] = await Promise.all([brd(fx.hub), tv(fx.hub)]);
      return inspected && b.tickets[0]?.status === "ready" && v.messages.some((m) => m.text.includes("build-done"));
    }, 12_000);
    const det = await fx.hub.inspectWorker("T-0001");
    eq([reasoning, det.status, det.recentEntries.length > 0], ["high", "ready", true]);
    eq((await tv(fx.hub)).messages.some((m) => m.text.includes("[KULO_WORKER_WATCHDOG]") || m.text.trim() === "[WATCHDOG_OK]"), false);
  });
});

describe("Identity, Topics, Uploads & Error Diagnostics", () => {
  it("normalizes OpenAI origins and classifies model errors with secret redaction", () => {
    for (const [raw, want] of [
      ["https://api.example.com", "https://api.example.com/v1"],
      ["https://api.example.com/", "https://api.example.com/v1"],
      ["https://api.example.com/v1", "https://api.example.com/v1"],
      ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1"],
    ] as const) eq(normalizeOpenAIBaseUrl(raw), want);

    const tos403 = describeKuloError({
      reason: "model_error",
      modelId: "gemini-4-hydrogen-xhigh",
      detail: '403: {"message":"This service has been disabled in this account for violation of Terms of Service.","type":"upstream_error","code":403}',
    });
    mo(tos403, { kind: "upstream_disabled", statusCode: 403, title: "上游模型通道当前不可用", suggestModelSettings: true, isUserAbort: false });
    has(tos403.hint, "gemini-4-hydrogen-xhigh");
    has(tos403.hint, "并非图片或附件上传失败");

    for (const [inp, want] of [
      [{ reason: "model_error", detail: '503: {"error":{"message":"auth_unavailable: no auth available (providers=antigravity)"}}' }, { kind: "upstream_disabled", statusCode: 503 }],
      [{ reason: "aborted" }, { isUserAbort: true, kind: "user_abort" }],
      [{ reason: "aborted", detail: "restart cutoff" }, { isUserAbort: false, kind: "interrupted" }],
      [{ reason: "turn_limit" }, { kind: "turn_limit", retryable: true }],
    ] as const) mo(describeKuloError(inp as never), want);

    const leak = describeKuloError({ reason: "model_error", detail: "401: Incorrect API key provided: sk-abcdefgh1234567890" });
    mo(leak, { kind: "auth", statusCode: 401 });
    eq([leak.rawDetail.includes("sk-••••"), leak.rawDetail.includes("1234567890")], [true, false]);
  });

  it("manages topics, uploads, multimodal, retry, identity CAS/isolation & settings rollback", async () => {
    const captured: unknown[] = [];
    const st = { mode: "topic" as "topic" | "upload" | "retry" | "id", retries: 0, wTurn: 0, rootCtx: "", workerCtx: "", wBlk: false };
    const webDistDir = useTempDir("kulo-web-");
    writeFile(j(webDistDir, "index.html"), '<!doctype html><div id="root"></div>');
    const fx = await mkHub({
      http: { webDistDir },
      scripted: { models: [{ id: "gpt-4o", input: ["text", "image"] }] },
      orchestrator: (c) => {
        if (st.mode === "id") {
          st.rootCtx = JSON.stringify(c);
          if (allUserText(c).includes("[KULO_WORKER_RELAY]")) return "iso-ok";
          return allToolResults(c).length ? "handed" : dispTool("cmd-id");
        }
        const lastU = [...c.messages].reverse().find((m) => m.role === "user");
        if (lastU) captured.push(lastU.content);
        if (st.mode === "upload") return "got-att";
        if (st.mode === "retry") {
          return ++st.retries === 1
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: '403: {"message":"This service has been disabled for violation of Terms of Service.","code":403}' })
            : "green";
        }
        if (allUserText(c).includes("[KULO_WORKER_RELAY]")) return "task-done";
        return allToolResults(c).length ? "scheduled-progress" : dispTool("cmd-topic", { user_summary: "s" });
      },
      worker: (c) => {
        if (st.mode !== "id") return reportTurn("ok");
        st.workerCtx = JSON.stringify(c);
        if (++st.wTurn === 1) return toolTurn("read", { path: j(fx.identityDir, "identity-agreement.md") });
        if (st.workerCtx.includes("Blocked access to Kulo's private identity directory")) st.wBlk = true;
        return reportTurn("ok");
      },
    });
    const api = fx.api!;
    const h = fx.hub;

    const created = (await api.post<{ id: string; draft?: boolean }>("/api/topics", {})).data;
    eq(created.draft, true);
    await h.sendUserMessage("refactor anim", { topicId: created.id });
    const view = await waitForTopicSettled(h, created.id, (v) =>
      v.messages.some((m) => m.role === "dispatch") && v.messages.filter((m) => m.role === "assistant" && m.text.trim()).length >= 2,
    );
    const topic = (await h.listTopics()).find((t) => t.id === created.id)!;
    const dispIdx = view.messages.findIndex((m) => m.role === "dispatch");
    const progIdx = view.messages.findIndex((m) => m.role === "assistant" && m.text.includes("scheduled-progress"));
    eq([topic.title, topic.draft, dispIdx >= 0, progIdx > dispIdx], ["refactor anim", undefined, true, true]);
    eq((await brd(h)).tickets[0]?.originTopicId, created.id);
    expect((await api.get<{ turns: number }>("/api/usage?range=today")).data.turns).toBeGreaterThan(0);
    eq([(await api.patch(`/api/topics/${created.id}`, { pinned: true })).status, (await api.del(`/api/topics/${created.id}`)).status], [200, 200]);
    eq((await h.listTopics()).some((t) => t.id === created.id), false);

    st.mode = "upload";
    captured.length = 0;
    const upBin = (name: string, binary: Buffer, ct: string) =>
      api.request<any>("POST", `/api/uploads?name=${name}`, { binary, headers: { "content-type": ct } }).then((r) => r.data.attachment);
    const pngAtt = await upBin("screenshot.png", TINY_PNG, "image/png");
    const svgAtt = await upBin("diagram.svg", Buffer.from("<svg><script>alert(1)</script></svg>"), "image/svg+xml");
    const mdAtt = (await api.post<any>("/api/uploads", {
      name: "notes.md", mimeType: "text/markdown", dataBase64: Buffer.from("# Note\nhi").toString("base64"),
    })).data.attachment;
    mo(pngAtt, { kind: "image", size: TINY_PNG.byteLength });
    eq([mdAtt.kind, svgAtt.kind], ["file", "file"]);
    for (const [url, dispHdr] of [[svgAtt.url, "attachment"], [pngAtt.url, "inline"]] as const) {
      const res = await api.get(url);
      eq(res.headers.get("x-content-type-options"), "nosniff");
      has(res.headers.get("content-disposition") ?? "", dispHdr);
    }
    await h.sendUserMessage("analyze", { topicId: "root", attachments: [{ ...pngAtt, kind: "image" }, { ...mdAtt, kind: "file" }] });
    const rootV = await waitForTopicSettled(h, "root");
    const blocks = captured[0] as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    eq([
      blocks.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === TINY_PNG_B64),
      blocks.some((b) => b.type === "text" && b.text?.includes('<file_content name="notes.md">')),
    ], [true, true]);
    const uItem = rootV.messages.find((m) => m.role === "user")!;
    eq([uItem.text, uItem.attachments?.map((a) => a.id)], ["analyze", [pngAtt.id, mdAtt.id]]);

    const imgT = await h.createTopic();
    await h.sendUserMessage("", { topicId: imgT.id, attachments: [{ ...pngAtt, kind: "image" }] });
    await waitForTopicSettled(h, imgT.id);
    eq((await h.listTopics()).find((t) => t.id === imgT.id)?.title, "screenshot.png");

    st.mode = "retry";
    const rt = await h.createTopic("retry");
    await h.sendUserMessage("color", { topicId: rt.id });
    const failed = await waitForTopicSettled(h, rt.id, (v) => Boolean(v.live.runFailure));
    eq([failed.live.runFailure?.reason, failed.messages.filter((m) => m.role === "assistant").length], ["model_error", 0]);
    eq((await api.post<any>(`/api/topics/${rt.id}/retry`)).data.retried, true);
    const rec = await waitForTopicSettled(h, rt.id);
    eq([rec.live.runFailure, rec.messages.filter((m) => m.role === "user").length, rec.messages.find((m) => m.role === "assistant")?.text], [undefined, 1, "green"]);

    st.mode = "id";
    const idf = h.identityFiles;
    const init = await idf.read("identity-agreement.md");
    eq([init.exists, init.version.sha256], [false, null]);
    const saveId = (expected: typeof init.version, content: string, summary: string) =>
      idf.save({ file: "identity-agreement.md", expected, content, summary, dualSignConfirmed: true });
    const v1 = await saveId(init.version, "# Id\nSECRET_NICKNAME=KakaBoss\n", "init");
    eq([v1.unchanged, Boolean(v1.backupId)], [false, true]);
    await expect(saveId(init.version, "stale", "conflict")).rejects.toMatchObject({ status: 409 });
    const v2 = await saveId(v1.version, "# Id\nSECRET_NICKNAME=Changed\n", "v2");
    await idf.rollback({ file: "identity-agreement.md", expected: v2.version, backupId: v2.backupId!, summary: "rb", dualSignConfirmed: true });
    has((await idf.read("identity-agreement.md")).content, "SECRET_NICKNAME=KakaBoss");

    const idTopic = await h.createTopic("id-check");
    await h.sendUserMessage("check", { topicId: idTopic.id });
    await waitFor(async () => (await brd(h)).tickets.find((t) => t.title === "cmd-id")?.status === "ready");
    eq([st.rootCtx.includes("SECRET_NICKNAME=KakaBoss"), st.workerCtx.includes("SECRET_NICKNAME=KakaBoss"), st.wBlk], [true, false, true]);

    const idx = await api.get("/");
    eq([idx.status, idx.text.includes('<div id="root"></div>')], [200, true]);
    const cfg = (await api.get<any>("/api/settings")).data;
    eq(cfg.blocks.presentation.value.agentName, "Kulo");
    const upd = await api.post<any>("/api/settings/presentation", {
      expectedRevision: cfg.blocks.presentation.revision,
      value: { agentName: "墨 (Kulo)", workbenchName: "W" },
    });
    eq([upd.status, upd.data.settings.blocks.presentation.value.agentName], [200, "墨 (Kulo)"]);
    const rev = upd.data.settings.globalRevision;
    const rb = await api.post<any>("/api/settings/rollback", { toRevision: rev, expectedGlobalRevision: rev });
    eq([rb.status, rb.data.settings.blocks.presentation.value.agentName], [200, "Kulo"]);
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
        return req.json<{ model?: string }>().model === "gemini-4-hydrogen-xhigh"
          ? { status: 403, body: { message: "This service has been disabled for violation of Terms of Service.", code: 403 } }
          : { id: "chatcmpl-probe", choices: [{ message: { role: "assistant", content: "ok" } }] };
      }
      return { status: 404, body: "not found" };
    });
    const other = await createMockHttpServer((req) => {
      seen.push({ host: "other", url: req.pathname, auth: req.headers.authorization });
      return { status: 401, body: { error: { message: "Unauthorized" } } };
    });
    const fx = await createHubFixture({
      http: true,
      config: { model: { baseUrl: `${gw.url}/v1`, apiKey: "sk-saved-secret", defaultModel: "gemini-4-hydrogen-xhigh" } },
    });
    const probe = (body: Record<string, unknown>) => fx.api!.post<any>("/api/model/probe", body).then((r) => r.data);
    mo(await probe({ model: "gemini-4-hydrogen-xhigh" }), {
      ok: false, title: "上游模型通道当前不可用", availableModels: ["gemini-4-hydrogen-xhigh", "gpt-6-astra"],
    });
    mo(await probe({ model: "gpt-6-astra" }), { ok: true, model: "gpt-6-astra" });
    eq(seen.some((r) => r.url === "/v1/chat/completions" && r.auth === "Bearer sk-saved-secret"), true);
    mo(await probe({ baseUrl: `${other.url}/v1`, model: "gpt-6-astra" }), { ok: false, title: "需要重新输入接口密钥" });
    eq(seen.filter((r) => r.host === "other" && r.auth !== undefined), []);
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
    registerCleanup(() => srv.close().finally(() => hub.close()));
    const api = createHubApiClient(srv.url);
    const getP = () => api.get<any>("/api/providers").then((r) => r.data.providers as any[]);
    const getB = () => api.get<any>("/api/settings").then((r) => r.data.blocks);
    const byId = (list: any[], id: string) => list.find((p) => p.id === id);

    const initP = await getP();
    for (const id of ["openai-codex", "openai", "anthropic", "openrouter", "github-copilot", "kimi-coding", "xai", "meta", "radius"]) {
      mo(byId(initP, id), { builtin: true, supportsOAuth: true, authenticated: false });
    }
    eq(byId(initP, "kulo-gateway")?.models.map((m: any) => m.id), ["fixture-gateway-model"]);

    const keyRes = await api.post<any>("/api/providers/anthropic/api-key", { apiKey: "sk-ant-secret-999" });
    mo(keyRes.data.provider, { authenticated: true, authType: "api_key" });
    const vaultPath = j(stateDir, "connection-vault.json");
    eq([fs.existsSync(j(stateDir, "credentials.json")), fs.statSync(vaultPath).mode & 0o777], [false, 0o600]);
    for (const txt of [fs.readFileSync(vaultPath, "utf8"), (await api.get("/api/providers")).text, (await api.get("/api/settings")).text]) {
      expect(txt).not.toContain("sk-ant-secret-999");
    }
    eq([(await api.del("/api/providers/anthropic/auth")).status, byId(await getP(), "anthropic")?.authenticated], [200, false]);

    const startOa = async (id: string) => {
      const s = (await api.post<any>(`/api/providers/${id}/oauth/start`)).data.session;
      return { s, u: `/api/providers/oauth/${encodeURIComponent(s.sessionId)}` };
    };
    const oa = await startOa("openai");
    eq([oa.s.instructions, (await api.get(oa.u)).status], [undefined, 200]);
    if (oa.s.prompt) eq(oa.s.prompt.message, "回调链接");
    expect(["cancelled", "failed"]).toContain((await api.post<any>(`${oa.u}/cancel`)).data.session.status);

    const cx = await startOa("openai-codex");
    eq([cx.s.prompt?.message, cx.s.prompt?.options?.map((o: any) => o.label)], ["授权方式", ["浏览器授权", "设备码授权"]]);
    const cxR = (await api.post<any>(`${cx.u}/respond`, { promptId: cx.s.prompt?.id, value: "browser" })).data.session;
    expect(cxR.authUrl).toMatch(/^https:\/\/auth\.openai\.com\//);
    eq([cxR.prompt?.type, (await api.post<any>(`${cx.u}/cancel`)).data.session.status], ["manual_code", "cancelled"]);

    const blocks = await getB();
    const U = "https://e.test/v1";
    const tMap = { xhigh: "xhigh", max: "max" };
    const mkP = (id: string, apiType: string, models: any[], baseUrl = U, preset?: string) => ({
      id, name: id, api: apiType, baseUrl, models, ...(preset ? { preset } : {}),
    });
    const customProviders = [
      mkP("api-deepseek", "openai-completions", [{
        id: "deepseek-reasoner", modalities: ["text", "image", "video"], contextWindow: 256_000, maxTokens: 64_000, reasoning: true,
        thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: "high", max: null },
      }], U, "deepseek"),
      mkP("api-gemini", "google-generative-ai", [{ id: "gemini-custom", reasoning: true, thinkingLevelMap: tMap }]),
      mkP("vertex-custom", "google-vertex", [{ id: "gemini-2.5-pro", reasoning: true, thinkingLevelMap: tMap }]),
      mkP("api-mistral", "mistral-conversations", [{ id: "mistral-large-latest" }], U, "mistral"),
      mkP("pi-custom", "pi-messages", [{ id: "pi-default" }]),
      mkP("bedrock-custom", "bedrock-converse-stream", [{ id: "us.anthropic.claude-sonnet-4-5-v1:0" }]),
      mkP("mock-compat", "openai-completions", [{ id: "my-custom-256k" }], `${mockUp.url}/v1`),
      mkP("openai", "openai-completions", []),
    ];
    const saveB = (k: string, expectedRevision: number, value: unknown) =>
      api.post<any>(`/api/settings/${k}`, { expectedRevision, value });
    eq((await saveB("model", blocks.model.revision, {
      ...blocks.model.value, apiMode: "anthropic-messages", baseUrl: `${mockUp.url}/v1`, apiKey: "sk-gw-live",
      contextWindow: 160_000,
      compaction: { enabled: true, reserveTokens: 12_000, keepRecentTokens: 20_000, backgroundTokens: 40_000 },
      customProviders,
    })).status, 200);

    const cat = await getP();
    mo(byId(cat, "openai"), { builtin: true, supportsOAuth: true });
    mo(byId(cat, "kulo-gateway"), { isGateway: true, api: "anthropic-messages" });
    for (const [id, want] of [
      ["api-mistral", "mistral-conversations"], ["pi-custom", "pi-messages"], ["bedrock-custom", "bedrock-converse-stream"],
    ] as const) eq(byId(cat, id)?.api, want);
    const ds = byId(cat, "api-deepseek")?.models[0];
    mo(ds, { modalities: ["text", "image", "video"], contextWindow: 256_000, maxTokens: 64_000 });
    expect(ds?.supportedThinkingLevels).toEqual(expect.arrayContaining(["low", "high", "xhigh"]));
    eq([ds?.supportedThinkingLevels.includes("medium"), ds?.supportedThinkingLevels.includes("max")], [false, false]);
    eq([byId(cat, "api-gemini")?.models[0]?.thinkingLevelMap?.max, byId(cat, "vertex-custom")?.models[0]?.thinkingLevelMap?.max], ["high", "high"]);

    const disc = (b: Record<string, unknown>) => api.post<any>("/api/providers/discover-models", b).then((r) => r.data);
    await api.post("/api/providers/mock-compat/api-key", { apiKey: "sk-mock-secret" });
    await disc({ providerId: "mock-compat", api: "openai-completions", baseUrl: `${evilUp.url}/v1` });
    eq(evilAuth.some((h) => h?.includes("sk-mock-secret")), false);
    const same = await disc({ providerId: "mock-compat", api: "openai-completions" });
    eq([same.ok, mockAuth.includes("Bearer sk-mock-secret")], [true, true]);
    mo(same.models.find((m: any) => m.id === "my-custom-256k"), { contextWindow: 256_000, maxTokens: 64_000, modalities: ["text"] });
    eq([(await disc({ providerId: "kulo-gateway", api: "openai-completions", baseUrl: `${mockUp.url}/v1` })).ok, mockAuth.includes("Bearer sk-gw-live")], [true, true]);
    eq([(await disc({ api: "mistral-conversations", baseUrl: mockUp.url, apiKey: "sk-mistral" })).ok, mockUrls.includes("/v1/models")], [true, true]);

    const curM = (await getB()).model;
    eq((await saveB("model", curM.revision, { ...curM.value, apiMode: "responses" })).data.settings.blocks.model.value.apiMode, "openai-responses");
    const rVal = { ...blocks.roles.value, reviewer: makeRolePreset({ id: "reviewer", label: "R", readOnly: true, thinkingLevel: "auto" }) };
    mo((await saveB("roles", blocks.roles.revision, rVal)).data.settings.blocks.roles.value.reviewer, { thinkingLevel: "auto", readOnly: true });
    eq((await saveB("executor", blocks.executor.revision, { maxConcurrentWorkers: 6, paused: false, watchdogMinutes: 10 })).data.settings.blocks.executor.value, {
      maxConcurrentWorkers: 6, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 10,
      completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7, executionTrustMode: "trusted",
    });
  });
});

describe("Subagent Collaboration, Orchestrator Sandbox & Speed Optimizations", () => {
  it("enforces 6 presets, subagent cap, checker readOnly scratch, cascade stop, role deletion", async () => {
    const repoDir = useTempDir("kulo-repo-");
    writeFile(j(repoDir, "src/auth.ts"), "export const verify = (t: string) => t.length > 0;\n");
    const subTools: string[][] = [];
    const st = { a: 0, c: 0, k: 0, wBlk: false, sBlk: false, ab: false };
    const longStart = createGate();
    const sub = (tasks: unknown[]) => toolTurn("kulo_subagent", { tasks });

    const fx = await mkHub({
      config: { localEnvRoot: repoDir, maxSubagentsPerTicket: 2 },
      orchestrator: "ok",
      worker: async (c, call) => {
        const sys = extractSystemText(c);
        const prev = allToolResultsText(c);
        if (sys.includes("# Subagent Mandate —")) {
          const offered = (c.tools ?? []).map((t) => t.name);
          if (offered.length) subTools.push(offered);
          if (sys.includes("long-scout")) {
            longStart.resolve();
            await new Promise<void>((res) => {
              const onAb = () => {
                st.ab = true;
                res();
              };
              if (call.options?.signal?.aborted) return onAb();
              call.options?.signal?.addEventListener("abort", onAb, { once: true });
              setTimeout(res, 4_000);
            });
            return "done";
          }
          if (sys.includes("escalate-coder")) {
            if (!prev) return toolTurn("write", { path: "src/auth.ts", content: "// hacked\n" });
            if (prev.includes("is read-only for project workspace")) st.sBlk = true;
            return "ro";
          }
          return sys.includes("api-coder") ? (++st.c === 1 ? "draft" : "null-checked") : "scouted";
        }
        if (sys.includes("cascade-stop")) return sub([{ name: "long-scout", role: "scout", goal: "s" }]);
        if (sys.includes("(`Architect`, `architect`)")) {
          if (++st.a === 1) return sub([1, 2, 3].map((n) => ({ name: `s${n}`, role: "scout", goal: String(n) })));
          if (st.a === 2) {
            has(prev, "exceeds maxSubagentsPerTicket (2)");
            return sub([{ name: "auth-scout", role: "scout", goal: "a" }, { name: "api-coder", role: "coder", goal: "b" }]);
          }
          if (st.a === 3) return sub([{ name: "api-coder", goal: "null" }]);
          has(prev, "reused");
          has(prev, "null-checked");
          return reportTurn("ok");
        }
        const scratch = /Scratch Directory: `([^`]+)`/.exec(sys)?.[1]?.trim() ?? "";
        if (++st.k === 1) return toolTurn("write", { path: "src/auth.ts", content: "// unauth\n" });
        if (st.k === 2) {
          if (prev.includes("is read-only for project workspace")) st.wBlk = true;
          return toolTurn("write", { path: j(scratch, "checklist.md"), content: "- [x] src/auth.ts checked\n" });
        }
        if (st.k === 3) return sub([{ name: "escalate-coder", role: "coder", goal: "w" }]);
        return reportTurn("ok", { deliverable: j(scratch, "checklist.md") });
      },
    });
    const h = fx.hub;
    const roles = h.getSettingsView().blocks.roles.value;
    eq(Object.keys(roles), ["scout", "architect", "coder", "checker", "designer", "writer"]);
    mo(roles.scout, { label: "Scout", readOnly: true, allowSubagents: false });
    mo(roles.checker, { label: "Checker", readOnly: true, allowSubagents: true });

    const arch = await disp(h, "cmd-arch", { role: "architect", workspaceDir: repoDir });
    await waitForTicketStatus(h, arch.id);
    for (const ns of subTools) eq([ns.includes("kulo_subagent"), ns.includes("kulo_report")], [false, false]);

    const chk = await disp(h, "cmd-chk", { role: "checker", workspaceDir: repoDir });
    await waitForTicketStatus(h, chk.id);
    const scratchDir = (await h.inspectTicketDetail(chk.id)).ticket.scratchDir!;
    eq([st.wBlk, st.sBlk, fs.existsSync(j(repoDir, "checklist.md"))], [true, true, false]);
    eq(rd(repoDir, "src/auth.ts"), "export const verify = (t: string) => t.length > 0;\n");
    has(rd(scratchDir, "checklist.md"), "src/auth.ts checked");

    const stopCard = await disp(h, "cascade-stop", { role: "architect" });
    await longStart.promise;
    eq((await h.stopTicket(stopCard.id, "stop")).status, "stopped");
    await waitFor(() => st.ab, 3_000);

    const view = h.getSettingsView();
    const { writer: _rm, ...five } = view.blocks.roles.value;
    await h.updateSettingsBlock("roles", view.blocks.roles.revision, five);
    await fx.close();
    eq(Object.keys((await reopenHub(fx.stateDir)).hub.getSettingsView().blocks.roles.value), ["scout", "architect", "coder", "checker", "designer"]);
  });

  it("enforces Main Agent sandbox, write-lock guard, and A2-lite fast/slow/blocked dispatch", async () => {
    let mode: "atomic" | "guards" | "lock" = "atomic";
    const [holdDone, holdStart] = [createGate(), createGate()];
    const fx = await mkHub({
      orchestrator: (c) => {
        const res = toolResults(c);
        if (mode === "atomic") {
          return [
            toolTurn("write", { path: "draft.txt", content: "hello world\n" }),
            toolTurn("edit", { path: "draft.txt", oldText: "world", newText: "kulo" }),
            toolTurn("bash", { command: "mv draft.txt renamed.txt && ls -1", timeout: 120 }),
          ][res.length] ?? "renamed";
        }
        if (res.length) return mode === "guards" ? "checked" : "locked";
        const calls = mode === "guards"
          ? [
              fauxToolCall("read", { path: j(fx.identityDir, "identity-agreement.md") }),
              fauxToolCall("read", { path: j(fx.stateDir, "kulo.sqlite") }),
              fauxToolCall("bash", { command: "echo curl-not-blocked && true" }),
              fauxToolCall("bash", { command: "rm -rf /" }),
            ]
          : [fauxToolCall("write", { path: "conflict.txt", content: "race" }), fauxToolCall("bash", { command: "echo race" })];
        return fauxAssistantMessage(calls, { stopReason: "toolUse" });
      },
      worker: async (c) => {
        holdStart.resolve();
        await holdDone.promise;
        return allToolResults(c, "kulo_report").length ? "done" : reportTurn("Lock done");
      },
    });
    writeFile(j(fx.identityDir, "identity-agreement.md"), "# Private\n");
    const lastRes = async (n: number) =>
      (await items(fx.hub, 120)).flatMap((e) => e.model ?? []).filter((m) => m.role === "toolResult").slice(-n);

    eq([(await sendAndWait(fx.hub, "ren")).status, rd(fx.localEnvRoot, "renamed.txt"), (await brd(fx.hub)).tickets], ["done", "hello kulo\n", []]);

    mode = "guards";
    eq((await sendAndWait(fx.hub, "g")).status, "done");
    const gRes = await lastRes(4);
    for (const [needle, isErr] of [
      ["私有身份目录", true], ["状态库或凭据目录", true], ["curl-not-blocked", false], ["毁灭性 Shell 命令", true],
    ] as const) eq(gRes.find((m) => JSON.stringify(m.content).includes(needle))?.isError, isErr);

    const lockT = await disp(fx.hub, "lock-1", { scope: fx.localEnvRoot, workspaceDir: fx.localEnvRoot });
    await holdStart.promise;
    mode = "lock";
    eq([(await sendAndWait(fx.hub, "w")).status, fs.existsSync(j(fx.localEnvRoot, "conflict.txt"))], ["done", false]);
    for (const r of await lastRes(2)) eq([r.isError, JSON.stringify(r.content).includes(lockT.id)], [true, true]);
    holdDone.resolve();
    await waitForTicketStatus(fx.hub, lockT.id);

    let scen: "fast" | "slow" | "blocked" = "fast";
    let runs = 0;
    const payloads: Array<Record<string, unknown>> = [];
    const fh = (await mkHub({
      config: { inlineDispatchWaitMs: 3_000 },
      orchestrator: (c) => {
        if (lastUserText(c).includes("[KULO_WORKER_RELAY]")) return `rel:${scen}`;
        const d = toolResults(c, "kulo_dispatch");
        if (d.length) {
          const p = JSON.parse(toolResultText(d[0]) || "{}") as Record<string, unknown>;
          payloads.push(p);
          return "inline_delivery" in p ? `inline:${(p.inline_delivery as { summary: string }).summary}` : "bg";
        }
        return dispTool(`cmd-${scen}`, { scope: "ws", inline_wait_ms: scen === "slow" ? 120 : 3_000 });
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
    })).hub;
    const waitRelay = (id: string) =>
      waitFor(async () => (await items(fh, 250)).filter((x) => WorkerRelayEntry.is(x) && x.data.ticketId === id).length === 1);
    const runScen = async (next: typeof scen, msg: string) => {
      scen = next;
      payloads.length = 0;
      runs = 0;
      const t0 = Date.now();
      await sendAndWait(fh, msg);
      return { payload: payloads[0]!, id: (payloads[0]!.ticket as { id: string }).id, elapsed: Date.now() - t0 };
    };

    const fast = await runScen("fast", "fast");
    eq([runs, (await brd(fh)).tickets.length, (await items(fh, 100)).filter(WorkerRelayEntry.is).length, (await tv(fh)).messages.filter((m) => m.role === "dispatch").length], [1, 0, 0, 0]);
    mo(fast.payload, { inline_delivery: { state: "ready", summary: "3 matches" } });
    const rep = await fh.dispatchTicketForModel({
      commandId: "cmd-fast", title: "t-fast", goal: "fast", scope: "ws", originConversationId: Number(fh.rootConversation.id),
    });
    eq([rep.ticket.id, rep.inlineDelivery?.summary, runs], [fast.id, "3 matches", 1]);

    const slow = await runScen("slow", "slow");
    eq(["inline_delivery" in slow.payload, (await brd(fh)).tickets.some((t) => t.id === slow.id)], [false, true]);
    await waitRelay(slow.id);
    await waitFor(async () => !(await tv(fh)).live.busy);
    eq(runs, 1);

    const blk = await runScen("blocked", "blk");
    eq([blk.elapsed < 2_200, "inline_delivery" in blk.payload], [true, false]);
    await waitRelay(blk.id);
    eq(runs, 1);
  });

  it("enforces compact kulo_status, external 0ms escalation, MemoryLlmBridge reasoning clamp", async () => {
    const rep = {
      state: "ready" as const, summary: "摘要".repeat(200), deliverable: "x".repeat(5000), at: 1000,
      overflowAsset: { id: "asset_1", name: "r.md", totalChars: 5000 },
    };
    const tickets = ([
      ["T-0001", "closed", { updatedAt: 9000 }],
      ["T-0002", "ready", { updatedAt: 8000 }],
      ["T-0003", "ready", { pendingWorkspaceApply: true, boardId: "B-1", reviewTicketId: "T-0002", updatedAt: 2000 }],
      ["T-0004", "running", { updatedAt: 1500 }],
      ["T-0005", "waiting", { updatedAt: 1200 }],
    ] as Array<[string, TicketCardView["status"], Partial<TicketCardView>]>).map(([id, st, o]) =>
      makeTicketCard(id, st, { role: "coder", roleLabel: "C", workspaceDir: "/tmp/ws", createdAt: 1000, latestReport: rep, ...o }),
    );
    const unused = async (): Promise<never> => {
      throw new Error("unused");
    };
    const deps = new Proxy(
      {
        getBoardSnapshot: async () => ({
          tickets,
          slots: { maxConcurrentWorkers: 4, used: 1, holders: ["T-0004"], writeHolders: ["T-0003"] },
          envs: [{ ...makeEnvDescriptor({ name: "Mac", rootDir: "/ws" }), standbyPublicKey: "s1", identityPublicKey: "s2", info: { hostname: "m" } as never }],
        }),
        setAgentExpression: async () => null,
      },
      { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : unused) },
    );
    const statusTool = createOrchestratorToolsExtension(
      deps as never, [], () => makeHindsightConfig("", { enabled: false, routerApiKey: "", workerApiKey: "" }),
    ).tools!.find((t) => t.name === "kulo_status")!;
    const runSt = async (args: Record<string, unknown>) =>
      ((await statusTool.execute(args, { now: () => 1_795_334_700_000 } as unknown as ToolExecutionApi, ctx)).output![0] as { text: string }).text;

    const raw = await runSt({ limit: 3 });
    const parsed = JSON.parse(raw) as any;
    eq([raw.includes("\n  "), parsed.total_tickets, parsed.truncated, Date.parse(parsed.current_time)], [false, 4, true, 1_795_334_700_000]);
    eq(parsed.tickets.map((t: any) => t.id), ["T-0005", "T-0004", "T-0003"]);
    mo(parsed.tickets[2], {
      pendingWorkspaceApply: true, boardId: "B-1", reviewTicketId: "T-0002",
      latestReport: { hasDeliverable: true, overflowAsset: { id: "asset_1" } },
    });
    eq([parsed.tickets[2].latestReport.summary.length <= 200, parsed.tickets[2].latestReport.deliverable], [true, undefined]);
    expect(parsed.envs[0]).not.toHaveProperty("standbyPublicKey");
    expect(parsed.envs[0]).not.toHaveProperty("info");
    const withClosed = JSON.parse(await runSt({ include_closed: true, limit: 10 }));
    eq([withClosed.total_tickets, withClosed.truncated, withClosed.tickets.at(-1)?.id], [5, false, "T-0001"]);

    const extH = (await mkHub({
      config: {
        inlineDispatchWaitMs: 10_000,
        roles: { codex_ext: makeRolePreset({ id: "codex_ext", label: "Codex", external: { kind: "codex", envId: "local", verifiedAt: 1 } }) },
      },
      orchestrator: [dispTool("ext-0", { scope: "ro", role: "codex_ext", env_id: "local", inline_wait_ms: 15_000 }), "ok"],
    })).hub;
    vi.spyOn(extH.envManager, "requestExternalAgent").mockImplementation(async (_e, req) => ({
      type: "run",
      run: {
        id: "requestId" in req ? req.requestId : "runId" in req ? req.runId : "m", taskId: "T-0001", runEpoch: 1,
        kind: "codex", state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
      },
    }));
    const tStart = Date.now();
    await sendAndWait(extH, "use codex");
    const storedExt = Object.values((await extH.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {})[0]!;
    eq([Date.now() - tStart < 3_000, storedExt.deliveryClaim, (await brd(extH)).tickets.some((t) => t.id === storedExt.id)], [true, "escalated", true]);

    const cap: Array<{ options: SimpleStreamOptions | undefined; payload: any }> = [];
    const models = Object.fromEntries(([
      ["api-vertex", "gemini-3.8-flash", "google-vertex", "https://aiplatform.googleapis.com/v1", 1_000_000, 65_536],
      ["api-anthropic", "claude-sonnet-4-5", "anthropic-messages", "https://api.anthropic.com", 200_000, 16_384],
    ] as Array<[string, string, Api, string, number, number]>).map(([provider, id, api, baseUrl, contextWindow, maxTokens]) => [
      `${provider}:${id}`,
      { id, name: id, api, provider, baseUrl, contextWindow, maxTokens, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ])) as Record<string, Model<Api>>;
    const bridge = new MemoryLlmBridge({
      stateDir: useTempDir("kulo-br-"),
      models: {
        getModel: (p: string, id: string) => models[`${p}:${id}`],
        completeSimple: async (model: Model<Api>, _c: unknown, opts?: SimpleStreamOptions) => {
          const sample = model.api === "google-vertex"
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
    eq([vRes.usage.thoughtsTokens, cap[0]!.payload.config.thinkingConfig.includeThoughts], [42, false]);
    mo(cap[0]!.options, { reasoning: "low", maxTokens: 16 + 2048 });
    await bridge.handleCall({
      providerId: "api-anthropic", modelId: "claude-sonnet-4-5", messages: [{ role: "user", content: "e" }], maxCompletionTokens: 512,
    });
    eq([cap[1]!.options?.reasoning, cap[1]!.options?.maxTokens], [undefined, 512]);
  }, 20_000);
});

const OAI = "openai-completions" as const;
const RESP = "openai-responses" as const;
const ANT = "anthropic-messages" as const;
const GEM = "google-generative-ai" as const;
const VTX = "google-vertex" as const;
const M = "native-m";
const P = "native-p";
const K = "syn-ant-key";
const SRC = "https://ex.test/p";
const SSE_HDR = { "Content-Type": "text/event-stream" };
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LV3 = ["low", "medium", "high"];
type RawBlock = Record<string, unknown>;
type MsgRow = { role: string, content: unknown };
const js = JSON.stringify;
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const noStr = (v: unknown, s: string) => expect(js(v)).not.toContain(s);
const LVL = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
const txt = (text: string, ex: RawBlock = {}): RawBlock => ({ type: "text", text, ...ex });
const fnT = (name: string) => ({ type: "function", name });
const uMsg = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const enc0 = (blocks: RawBlock[]) => (blocks[1]!.content as RawBlock[])[0]!;
const sseText = (ev: Array<{ type: string }>, tail = "") =>
  ev.map((e) => `event: ${e.type}\ndata: ${js(e)}\n\n`).join("") + tail;

const mkModel = (api: Api = RESP, over: Partial<Model<Api>> = {}): Model<Api> => ({
  id: M, name: "N", api, provider: P, baseUrl: "https://m.test/v1", reasoning: false,
  input: ["text"], contextWindow: 32_000, maxTokens: 4096, cost: ZERO, ...over,
});
const mkAns = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", api: RESP, provider: P, model: M, content: [txt("Facts.") as never],
  stopReason: "stop", timestamp: Date.now(),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...ZERO, total: 0 } },
  ...over,
});
const okStopErr = (r: NativeSearchMessage, sub?: string, reason: "error" | "aborted" = "error") =>
  expect(r.stopReason === reason && (!sub || Boolean(r.errorMessage?.includes(sub))) && !r.kuloSearchSources).toBe(true);

function blockEvents(blocks: RawBlock[], startIdx = 0) {
  const ev: Array<{ type: string, [k: string]: unknown }> = [];
  blocks.forEach((b, off) => {
    const index = startIdx + off;
    const init = { ...b };
    const deltas: unknown[] = [];
    if (b.type === "text") {
      init.text = "";
      delete init.citations;
      deltas.push({ type: "text_delta", text: b.text });
      for (const c of (b.citations ?? []) as unknown[]) deltas.push({ type: "citations_delta", citation: c });
    } else if (b.type === "thinking") {
      init.thinking = "";
      init.signature = "";
      const sig = String(b.signature);
      deltas.push(
        { type: "thinking_delta", thinking: b.thinking },
        { type: "signature_delta", signature: sig.slice(0, 3) },
        { type: "signature_delta", signature: sig.slice(3) },
      );
    } else if (b.type === "tool_use" || b.type === "server_tool_use") {
      init.input = {};
      deltas.push({ type: "input_json_delta", partial_json: js(b.input ?? {}) });
    }
    ev.push({ type: "content_block_start", index, content_block: init });
    for (const delta of deltas) ev.push({ type: "content_block_delta", index, delta });
    ev.push({ type: "content_block_stop", index });
  });
  return ev;
}

const claudeSse = (blocks: RawBlock[], id: string, stop = "end_turn") => new Response(sseText([
  { type: "message_start", message: { id, type: "message", role: "assistant", model: M, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } },
  ...blockEvents(blocks),
  { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } },
  { type: "message_stop" },
]), { headers: SSE_HDR });

function responsesSse(text: string, opts: { annotations?: unknown[], citations?: string[], id?: string } = {}) {
  const id = opts.id ?? "r1";
  const part = { type: "output_text", text, ...(opts.annotations ? { annotations: opts.annotations } : {}) };
  const msg = { type: "message", id: `m-${id}`, role: "assistant", content: [part] };
  const completed = {
    id, status: "completed", output: [msg], ...(opts.citations ? { citations: opts.citations } : {}),
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  };
  return new Response(sseText([
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: msg },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: msg },
    { type: "response.completed", response: completed },
  ], "data: [DONE]\n\n"), { headers: SSE_HDR });
}

const searchedBlocks = (sfx: string, url = SRC): RawBlock[] => [
  { type: "server_tool_use", id: `s-${sfx}`, name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: `s-${sfx}`, content: [{ type: "web_search_result", url, title: "P", encrypted_content: `op-src-${sfx}` }] },
  txt("Same.", { citations: [{ type: "web_search_result_location", url, title: "P", cited_text: "F", encrypted_index: `op-idx-${sfx}` }] }),
];

function mkApiEnv(api: typeof ANT | typeof RESP, respond: (req: Record<string, unknown>, idx: number) => Response, over: Partial<Model<Api>> = {}) {
  const model = mkModel(api, over);
  const target = createModels();
  target.setProvider(createProvider({
    id: model.provider, baseUrl: model.baseUrl, models: [model],
    api: api === ANT ? anthropicMessagesApi() : openAIResponsesApi(),
    auth: { apiKey: { name: "K", resolve: async () => ({ auth: { apiKey: K } }) } },
  }));
  const reqs: Record<string, unknown>[] = [];
  let on = true;
  const http = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as Record<string, unknown>;
    reqs.push(req);
    if (api === ANT) noStr(req, "kulo-native");
    return respond(req, reqs.length - 1);
  });
  const models = withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: on }), fetch: http });
  const run = (messages: unknown[] = [], opts?: ModelsSimpleStreamOptions) =>
    models.completeSimple(model, { messages } as never, opts) as Promise<NativeSearchMessage>;
  return {
    model, models, reqs, http, run,
    disable: () => {
      on = false;
    },
  };
}

const claudeEnv = (
  turns: Array<RawBlock[] | [RawBlock[], string]>,
  over: Partial<Model<Api>> = {},
) => mkApiEnv(ANT, (_r, i) => {
  const t = turns[Math.min(i, turns.length - 1)]!;
  return Array.isArray(t[0]) ? claudeSse(t[0], `m${i}`, t[1] as string) : claudeSse(t as RawBlock[], `m${i}`);
}, over);

const realResp = (over: Partial<Model<Api>> = {}, resFn?: () => Response) =>
  mkApiEnv(RESP, () => (resFn ? resFn() : responsesSse("Facts.", { annotations: [{ type: "url_citation", url: SRC, title: "P" }] })), over);

function stubStream(events: unknown[], result = mkAns(), api: Api = RESP) {
  const model = mkModel(api);
  const payloads: unknown[] = [];
  const streamSimple = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
    const s = new AssistantMessageEventStream();
    void (async () => {
      payloads.push(await opts?.onPayload?.({ tools: [fnT("web_search"), fnT("kulo_dispatch")] }, model));
      for (const e of events) await opts?.onProviderStreamEvent?.(e, model);
      const err = result.stopReason === "error" || result.stopReason === "aborted";
      s.push(err ? { type: "error", reason: result.stopReason as "error", error: result } : { type: "done", reason: result.stopReason as "stop", message: result });
      s.end(result);
    })();
    return s;
  });
  const target = {
    streamSimple, stream: streamSimple,
    completeSimple: vi.fn(async () => result), complete: vi.fn(async () => result),
  } as unknown as Models;
  const models = withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: true }) });
  const run = (opts?: ModelsSimpleStreamOptions) =>
    models.completeSimple(model, { messages: [] }, opts) as Promise<NativeSearchMessage>;
  return { model, payloads, target, models, run };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Claude native content replay & redaction safety", () => {
  it("preserves opaque blocks across redaction, scrubbing, SQLite restart, and tool rounds", async () => {
    const dir = useTempDir("kulo-nr-");
    const redact = (v: string) => redactSensitiveText(v, [K]);
    const rOpts = { isKnownSecret: (v: string) => v.includes(K) };
    const b0 = searchedBlocks("0");
    enc0(b0).encrypted_content = "sk-opaque_cipher_0123456789";
    ((b0[2]!.citations as RawBlock[])[0]!).encrypted_index = "Bearer opaque_idx_0123456789";
    b0.unshift(
      { type: "thinking", thinking: "Plan", signature: "Bearer opaque_sig_0123456789" },
      { type: "redacted_thinking", data: "sk-opaque_red_0123456789" },
    );
    expect(redact("sk-opaque_cipher_0123456789")).not.toBe("sk-opaque_cipher_0123456789");
    const b1 = searchedBlocks("1");
    const f = claudeEnv([b0, b1, [[{ type: "tool_use", id: "read-1", name: "web_fetch", input: { url: SRC } }], "tool_use"], [txt("Done.")]]);
    const redExt = createCredentialRedactionExtension(redact, rOpts);
    const toolExt = defineExtension({
      name: "nr-tool",
      tools: [defineTool({
        name: "web_fetch", description: "R", replay: "safe", parameters: obj({ url: str() }),
        execute: async () => ({ output: [{ type: "text", text: "Body." }] }),
      })],
    });
    const reg = createRegistry();
    reg.install(redExt);
    reg.install(toolExt);
    const db = path.join(dir, "kulo.sqlite");
    const openH = async () => Harness.open(
      wrapRedactedStorage(await openNodeSqliteStorage(db), redact, rOpts), { models: f.models, registry: reg }, ctx,
    );

    let h = await openH();
    registerCleanup(() => h.close(ctx));
    const root = await h.root(ctx, { agent: { model: { provider: P, modelId: M }, extensions: [redExt, toolExt] } });
    const sendIn = (conv: typeof root, content: string) =>
      conv.submit({ type: "input", content }, ctx).then((t) => t.wait(ctx));

    const first = await sendIn(root, `Hide ${K}`);
    if (first.status !== "done" || first.type !== "input") throw new Error("not settled");
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, first.answer), ctx);
    eq((entry?.model?.[0] as NativeSearchMessage).kuloNativeContent?.blocks, b0);
    eq((await sendIn(root, "Again")).status, "done");
    await h.close(ctx);
    expect(fs.readFileSync(db).includes(Buffer.from(K))).toBe(false);
    await scrubStoredConversationSecrets(dir, redact, rOpts);

    h = await openH();
    eq((await sendIn(await h.root(ctx), "Read")).status, "done");
    expect(f.reqs).toHaveLength(4);
    for (const i of [2, 3]) {
      const assts = (f.reqs[i]!.messages as MsgRow[]).filter((m) => m.role === "assistant");
      eq([assts[0]?.content, assts[1]?.content], [b0, b1]);
      noStr(f.reqs[i], K);
    }
    expect(js(f.reqs[3])).toContain("read-1");
    expect(js(f.reqs[3])).toContain("tool_result");

    const one = (sfx: string) => claudeEnv([searchedBlocks(sfx)]).run();
    const forged = structuredClone(await one("f"));
    enc0(forged.kuloNativeContent!.blocks).encrypted_content = K;
    const uRec = { kind: "pi.user", model: [{ role: "user", content: "u" }], data: { kind: "pi.assistant", model: [forged], signature: K } };
    noStr(redactCredentialData(uRec, redact, { ...rOpts, nativeContent: "records" }), K);
    const hooks = redExt.hooks![1]!.handlers as { afterTool: (c: unknown, r: unknown) => unknown };
    noStr(hooks.afterTool({}, { details: { kind: "pi.assistant", model: [forged] }, output: [txt(K)] }), K);
    expect(() => redactCredentialData([forged], redact, { ...rOpts, nativeContent: "messages" })).toThrow("凭据不能写入普通状态");

    const plain = await one("p");
    plain.content = [txt(`P ${K}`) as never];
    plain.kuloNativeContent!.blocks[0]!.input = { query: K, signature: K };
    plain.kuloNativeContent!.blocks[2]!.text = `P ${K}`;
    plain.kuloNativeContent!.contentHash = nativeContentHash(plain.content);
    noStr(redactCredentialData([plain], redact, { ...rOpts, nativeContent: "messages" }), K);
  });

  it("handles toggle-off, provider/model binding, tamper rejection, and large/overflow limits", async () => {
    const fOff = claudeEnv([searchedBlocks("off"), [txt("Ok.")]]);
    const mOff = await fOff.run();
    fOff.disable();
    await fOff.run([mOff, uMsg("Next")]);
    expect((fOff.reqs[1]!.tools as unknown[] | undefined) ?? []).not.toContainEqual(oc({ name: "web_search" }));
    eq((fOff.reqs[1]!.messages as MsgRow[]).find((m) => m.role === "assistant")?.content, searchedBlocks("off"));

    const other = claudeEnv([[txt("O.")]], { id: "m2", provider: "p2" });
    await other.run([mOff, uMsg("Go")]);
    expect(js(other.reqs[0])).not.toMatch(/op-(src|idx)-off/);

    const fT = claudeEnv([searchedBlocks("t")]);
    const mT = await fT.run();
    okStopErr(await fT.run([{ ...mT, content: [txt("Edited.") as never] }]), "无法完整重放");
    okStopErr(await fT.run([mT], {
      onPayload: (v) => {
        for (const m of (v as { messages: Array<{ content: Array<{ text?: string }> }> }).messages) {
          for (const blk of m.content) if (blk.text === "Same.") blk.text = "Hooked.";
        }
        return v;
      },
    }), "无法完整重放");
    expect(fT.reqs).toHaveLength(1);

    const bigB = searchedBlocks("big");
    const bigV = `opaque-${"x".repeat(70_000)}`;
    enc0(bigB).encrypted_content = bigV;
    const fBig = claudeEnv([bigB]);
    eq(enc0((await fBig.run()).kuloNativeContent!.blocks).encrypted_content, bigV);
    enc0(bigB).encrypted_content = "x".repeat(MAX_NATIVE_CONTENT_BYTES + 1);
    okStopErr(await fBig.run(), "超过保存上限");
  });
});

describe("Model-native search tools & real Pi runtime", () => {
  it("transforms payloads, strips tracking params, handles errors/aborts, and continues pause_turn", async () => {
    const p = {
      tools: [fnT("web_search"), fnT("kulo_dispatch"), fnT("web_fetch")],
      include: ["reasoning.encrypted_content"], tool_choice: "auto",
    };
    const next = addNativeWebSearch(p, mkModel()) as typeof p;
    eq(next.tools, [fnT("kulo_dispatch"), fnT("web_fetch"), { type: "web_search" }]);
    eq(next.include, ["reasoning.encrypted_content", "web_search_call.action.sources"]);
    eq([p.tools[0]!.name, addNativeWebSearch(next, mkModel())], ["web_search", next]);
    mo(toProviderModelItem(mkModel(), { id: M, nativeTools: { webSearch: true } }), { nativeTools: { webSearch: true } });
    expect(toProviderModelItem(mkModel())).not.toHaveProperty("nativeTools");
    expect(supportsNativeWebSearch(OAI)).toBe(false);
    expect(() => addNativeWebSearch({}, mkModel(OAI))).toThrow("当前模型接口");
    mo(addNativeWebSearch({}, mkModel(RESP, { baseUrl: "https://openrouter.ai/api/v1" })), { tools: [{ type: "openrouter:web_search" }] });

    const gCfg = (names: string[]) => ({
      config: { tools: [{ functionDeclarations: names.map((name) => ({ name })) }], toolConfig: { functionCallingConfig: { mode: "ANY" } } },
    });
    for (const api of [GEM, VTX] as const) {
      expect(() => addNativeWebSearch(gCfg(["web_search", "kulo_dispatch"]), mkModel(api))).toThrow("不支持将联网搜索与智能体函数工具同时使用");
      const g = addNativeWebSearch(gCfg(["web_search"]), mkModel(api));
      eq([g, addNativeWebSearch(g, mkModel(api))], [{ config: { tools: [{ googleSearch: {} }] } }, g]);
    }

    const trk = `${SRC}?utm_source=openai&msockid=track123`;
    const compEv = {
      type: "response.completed",
      response: {
        output: [
          { type: "web_search_call", action: { sources: [{ url: trk, title: "F" }, { url: "https://ex.test/u", title: "U" }] } },
          { type: "message", content: [{ type: "output_text", annotations: [{ type: "url_citation", url: trk, title: "P" }, { type: "url_citation", url: "http://169.254.169.254/latest", title: "No" }] }] },
        ],
      },
    };
    const f1 = stubStream([compEv], mkAns({ content: [txt(`F ([ex](${trk})) \`${trk}\`.`) as never] }));
    const onP = vi.fn((v) => ({ ...v, fromDurable: true }));
    const onE = vi.fn();
    const r1 = await f1.run({ onPayload: onP, onProviderStreamEvent: onE });
    mo(f1.payloads[0], { fromDurable: true, tools: [{ name: "kulo_dispatch" }, { type: "web_search" }] });
    eq([onP.mock.calls.length, onE.mock.calls.length], [1, 1]);
    eq([r1.content, r1.kuloSearchSources], [[txt(`F ([ex](${SRC})) \`${trk}\`.`)], [oc({ url: SRC, title: "P" })]]);

    const cTrk = searchedBlocks("trk", trk);
    cTrk[2]!.text = `S ([ex](${trk})).`;
    const cf = claudeEnv([cTrk, [txt("Ok.")]]);
    const c1 = await cf.run();
    eq(c1.content, [txt(`S ([ex](${trk})).`)]);
    mo(c1.kuloSearchSources, [{ url: SRC, title: "P" }]);
    eq((await cf.run([c1, uMsg("Next")])).stopReason, "stop");

    const fDis = stubStream([]);
    await withNativeToolsModels(fDis.target, { getNativeTools: () => ({ webSearch: false }) }).completeSimple(fDis.model, { messages: [] });
    expect(fDis.target.completeSimple).toHaveBeenCalledOnce();
    expect(fDis.target.streamSimple).not.toHaveBeenCalled();

    for (const api of [OAI, GEM, VTX] as const) {
      const fx = stubStream([], mkAns({ api }), api);
      const ctx = { messages: [], tools: [{ name: "web_search", description: "S", parameters: obj({}) }, { name: "web_fetch", description: "F", parameters: obj({}) }] };
      eq((await fx.models.completeSimple(fx.model, ctx)).stopReason, "stop");
      expect(fx.target.completeSimple).toHaveBeenCalledWith(fx.model, ctx, undefined);
      eq(ctx.tools.map((t) => t.name), ["web_search", "web_fetch"]);
    }

    const runS = (evs: unknown[], ans?: AssistantMessage, opts?: ModelsSimpleStreamOptions) => stubStream(evs, ans).run(opts);
    const cit = { type: "url_citation", url: SRC, title: "P" };
    expect((await runS([], mkAns({ content: [txt(`[L](${SRC})`) as never] }))).kuloSearchSources).toBeUndefined();
    for (const stopReason of ["length", "error", "aborted"] as const) {
      const r = await runS([cit], mkAns({ stopReason, errorMessage: "401: auth" }));
      eq([r.stopReason, r.errorMessage, r.kuloSearchSources], [stopReason, "401: auth", undefined]);
    }
    const gFx = stubStream([], mkAns({ api: GEM }), GEM);
    await withNativeToolsModels(gFx.target, { getNativeTools: () => ({ webSearch: true }), fetch: vi.fn() }).completeSimple(gFx.model, { messages: [] });
    expect(vi.mocked(gFx.target.streamSimple).mock.calls[0]?.[2]?.fetch).toBeUndefined();

    okStopErr(await runS([{ type: "web_search_result_location", url: SRC, title: "P" }, { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" }]), "max_uses_exceeded");
    okStopErr(await runS([{ type: "web_search_call", status: "failed" }, cit]), "原生搜索调用失败");
    const ac0 = new AbortController();
    okStopErr(await runS([cit], undefined, { signal: ac0.signal, onProviderStreamEvent: () => ac0.abort() }), undefined, "aborted");

    const pM = mkModel(ANT);
    const pPay: unknown[] = [];
    const pStream = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
      const s = new AssistantMessageEventStream();
      void (async () => {
        pPay.push(await opts?.onPayload?.({ messages: [{ role: "user", content: "Find" }], tools: [{ name: "kulo_dispatch" }] }, pM));
        const first = pPay.length === 1;
        const evs = first
          ? blockEvents([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ev" } }, txt("Look. ")])
          : blockEvents([txt("Facts.", { citations: [{ type: "web_search_result_location", url: SRC, title: "Ev", cited_text: "Sup", encrypted_index: "ci" }] })], 1);
        for (const e of evs) await opts?.onProviderStreamEvent?.(e, pM);
        const r = mkAns({ api: ANT, content: [txt(first ? "Look. " : "Facts.") as never], ...(first ? { rawStopReason: "pause_turn" } : {}) });
        s.push({ type: "done", reason: "stop", message: r });
        s.end(r);
      })();
      return s;
    });
    const pRes = await withNativeToolsModels({ streamSimple: pStream } as unknown as Models, { getNativeTools: () => ({ webSearch: true }) })
      .completeSimple(pM, { messages: [] }) as NativeSearchMessage;
    mo(pPay[1], {
      messages: [{ role: "user" }, { role: "assistant", content: [{ type: "server_tool_use", input: { query: "ev" } }, txt("Look. ")] }],
      tools: [{ name: "kulo_dispatch" }, { type: "web_search_20250305" }],
    });
    eq([pRes.content.length, pRes.usage.totalTokens], [2, 4]);
    mo(pRes.kuloSearchSources?.[0], { url: SRC, snippet: "Sup" });
  });

  it("runs OpenAI/xAI SDK SSE, honors disableNativeTools, persists citations, and guards origins", async () => {
    const applyNt = (nt: unknown) => {
      const d = KuloSettingsDoc.definition.initial();
      applySettingsBlockUpdate(d, "model", d.revisions.model, {
        customProviders: [{ id: "api-ns", name: "NS", api: RESP, baseUrl: "https://m.test/v1", models: [{ id: "en", nativeTools: nt }, { id: "dis", nativeTools: { webSearch: false } }] }],
      });
      return d.model.customProviders?.[0]?.models;
    };
    mo(applyNt({ webSearch: true }), [{ id: "en", nativeTools: { webSearch: true } }, { id: "dis", nativeTools: { webSearch: false } }]);
    for (const bad of [{ webSearch: "yes" }, { executeCode: true }, []]) expect(() => applyNt(bad)).toThrow("原生工具设置无效");

    const r = realResp();
    const out = await r.run([uMsg("S")]);
    eq(out.stopReason, "stop");
    mo(out.kuloSearchSources?.[0], { url: SRC, title: "P" });
    expect(r.reqs[0]?.tools).toContainEqual({ type: "web_search" });

    const rNo = realResp();
    const up = vi.fn<typeof fetch>(async () => responsesSse('{"ok":true}', { id: "p" }));
    vi.stubGlobal("fetch", up);
    const plain = await rNo.run([uMsg("C")], { disableNativeTools: true } as ModelsSimpleStreamOptions);
    const sent = JSON.parse(String(up.mock.calls[0]?.[1]?.body)) as { tools?: unknown, plugins?: unknown };
    eq([plain.stopReason, rNo.http.mock.calls.length, sent.tools ?? sent.plugins], ["stop", 0, undefined]);
    vi.unstubAllGlobals();

    const hDur = await Harness.open(new MemoryStorage(), { models: r.models, registry: createRegistry() }, ctx);
    registerCleanup(() => hDur.close(ctx));
    const root = await hDur.root(ctx, { agent: { model: { provider: P, modelId: M } } });
    const done = await (await root.submit({ type: "input", content: "S" }, ctx)).wait(ctx);
    if (done.status !== "done" || done.type !== "input") throw new Error("not settled");
    mo((await root.commit((tx) => tx.entry(AssistantEntry, done.answer), ctx))?.model?.[0], { kuloSearchSources: [{ url: SRC, title: "P" }] });

    const rErr = realResp({}, () => new Response(js({ error: { message: "bad", code: "unsupported_parameter", param: "tools" } }), { status: 400 }));
    const fail = await rErr.run([], { maxRetries: 0 });
    expect(fail.stopReason === "error" && /400.*unsupported_parameter.*tools/s.test(fail.errorMessage ?? "")).toBe(true);

    const xUrls = ["https://x.com/i/status/12345", "https://docs.x.ai/docs/guides/live-search"];
    const grok = realResp({ id: "grok-4.20", provider: "xai", baseUrl: "https://api.x.ai/v1" }, () => responsesSse("G.", { id: "g", citations: xUrls }));
    const gOut = await grok.run([uMsg("X")]);
    eq(grok.reqs[0]?.tools, ac([{ type: "web_search" }, { type: "x_search" }]));
    eq([grok.reqs[0]?.include, gOut.kuloSearchSources?.map((s) => s.url)], [undefined, xUrls]);

    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-nsg-") });
    const cp = (id: string, api: KuloModelConfig["apiMode"], baseUrl: string, preset?: string) =>
      ({ id, name: id, ...(preset ? { preset } : {}), api, baseUrl, models: [{ id: "m" }] });
    pm.syncProviders({
      ...resolveHubConfig().model,
      customProviders: [
        cp("api-openai", RESP, "https://api.openai.com/v1", "openai"),
        cp("api-xai", RESP, "https://api.x.ai/v1", "xai"),
        cp("api-openrouter", OAI, "https://openrouter.ai/api/v1", "openrouter"),
        cp("api-google", GEM, "https://generativelanguage.googleapis.com/v1beta", "google"),
        cp("api-hijacked", RESP, "https://newapi.example.com/v1", "openai"),
        cp("custom-newapi", RESP, "https://newapi.example.com/v1"),
      ],
    }, {});
    for (const id of ["api-openai", "api-xai", "api-openrouter", "openai-codex", "xai", "anthropic"]) {
      expect(pm.isOfficialNativeSearchAllowed(id), id).toBe(true);
    }
    for (const id of ["api-google", "api-hijacked", "custom-newapi", "kulo-gateway"]) {
      expect(pm.isOfficialNativeSearchAllowed(id), id).toBe(false);
    }
  });
});

describe("Custom thinking strength levels & response format policy", () => {
  const pid = "api-t";
  const mid = "m1";
  const levels: ThinkingLevelOption[] = [
    { id: "off", label: "关", value: "off" },
    { id: "cb", label: "平", value: "low" },
    { id: "cd", label: "深", value: "xhigh" },
  ];
  const tCfg = (baseUrl: string, api: KuloModelConfig["apiMode"] = OAI, mDef?: CustomModelConfig, extra?: Record<string, unknown>): KuloModelConfig => ({
    ...resolveHubConfig().model, baseUrl, apiMode: OAI, defaultProvider: pid, defaultModel: String(mDef?.id ?? mid),
    thinkingLevel: "cd", contextWindow: 256_000, gatewayDisabled: true,
    customProviders: [{ id: pid, name: "T", api, baseUrl, ...extra, models: [mDef ?? { id: mid, reasoning: true, thinkingLevels: levels }] }],
  });

  async function mockCap(stream = false) {
    const reqs: Record<string, unknown>[] = [];
    const srv = await createMockHttpServer((req) => {
      if (stream && !req.pathname.endsWith("/chat/completions")) return { data: [{ id: mid }] };
      if (req.text) reqs.push(req.json<Record<string, unknown>>());
      if (!stream) return { status: 400, body: { error: { message: "cap", code: 400, status: "INVALID_ARGUMENT", type: "invalid_request_error" } } };
      const ch = (delta: Record<string, unknown>, finish_reason: string | null, usage?: unknown) =>
        `data: ${js({ id: "t", object: "chat.completion.chunk", created: 0, model: mid, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}`;
      const body = [ch({ role: "assistant", content: "ok" }, null), ch({}, "stop", { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }), "data: [DONE]", ""].join("\n\n");
      return { status: 200, headers: SSE_HDR, body };
    });
    return { baseUrl: stream ? `${srv.origin}/v1` : srv.origin, reqs };
  }

  async function setupThink(cfg: KuloModelConfig) {
    const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-th-") });
    mgr.syncProviders(cfg, {});
    await mgr.setApiKey(pid, "tk");
    const models = withThinkingLevelModels(mgr.models);
    const send = (modelId: string, lv: string, passR = true) => {
      const sel = resolveModelThinkingSelection(models, pid, modelId, lv, cfg);
      const clone = models.getModel(pid, sel.model.modelId)!;
      const opts = { ...(passR ? { reasoning: sel.thinkingLevel as never } : {}), maxRetries: 0, signal: AbortSignal.timeout(3_000) };
      return { sel, clone, run: models.completeSimple(clone, { messages: [uMsg("t")] }, opts) };
    };
    return { mgr, models, send };
  }

  it("sends native off, budgets, Google XHIGH, concurrent levels, legacy map, and xhigh migration", async () => {
    const offApis = [
      [RESP, "gpt-5", (r: Record<string, unknown>) => mo(r.reasoning, { effort: "none" })],
      [GEM, "gemini-2.5-flash", (r: Record<string, unknown>) => mo(r.generationConfig, { thinkingConfig: { thinkingBudget: 0 } })],
      [ANT, "claude-sonnet-4", (r: Record<string, unknown>) => eq(r.thinking, { type: "disabled" })],
    ] as const;
    for (const [api, nid, check] of offApis) {
      const cap = await mockCap();
      const cfg = tCfg(cap.baseUrl, api, { id: nid, reasoning: true, thinkingEnabled: true, thinkingLevelMap: { off: "low" }, thinkingLevels: levels });
      const { mgr, send } = await setupThink(cfg);
      for (const dis of [false, true]) {
        cfg.customProviders[0]!.models[0]!.thinkingEnabled = !dis;
        mgr.syncProviders(cfg, {});
        const { sel, clone, run } = send(nid, dis ? "cd" : "off", false);
        eq([sel.thinkingLevel, clone.reasoning], ["off", true]);
        await run;
      }
      expect(cap.reqs).toHaveLength(2);
      for (const r of cap.reqs) check(r);
      eq(mgr.models.getModel(pid, nid)!.thinkingLevelMap?.off, "low");
    }

    const capA = await mockCap();
    const { send: sA } = await setupThink(tCfg(capA.baseUrl, ANT, {
      id: "claude-sonnet-4", reasoning: true, thinkingEnabled: true,
      thinkingLevels: [{ id: "cl", label: "轻", value: "low" }, { id: "ch", label: "深", value: "high" }],
    }));
    for (const lv of ["cl", "ch"]) await sA("claude-sonnet-4", lv).run;
    const [tLow, tHigh] = capA.reqs.map((r) => r.thinking as { type: string, budget_tokens: number });
    eq([tLow!.type, tHigh!.type, tHigh!.budget_tokens > tLow!.budget_tokens], ["enabled", "enabled", true]);

    for (const api of [GEM, VTX] as const) {
      const capG = await mockCap();
      const cfgG = tCfg(capG.baseUrl, api, {
        id: "gemini-4-neon", reasoning: true, thinkingEnabled: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
        thinkingLevels: LVL([...LV3, "xhigh"]),
      }, api === VTX ? { vertexProject: "test-proj", vertexLocation: "global" } : {});
      const { sel, run } = (await setupThink(cfgG)).send("gemini-4-neon", "xhigh");
      eq(sel.thinkingLevel, "xhigh");
      await run;
      mo(capG.reqs[0]!.generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } });
    }

    const st = await mockCap(true);
    const cfgS = tCfg(st.baseUrl);
    const { mgr, models, send } = await setupThink(cfgS);
    const origM = mgr.models.getModel(pid, mid)!;
    const outs = await Promise.all(["cb", "cd", "off"].map((l) => send(mid, l).run));
    eq(st.reqs.map((r) => r.reasoning_effort).sort(), ["low", "none", "xhigh"]);
    eq([st.reqs.every((r) => r.model === mid), outs.every((o) => o.model === mid && o.stopReason === "stop")], [true, true]);
    eq([mgr.models.getModel(pid, mid) === origM, origM.thinkingLevelMap, models.getModels(pid).map((m) => m.id)], [true, undefined, [mid]]);

    cfgS.customProviders[0]!.models[0]!.reasoning = false;
    mgr.syncProviders(cfgS, {});
    const offRes = send(mid, "cd");
    await offRes.run;
    eq([offRes.sel.thinkingLevel, st.reqs.at(-1)!.reasoning_effort], ["off", undefined]);

    cfgS.customProviders[0]!.models = [{ id: mid, reasoning: true, thinkingLevelMap: { medium: "high" } }];
    mgr.syncProviders(cfgS, {});
    const legRes = send(mid, "medium");
    await legRes.run;
    eq([legRes.sel.model.modelId, st.reqs.at(-1)!.reasoning_effort], [mid, "high"]);

    const mkG = (id: string) => ({
      id, reasoning: true, thinkingLevels: LVL(LV3),
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    });
    const mDoc = {
      model: { ...resolveHubConfig().model, customProviders: [{ id: "api-g", name: "G", api: GEM, baseUrl: "https://generativelanguage.googleapis.com/v1beta", models: [mkG("gemini-4-neon"), mkG("gemini-4-carbon")] }] },
      externalClients: {
        "antigravity:local": {
          id: "antigravity:local", kind: "antigravity" as const, envId: "local", updatedAt: 1,
          models: ["gemini-4-neon", "gemini-4-carbon"].map((id) => ({ id, name: id, efforts: [...LV3], effortCapability: "supported" as const })),
        },
      },
    };
    migrateGoogleXhighOnHydrate(mDoc);
    const [neon, carbon] = mDoc.model.customProviders[0]!.models;
    const [extN, extC] = mDoc.externalClients["antigravity:local"]!.models;
    eq([neon!.thinkingLevelMap?.xhigh, neon!.thinkingLevels?.map((l) => l.id), carbon!.thinkingLevels?.map((l) => l.id)], ["xhigh", [...LV3, "xhigh"], LV3]);
    eq([extN!.efforts, extC!.efforts], [[...LV3, "xhigh"], LV3]);
  });

  it("validates, normalizes roles/defaults, persists across restart, and runs a Hub turn", async () => {
    const api = await mockCap(true);
    const dir = useTempDir("kulo-th-hub-");
    const openReal = async (enableLocalEnv: boolean, model?: KuloModelConfig) => {
      const h = await openTestHub({
        config: { stateDir: dir, enableLocalEnv, watchdogMinutes: 0, memory: { ...resolveHubConfig().memory, enabled: false }, ...(model ? { model } : {}) },
      });
      registerCleanup(() => h.close());
      return h;
    };
    const hub = await openReal(true, tCfg(api.baseUrl));
    await hub.setProviderApiKey(pid, "tk");
    await sendAndWait(hub, "hi");
    const view = await waitForTopicSettled(hub, "root", () => true, 5_000);
    eq([view.live.runFailure, api.reqs[0]!.reasoning_effort, (await hub.computeUsageStats("today")).models.map((m) => m.model)], [undefined, "xhigh", [mid]]);
    noStr(view, "kulo-thinking:");

    const b0 = hub.getSettingsView();
    const arch = { ...b0.blocks.roles.value.architect!, provider: pid, modelId: mid, thinkingLevel: "cd" };
    await hub.updateSettingsBlock("roles", b0.blocks.roles.revision, { ...b0.blocks.roles.value, architect: arch });
    const orig = hub.getSettingsView();
    const setC = (patch: Record<string, unknown>, mPatch: Record<string, unknown> = {}) => {
      const m = hub.getSettingsView().blocks.model;
      return hub.updateSettingsBlock("model", m.revision, { ...m.value, ...mPatch, customProviders: [{ ...m.value.customProviders![0]!, ...patch }] });
    };

    const badLvs = [
      [{ id: "cx", label: "", value: "high" }], [{ id: "cx", label: "A", value: "" }],
      [{ id: "s", label: "A", value: "high" }, { id: "s", label: "B", value: "low" }],
      [{ id: "a", label: "A", value: "high" }, { id: "b", label: "A", value: "low" }],
    ];
    for (const inv of badLvs) await expect(setC({ models: [{ id: mid, thinkingLevels: inv }] })).rejects.toMatchObject({ status: 400 });
    const apiErrs: Array<[Record<string, unknown>, string]> = [
      [{ api: GEM, models: [{ id: mid, thinkingLevels: [{ id: "max", label: "极", value: "max" }] }] }, "Google API 不支持"],
      [{ api: ANT, models: [{ id: mid, thinkingLevels: [{ id: "u", label: "极", value: "ultra" }] }] }, "此 API 不支持"],
      [{ models: [{ id: mid, reasoning: true, thinkingEnabled: false, thinkingLevelMap: { off: null }, thinkingLevels: levels.filter((l) => l.value !== "off") }] }, "不支持关闭思考"],
    ];
    for (const [patch, err] of apiErrs) await expect(setC(patch)).rejects.toThrow(err);

    const norm = await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: levels.filter((l) => l.id !== "cd") }] });
    eq([norm.settings.blocks.model.value.thinkingLevel, norm.settings.blocks.roles.value.architect!.thinkingLevel, norm.settings.blocks.roles.revision], ["off", "auto", orig.blocks.roles.revision + 1]);
    await expect(hub.updateSettingsBlock("roles", orig.blocks.roles.revision, orig.blocks.roles.value)).rejects.toMatchObject({ status: 409 });

    eq((await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: [levels[1]!] }] }, { thinkingLevel: "cd" })).settings.blocks.model.value.thinkingLevel, "cb");
    eq((await setC({ models: [{ id: mid, reasoning: true, thinkingEnabled: false, thinkingLevels: levels }] })).settings.blocks.model.value.thinkingLevel, "off");
    mo((await hub.listProviders()).find((p) => p.id === pid)!.models[0], { reasoning: true, thinkingEnabled: false, supportedThinkingLevels: ["off"] });
    eq((await setC({ models: [{ id: mid, reasoning: false, thinkingEnabled: false, thinkingLevelMap: { off: null } }] })).settings.blocks.model.value.thinkingLevel, "off");

    const changed = [...levels, { id: "cv", label: "验", value: "high" }];
    await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: changed }] }, { thinkingLevel: "cv" });
    await hub.close();

    const reopened = await openReal(false);
    eq(reopened.getSettingsView().blocks.model.value.thinkingLevel, "cv");
    mo((await reopened.listProviders()).find((p) => p.id === pid)!.models[0], { thinkingLevels: changed, supportedThinkingLevels: changed.map((l) => l.id) });
  });

  it("keeps format guidance & tools in root/topic and prunes Orchestrator tools on Worker", async () => {
    const ex = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
    const reqs: TranscriptContext[] = [];
    const sec = (r: TranscriptContext): Record<string, string> =>
      Object.assign({}, ...r.messages.flatMap((m) => (m.role === "system" ? [m.sections ?? {}] : [])));
    const fx = await createHubFixture({
      prefix: "kulo-fmt-", provider: "fmt-test", modelId: "test", enableLocalEnv: true,
      respond: (ctx) => {
        reqs.push(JSON.parse(js(ctx)) as TranscriptContext);
        return sec(ctx).kulo_orchestrator ? textTurn("txt") : reportTurn("ok");
      },
    });
    const check = (r: TranscriptContext) => {
      const p = sec(r);
      expect(p.kulo_orchestrator).toMatch(/Respect any user-requested format/);
      expect(p.kulo_content).toBeUndefined();
      const skills = extractSkillCatalog(r);
      expect(skills).toContain("genui-cards");
      expect(skills).toContain("diagram-design");
      const tools = [...collectContextTools(r)];
      eq(tools, ac(["kulo_ui_show", "tool_search", "kulo_skill_read"]));
      expect(tools).not.toContain("kulo_ui_diagram");
    };

    const topic = await fx.hub.createTopic("fmt");
    for (const t of [{ id: "root", conversationId: Number(fx.hub.rootConversation.id) }, topic]) {
      await sendAndWait(fx.hub, "q", { topicId: t.id });
      check(reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!);
      const conv = (await fx.hub.harness.conversation(t.conversationId as ConversationId, ctx))!;
      eq((await conv.agent(ctx)).deferred.map((x) => x.name), ac(["kulo_ui_update", "kulo_media_capabilities", "kulo_generate_image", "kulo_generate_video"]));
      const s = fx.hub.getSettingsView().blocks.presentation;
      await fx.hub.updateSettingsBlock("presentation", s.revision, { ...s.value, agentName: "小墨" });
      await sendAndWait(fx.hub, "q", { topicId: t.id });
      const re = reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!;
      check(re);
      expect(sec(re).kulo_orchestrator).toContain("You are 小墨");
      eq([await fx.hub.uiCards.snapshot(t.conversationId), await fx.hub.mediaJobs.list()], [[], []]);
    }

    const ticket = await fx.hub.dispatchTicket({ commandId: "fmt-w", title: "t", goal: "g", scope: "s" });
    await vi.waitFor(() => expect(reqs.some((r) => collectContextTools(r).has("kulo_report"))).toBe(true));
    const worker = reqs.find((r) => collectContextTools(r).has("kulo_report"))!;
    expect(sec(worker).kulo_orchestrator ?? sec(worker).kulo_content).toBeUndefined();
    expect(sec(worker).kulo_worker_mandate).toContain("Your output goes to the coordinating assistant for review");
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
    const wAgent = await (await fx.hub.harness.conversation(st.tickets[ticket.id]!.workerConversationId as ConversationId, ctx))!.agent(ctx);
    expect(wAgent.deferred.map((t) => t.name)).toContain("kulo_generate_image");
    for (const ban of ["kulo_ui_show", "kulo_ui_update", "kulo_inspect_asset"]) {
      expect(collectContextTools(worker).has(ban) || wAgent.callable.map((t) => t.name).includes(ban)).toBe(false);
    }
    await waitForTicketStatus(fx.hub, ticket.id, "ready");
    eq(await fx.hub.mediaJobs.list(), []);
  });
});
