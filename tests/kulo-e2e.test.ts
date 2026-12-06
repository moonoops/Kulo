import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage, fauxText, fauxToolCall,
  type Api, type Model, type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import { normalizeOpenAIBaseUrl } from "../packages/hub/src/config.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { describeKuloError, type TicketCardView } from "@kulo/protocol";
import { createOrchestratorToolsExtension } from "../packages/hub/src/tools-router.js";
import { MemoryLlmBridge } from "../packages/hub/src/memory-llm-bridge.js";
import {
  makeEnvDescriptor, makeHindsightConfig, makeRolePreset, makeTicketCard,
} from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  allToolResults, allToolResultsText, allUserText, createHubApiClient, createHubFixture,
  extractSystemText, lastUserText, reportTurn, sendAndWait, toolResultText, toolResults,
  toolTurn, waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import {
  TINY_PNG, TINY_PNG_B64, createGate, registerCleanup, useTempDir, waitFor, writeFile,
} from "./helpers/temp-env.js";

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
