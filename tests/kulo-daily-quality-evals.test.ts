import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import {
  defaultRolePresets, describeKuloError, type ExternalAgentRequest, type ExternalAgentResponse,
  type ExternalClientConnection, type LiveStreamState, type ProjectView, type RolePreset,
} from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { extractAgentDispatchIntent } from "../packages/hub/src/agent-routing.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildMainBrainDeltaContext, mergeMainBrainLiveOverlay } from "../packages/hub/src/main-brain-delta-sync.js";
import { generateMainBrainFallback } from "../packages/hub/src/main-brain-fallback.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { buildMainBrainSystemPromptAppend } from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { buildLiveToolActionMeta, finalizeToolActionMeta } from "../packages/hub/src/tool-step-summary.js";
import { resolveLiveWaitStatus, resolveToolActionLabel } from "../packages/web/src/features/chat/live-status.js";
import { describeLocalizedKuloError } from "../packages/web/src/kulo-error.js";
import { setLanguage } from "../packages/web/src/kulo-i18n.js";
import { createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "" });
});

afterEach(() => {
  setLanguage("zh");
  vi.restoreAllMocks();
});

async function openEvalHub(opts: { rejectSteer?: boolean; onAcpTurn: (turn: FakeAcpTurnContext) => void | Promise<void> }) {
  let paidCalls = 0;
  let handler: MainBrainToolHandler | undefined;
  const origSet = EnvManager.prototype.setMainBrainToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    handler = h;
    origSet.call(this, h);
  });

  const roles: Record<string, RolePreset> = {
    codex: makeRolePreset({
      id: "codex", label: "Codex Worker", whenToUse: "Deep repository diagnostics, refactoring, and tests.",
      prompt: "Execute cleanly.", readOnly: true, allowSubagents: false, provider: "native-client-only", modelId: "codex-native",
      external: { kind: "codex", envId: "local", verifiedAt: Date.now() },
    }),
  };

  const fx = await createHubFixture({
    prefix: "kulo-eval-", modelId: "cloud-paid-model", enableLocalEnv: false,
    respond: () => {
      paidCalls += 1;
      return textTurn("PAID_API_FORBIDDEN");
    },
    config: {
      roles,
      model: { baseUrl: "https://api.example.com/v1", apiMode: "openai-completions", defaultProvider: "openai", defaultModel: "cloud-paid-model", thinkingLevel: "off", apiKey: "" },
    },
  });

  const clients: Record<string, ExternalClientConnection> = {
    "antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(),
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported", isDefault: true }],
    },
  };
  await fx.hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients = structuredClone(clients);
  }, ctx);
  const view = fx.hub.getSettingsView();
  await fx.hub.updateSettingsBlock("model", view.blocks.model.revision, {
    ...view.blocks.model.value, mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
  }, ctx);

  const localEnv = makeEnvDescriptor({ id: "local", name: "Mac Studio", rootDir: fx.localEnvRoot, capabilities: ["worker-isolation", "external-agents"] });
  vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? localEnv : undefined));
  vi.spyOn(fx.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(localEnv)]);

  const reg = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(fx.localEnvRoot, ".kulo-env", "grants.json"), scratchRoot: path.join(fx.localEnvRoot, "scratch") });
  const acp = createFakeAcpPipe({
    loadSession: false, availableCommands: [], sessionIdPrefix: "eval-s",
    configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
      {
        id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium",
        options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
      },
    ],
    onTurn: opts.onAcpTurn,
  });
  const extSvc = new ExternalAgentService({
    envId: "local", rootDir: fx.localEnvRoot, projectRegistry: reg,
    mainBrainToolHandler: async (inv) => {
      if (!handler) throw new Error("Missing handler");
      return handler(inv);
    },
    pipeFactory: acp.pipeFactory,
  });
  registerCleanup(() => extSvc.close());

  vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation(
    async (_e: string, req: ExternalAgentRequest, sig?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (opts.rejectSteer && req.operation === "steer") throw new Error("Run completing");
      return extSvc.request(req, sig);
    },
  );
  const waitRoot = (pred: (v: Awaited<ReturnType<typeof fx.hub.getTopicView>>) => boolean) =>
    waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return !v.live.busy && pred(v) ? v : undefined;
    });
  return {
    hub: fx.hub, seenPrompts: acp.seenPrompts, waitRoot,
    getPaidCalls: () => paidCalls,
    setOnline: (online: boolean) => {
      localEnv.online = online;
    },
  };
}

describe("Kulo daily-quality behavioral regression evals (W4.2)", () => {
  it("1. enforces zero-paid-API Main Brain across wake-gate, fallback, localOnly auto-title, and retry", async () => {
    const state = {
      topics: { root: { conversationId: 1 }, t2: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t2" },
      conversationToTicket: { "10": "T-1" },
      conversationToSubagent: { "11": "sub-1" },
    };
    expect([
      shouldSubmitAsContextOnlyWrite(true, 1, state), shouldSubmitAsContextOnlyWrite(true, 2, state),
      shouldSubmitAsContextOnlyWrite(true, 10, state), shouldSubmitAsContextOnlyWrite(false, 1, state),
    ]).toEqual([true, true, false, false]);
    expect((buildContextOnlyWriteEntry("[WAKE]", CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" }).data as Record<string, unknown>).contextOnly).toBe(true);

    const localCall = vi.fn().mockResolvedValue("Antigravity offline; paid API untouched.");
    const enFb = await generateMainBrainFallback({
      error: new Error("no_online_antigravity"), userMessage: "Summarize notes", language: "en",
      alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: ["Codex (Mac Studio)"], apiProviderLabel: "openai/gpt-5" },
      ambientModel: { status: async () => ({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 }), completeDedicatedBackgroundJson: localCall },
    });
    expect(enFb).toMatchObject({ reason: "main_brain_offline", usedLocalModel: true });
    expect(localCall.mock.calls[0]?.[0]).toMatchObject({ localOnly: true });
    expect(localCall.mock.calls[0]?.[0]?.systemPrompt).toContain("plain English");

    const zhFb = await generateMainBrainFallback({
      error: new Error("429 resource_exhausted"), userMessage: "查资料", language: "zh",
      alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: [], apiProviderLabel: "openai/gpt-5" },
    });
    expect(zhFb).toMatchObject({ reason: "main_brain_quota", usedLocalModel: false });
    expect(zhFb.message).toContain("不会自动切去消耗你的付费 API");

    let localPosts = 0;
    const loopback = await createMockHttpServer({
      "/v1/models": { data: [{ id: "qwen3-local" }] },
      "*": () => {
        localPosts += 1;
        return { choices: [{ message: { content: '{"title":"LocalTitle"}' } }] };
      },
    });

    const fx = await openEvalHub({
      onAcpTurn: (t) => {
        t.emitText("zero-paid-reply");
        t.finish("end_turn");
      },
    });
    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-local", port: loopback.port, revision: 1 };
    }, ctx);
    await fx.hub.ambientModel.start();

    const locT = await fx.hub.createTopic(undefined, ctx);
    await fx.hub.sendUserMessage("review list", { topicId: locT.id, requestId: "e-loc-t" }, ctx);
    await waitFor(async () => (await fx.hub.listTopics(ctx)).find((t) => t.id === locT.id)?.title === "LocalTitle");
    expect(localPosts).toBe(1);

    for (const [mode, reqId, msg] of [["kulo-provider", "e-cld", "gw reset"], ["auto", "e-aut", "disk logs"]] as const) {
      await fx.hub.harness.commit(async (tx) => {
        (await tx.doc(AssistantDoc)).backgroundModel = mode === "kulo-provider"
          ? { mode: "kulo-provider", providerId: "openai", modelId: "cloud-paid-model", revision: 2 }
          : { mode: "auto", revision: 3 };
      }, ctx);
      const t = await fx.hub.createTopic(undefined, ctx);
      await fx.hub.sendUserMessage(msg, { topicId: t.id, requestId: reqId }, ctx);
      await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topicTitles?.[t.id]?.status === "cancelled");
    }

    fx.setOnline(false);
    await fx.hub.sendUserMessage("offline", { requestId: "e-off" }, ctx);
    await fx.waitRoot((v) => v.live.runFailure?.reason === "main_brain_offline");
    fx.setOnline(true);
    expect(await fx.hub.retryTurn("root", "e-ret", ctx)).toEqual({ retried: true });
    await fx.waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("zero-paid-reply")));
    expect(fx.getPaidCalls()).toBe(0);
  });

  it("2. guarantees zero raw internal, secret, or private-health leaks across LiveStreamState and kulo-error", () => {
    const baseLive: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
    for (const tc of [
      { raw: "Run mcp_kulo-brain_kulo_memory", norm: "kulo_memory", labelKey: "memory_access", zh: "正在访问记忆…", en: "Accessing memory…" },
      { raw: "mcp_kulo-brain_kulo_dispatch", norm: "kulo_dispatch", labelKey: "kulo_dispatch", zh: "正在派发任务…", en: "Dispatching task…" },
      { raw: "Run mcp_kulo-brain_kulo_tasks", norm: "kulo_tasks", labelKey: "kulo_status", zh: "正在查看任务状态…", en: "Checking task status…" },
      { raw: "search_web", norm: "web_search", labelKey: "web_search", zh: "正在搜索…", en: "Searching…" },
    ] as const) {
      const live = mergeMainBrainLiveOverlay(baseLive, { busy: true, streamingText: "", streamingThinking: "", activeTools: [{ id: "t-1", name: tc.raw, status: "running" }] });
      expect(live.activeTools[0]).toMatchObject({ name: tc.norm, actionMeta: { labelKey: tc.labelKey } });
      expect(JSON.stringify(live)).not.toMatch(/mcp_kulo-brain_|search_web/);
      for (const showProcess of [false, true]) {
        expect([resolveLiveWaitStatus(live, { showProcess, language: "zh" }).label, resolveLiveWaitStatus(live, { showProcess, language: "en" }).label]).toEqual([tc.zh, tc.en]);
      }
    }
    expect([
      resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "zh" }),
      resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "en" }),
    ]).toEqual(["访问记忆", "Accessed memory"]);

    const detail = "Antigravity failed with Bearer tok_supersecret1234567890 and sk-antigravity1234567890abcdef. "
      + "Available alternatives: Other online Antigravity devices: Mac Studio; Connected external clients: Codex (Mac Studio). "
      + "Please retry or switch models in Settings -> Models.";
    expect(detail.length).toBeGreaterThan(180);

    for (const [reason, retryable] of [
      ["main_brain_quota", true], ["main_brain_offline", true], ["main_brain_auth", true], ["main_brain_isolation", false], ["main_brain", true],
    ] as const) {
      const proto = describeKuloError({ reason, detail });
      expect(proto).toMatchObject({ retryable, suggestModelSettings: true });
      expect([proto.rawDetail, proto.hint.length > 180, /tok_supersecret1234567890|sk-antigravity1234567890abcdef/.test(proto.hint)]).toEqual([undefined, true, false]);
      setLanguage("en");
      const webEn = describeLocalizedKuloError({ reason, detail });
      expect(webEn).toMatchObject({ retryable, suggestModelSettings: true });
      expect([webEn.rawDetail, webEn.hint.includes("Settings -> Models"), /tok_supersecret1234567890|sk-antigravity1234567890abcdef/.test(webEn.hint)]).toEqual([undefined, true, false]);
      setLanguage("zh");
    }

    expect(finalizeToolActionMeta(buildLiveToolActionMeta("Run mcp_kulo-brain_kulo_memory"), {
      name: "Run mcp_kulo-brain_kulo_memory", isError: true, content: [{ type: "text", text: "HR 122 bpm" }],
    }).errorBrief).toBeUndefined();
    expect(buildMainBrainDeltaContext({
      orderedEntries: [{
        id: 5, kind: CoordinatorEventEntry.kind,
        data: { eventKind: "assistant_proactive_wake", privateContext: true, createdAt: 1 },
        model: [{ role: "user", content: "[HEALTH_ALERT]" }],
      } as never],
      excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), resetSession: false, envs: [], redact: (s) => s,
    }).hasPrivateHealth).toBe(true);
  });

  it("3. guarantees seamless turn lifecycle (no busy drop, deferred-steer, error cleanup, clean abort)", async () => {
    let n = 0;
    const s1Start = Promise.withResolvers<void>();
    const s1Gate = Promise.withResolvers<void>();
    const abStart = Promise.withResolvers<void>();

    const fx = await openEvalHub({
      rejectSteer: true,
      onAcpTurn: async (t) => {
        n += 1;
        if (n === 1) {
          t.emitText("seamless-1");
          await new Promise((r) => setTimeout(r, 30));
          t.finish("end_turn");
        } else if (n === 2) {
          s1Start.resolve();
          await s1Gate.promise;
          t.emitText("seg-1");
          t.finish("end_turn");
        } else if (n === 3) {
          t.emitText("seg-2");
          t.finish("end_turn");
        } else if (n === 4) {
          t.finish("end_turn");
        } else if (n === 5) {
          t.emitText("commit-err");
          t.finish("end_turn");
        } else if (n === 6) {
          abStart.resolve();
          t.emitText("long...");
          t.onCancel(() => t.finish("cancelled"));
        } else {
          t.emitText("after-abort-ok");
          t.finish("end_turn");
        }
      },
    });

    const frames: Array<{ busy: boolean; assistants: number }> = [];
    registerCleanup(fx.hub.subscribe({
      onTopicView: (_id, messages, live) => {
        frames.push({ busy: live.busy, assistants: messages.filter((m) => m.role === "assistant").length });
      },
    }));

    await fx.hub.sendUserMessage("m1", { requestId: "l-1" }, ctx);
    await fx.waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("seamless-1")));
    expect(frames.slice(frames.findIndex((f) => f.busy)).some((f) => !f.busy && f.assistants === 0)).toBe(false);
    await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview?.includes("seamless-1"));

    frames.length = 0;
    await fx.hub.sendUserMessage("s1", { requestId: "l-s1" }, ctx);
    await s1Start.promise;
    await fx.hub.sendUserMessage("s2", { requestId: "l-s2" }, ctx);
    await new Promise((r) => setTimeout(r, 30));
    s1Gate.resolve();
    await fx.waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("seg-2")));
    let [dropped, bounced] = [false, false];
    for (const f of frames.slice(frames.findIndex((x) => x.busy))) {
      if (!f.busy) dropped = true;
      else if (dropped) bounced = true;
    }
    expect(bounced).toBe(false);

    await fx.hub.sendUserMessage("empty", { requestId: "l-emp" }, ctx);
    expect((await fx.waitRoot((v) => Boolean(v.live.runFailure))).live.runFailure?.reason).toBe("main_brain");

    let rejects = 0;
    const origConv = fx.hub.harness.conversation.bind(fx.hub.harness);
    const cSpy = vi.spyOn(fx.hub.harness, "conversation").mockImplementation(async (id, c) => {
      const conv = await origConv(id, c);
      if (!conv) return conv;
      const origSub = conv.submit.bind(conv);
      return new Proxy(conv, {
        get(target, prop) {
          if (prop === "submit") {
            return (a: unknown, b?: unknown) => {
              const d = (b && typeof b === "object" && "type" in b ? b : a) as { type?: string; entry?: { kind?: string } };
              if (d?.type === "write" && d.entry?.kind === AssistantEntry.kind) {
                rejects += 1;
                return Promise.reject(new Error("commit rejected"));
              }
              return origSub(a as never, b as never);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    });
    await fx.hub.sendUserMessage("fail", { requestId: "l-cf" }, ctx);
    const cfView = await fx.waitRoot((v) => rejects > 0 && Boolean(v.live.runFailure));
    cSpy.mockRestore();
    expect([rejects, cfView.live.busy, cfView.live.runFailure?.reason]).toEqual([1, false, "main_brain"]);

    await fx.hub.sendUserMessage("abort-me", { requestId: "l-ab" }, ctx);
    await abStart.promise;
    await fx.hub.abortForegroundTurn("root", ctx);
    const abView = await fx.waitRoot((v) => v.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复")));
    expect((await fx.hub.harness.snapshot(MainBrainStateDoc, ctx))?.sessions?.[String(abView.conversationId)]?.syncedThroughEntryId).toBeGreaterThan(0);

    await fx.hub.sendUserMessage("next", { requestId: "l-aa" }, ctx);
    await fx.waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("after-abort-ok")));
    expect([fx.seenPrompts.at(-1)?.includes("[KULO_TURN_ABORTED]"), fx.getPaidCalls()]).toEqual([true, 0]);
  });

  it("4. verifies 3+1 multi-device dispatch rules, @agent routing fidelity, and EN/ZH prompt propagation", async () => {
    const envs = [
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio", rootDir: "/srv", capabilities: ["external-agents"] }),
      makeEnvDescriptor({ id: "env-mbp", name: "MacBook Pro", kind: "remote", rootDir: "/Users/dev", capabilities: ["external-agents"] }),
    ];
    const projects: ProjectView[] = [{
      id: "proj-kulo", name: "Kulo", deviceId: "env-mbp", workspaceDir: "/Users/dev/Documents/Moco",
      directoryId: "d1", revision: 1, grantRevision: 1, notes: "",
      createdAt: 1, updatedAt: 1, availability: "ready", deviceName: "MacBook Pro",
    }];
    const roles: Record<string, RolePreset> = {
      codex: makeRolePreset({
        id: "codex", label: "Codex Worker", prompt: "Be concise.",
        whenToUse: "Use for repository-wide code reviews, targeted edits, refactoring, and automated test suite execution.",
        external: { kind: "codex", envId: "env-mbp", verifiedAt: 1 },
      }),
    };

    const enP = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "en", localEnvId: "env-studio", envs,
      projects: [{ ...projects[0]!, workspaceDir: "/Users/dev/Documents/Moco-sk-secretpath1234567890" }],
      roles: {
        codex: { ...roles.codex!, whenToUse: "Use for reviews without leaking Bearer tok_rolesecret1234567890 across packages and automated test runs." },
        scout: defaultRolePresets("zh-CN").scout!,
      },
      identityDocuments: [{ file: "SOUL.md", text: "Stay calm. Secret sk-docsecret1234567890 must be masked." }],
      redact: (t) => t.replace(/custom-token/g, "[REDACTED]"),
    });
    const enExpected = [
      "# Multi-Device Dispatch Ownership (3+1)", "local/always-on", "Default to English",
      "workspace=/Users/dev/Documents/Moco-", "Scout (id=scout,",
    ];
    for (const s of enExpected) expect(enP).toContain(s);
    expect(enP).not.toMatch(/sk-secretpath1234567890|tok_rolesecret1234567890|sk-docsecret1234567890|侦察/);
    expect(Array.from(enP.split("\n").find((l) => l.includes("Codex Worker"))!.split(" — when: ")[1]!).length).toBeLessThanOrEqual(80);

    const zhP = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", localEnvId: "env-studio", envs, projects, roles });
    for (const s of ["# 多设备派单归属原则（3+1）", "本机/常驻", "默认使用中文回复", "workspace=/Users/dev/Documents/Moco"]) expect(zhP).toContain(s);

    const intent = extractAgentDispatchIntent("@codex 帮我检查构建日志", roles, envs);
    expect(intent?.targets).toEqual([expect.objectContaining({ agentId: "codex", kind: "codex" })]);

    const fx = await openEvalHub({
      onAcpTurn: (t) => {
        t.emitText("agent-assigned-ok");
        t.finish("end_turn");
      },
    });
    await fx.hub.sendUserMessage("@codex check build", { requestId: "e-at" }, ctx);
    await fx.waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("agent-assigned-ok")));
    expect(fx.seenPrompts[0]).toContain("[KULO_AGENT_ASSIGNMENT]");
    expect(fx.seenPrompts[0]).toContain('"agentId":"codex"');
    expect(fx.getPaidCalls()).toBe(0);
  });
});
