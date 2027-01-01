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
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildMainBrainDeltaContext, mergeMainBrainLiveOverlay } from "../packages/hub/src/main-brain-delta-sync.js";
import { generateMainBrainFallback } from "../packages/hub/src/main-brain-delta-sync.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import {
  buildMainBrainEnvironmentView, buildMainBrainSessionSeed, buildMainBrainStaticPrompt,
  buildMainBrainSystemPromptAppend,
} from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { buildLiveToolActionMeta, finalizeToolActionMeta } from "../packages/hub/src/tool-surface.js";
import { resolveLiveWaitStatus, resolveToolActionLabel } from "../packages/web/src/features/chat/live-status.js";
import { describeLocalizedKuloError } from "../packages/web/src/kulo-error.js";
import { setLanguage } from "../packages/web/src/kulo-i18n.js";
import { createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const no = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(false);
};
const has = (s: string, xs: readonly string[]) => {
  for (const x of xs) expect(s).toContain(x);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reply = (text: string) => (t: FakeAcpTurnContext) => {
  t.emitText(text);
  t.finish("end_turn");
};

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_ENV_TOKENS: "",
  });
});
afterEach(() => {
  setLanguage("zh");
  vi.restoreAllMocks();
});

async function openEvalHub(opts: { rejectSteer?: boolean; onAcpTurn: (t: FakeAcpTurnContext) => void | Promise<void> }) {
  let paid = 0;
  let handler: MainBrainToolHandler | undefined;
  const origSet = EnvManager.prototype.setMainBrainToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    handler = h;
    origSet.call(this, h);
  });
  const fx = await createHubFixture({
    prefix: "k-ev-", modelId: "cloud-paid-model", enableLocalEnv: false,
    respond: () => {
      paid += 1;
      return textTurn("PAID_API_FORBIDDEN");
    },
    config: {
      roles: {
        codex: makeRolePreset({
          id: "codex", label: "Codex Worker", whenToUse: "repo", prompt: "p", readOnly: true,
          provider: "native-client-only", modelId: "codex-native", external: { kind: "codex", envId: "local", verifiedAt: Date.now() },
        }),
      },
      model: { baseUrl: "https://api.example.com/v1", apiKey: "" },
    },
  });
  const cli: ExternalClientConnection = {
    id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
    executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(),
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported", isDefault: true }],
  };
  await fx.hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients = { [cli.id]: cli };
  }, ctx);
  const mv = fx.hub.getSettingsView().blocks.model;
  await fx.hub.updateSettingsBlock("model", mv.revision, {
    ...mv.value, mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
  }, ctx);
  const env = makeEnvDescriptor({ id: "local", name: "Mac Studio", rootDir: fx.localEnvRoot });
  vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? env : undefined));
  vi.spyOn(fx.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(env)]);
  const reg = new ProjectDirectoryRegistry({
    deviceId: "local", filePath: path.join(fx.localEnvRoot, ".kulo-env/grants.json"), scratchRoot: path.join(fx.localEnvRoot, "scratch"),
  });
  const acp = createFakeAcpPipe({ loadSession: false, availableCommands: [], sessionIdPrefix: "eval-s", onTurn: opts.onAcpTurn });
  const extSvc = new ExternalAgentService({
    envId: "local", rootDir: fx.localEnvRoot, projectRegistry: reg, pipeFactory: acp.pipeFactory, mainBrainToolHandler: async (inv) => handler!(inv),
  });
  registerCleanup(() => extSvc.close());
  vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation(
    async (_e: string, req: ExternalAgentRequest, sig?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (opts.rejectSteer && req.operation === "steer") throw new Error("Run completing");
      return extSvc.request(req, sig);
    },
  );
  const waitRoot = (p: (v: Awaited<ReturnType<typeof fx.hub.getTopicView>>) => boolean) => waitForTopicSettled(fx.hub, "root", p);
  const waitReply = (s: string) => waitRoot((v) => v.messages.some((m) => m.role === "assistant" && m.text.includes(s)));
  const send = (t: string, requestId: string, topicId?: string) => fx.hub.sendUserMessage(t, { requestId, ...(topicId ? { topicId } : {}) }, ctx);
  return { hub: fx.hub, seenPrompts: acp.seenPrompts, waitRoot, waitReply, send, paid: () => paid, setOnline: (v: boolean) => { env.online = v; } };
}

describe("daily-quality behavioral evals (W4.2)", () => {
  it("1. enforces zero-paid-API Main Brain, fallback, localOnly title, retry", async () => {
    const st = {
      topics: { root: { conversationId: 1 }, t2: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t2" },
      conversationToTicket: { "10": "T-1" }, conversationToSubagent: { "11": "sub-1" },
    };
    ok(shouldSubmitAsContextOnlyWrite(true, 1, st), shouldSubmitAsContextOnlyWrite(true, 2, st));
    no(shouldSubmitAsContextOnlyWrite(true, 10, st), shouldSubmitAsContextOnlyWrite(false, 1, st));
    ok((buildContextOnlyWriteEntry("[WAKE]", CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" }).data as Record<string, unknown>).contextOnly);

    const localCall = vi.fn().mockResolvedValue("Antigravity offline; paid API untouched.");
    const alts = { otherOnlineAntigravityDevices: [], otherExternalClients: ["Codex (Mac Studio)"], apiProviderLabel: "openai/gpt-5" };
    mo(await generateMainBrainFallback({
      error: new Error("no_online_antigravity"), userMessage: "Notes", language: "en", alternatives: alts,
      ambientModel: {
        status: async () => ({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 }),
        completeDedicatedBackgroundJson: localCall,
      },
    }), { reason: "main_brain_offline", usedLocalModel: true });
    mo(localCall.mock.calls[0]?.[0], { localOnly: true });
    expect(localCall.mock.calls[0]?.[0]?.systemPrompt).toContain("plain English");

    const zhFb = await generateMainBrainFallback({
      error: new Error("429 resource_exhausted"), userMessage: "查资料", language: "zh", alternatives: { ...alts, otherExternalClients: [] },
    });
    mo(zhFb, { reason: "main_brain_quota", usedLocalModel: false });
    expect(zhFb.message).toContain("不会自动切去消耗你的付费 API");

    let localPosts = 0;
    const srv = await createMockHttpServer({
      "/v1/models": { data: [{ id: "qwen3-local" }] },
      "*": () => {
        localPosts += 1;
        return { choices: [{ message: { content: '{"title":"LocalTitle"}' } }] };
      },
    });
    const fx = await openEvalHub({ onAcpTurn: reply("zero-paid-reply") });
    const setBg = (cfg: unknown) => fx.hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).backgroundModel = cfg as never; }, ctx);
    await setBg({ mode: "local-managed", engine: "omlx", modelId: "qwen3-local", port: srv.port, revision: 1 });
    await fx.hub.ambientModel.start();
    const locT = await fx.hub.createTopic(undefined, ctx);
    await fx.send("review list", "e-loc-t", locT.id);
    await waitFor(async () => (await fx.hub.listTopics(ctx)).find((t) => t.id === locT.id)?.title === "LocalTitle");
    eq(localPosts, 1);

    for (const [cfg, reqId, msg] of [
      [{ mode: "kulo-provider", providerId: "openai", modelId: "cloud-paid-model", revision: 2 }, "e-cld", "gw reset"],
      [{ mode: "auto", revision: 3 }, "e-aut", "disk logs"],
    ] as const) {
      await setBg(cfg);
      const t = await fx.hub.createTopic(undefined, ctx);
      await fx.send(msg, reqId, t.id);
      await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topicTitles?.[t.id]?.status === "cancelled");
    }
    fx.setOnline(false);
    await fx.send("offline", "e-off");
    await fx.waitRoot((v) => v.live.runFailure?.reason === "main_brain_offline");
    fx.setOnline(true);
    eq(await fx.hub.retryTurn("root", "e-ret", ctx), { retried: true });
    await fx.waitReply("zero-paid-reply");
    eq(fx.paid(), 0);
  });

  it("2. blocks internal, secret, or private-health leaks in live & error", () => {
    const baseLive: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
    for (const [raw, norm, labelKey, zh, en] of [
      ["Run mcp_kulo-brain_kulo_memory", "kulo_memory", "memory_access", "正在访问记忆…", "Accessing memory…"],
      ["mcp_kulo-brain_kulo_dispatch", "kulo_dispatch", "kulo_dispatch", "正在派发任务…", "Dispatching task…"],
      ["Run mcp_kulo-brain_kulo_tasks", "kulo_tasks", "kulo_status", "正在查看任务状态…", "Checking task status…"],
      ["search_web", "web_search", "web_search", "正在搜索…", "Searching…"],
    ] as const) {
      const live = mergeMainBrainLiveOverlay(baseLive, {
        busy: true, streamingText: "", streamingThinking: "", activeTools: [{ id: "t-1", name: raw, status: "running" }],
      });
      mo(live.activeTools[0], { name: norm, actionMeta: { labelKey } });
      expect(JSON.stringify(live)).not.toMatch(/mcp_kulo-brain_|search_web/);
      for (const showProcess of [false, true]) {
        eq((["zh", "en"] as const).map((language) => resolveLiveWaitStatus(live, { showProcess, language }).label), [zh, en]);
      }
    }
    const mem = { name: "kulo_memory", actionMeta: { labelKey: "memory_access" as const, status: "ok" as const }, running: false };
    eq((["zh", "en"] as const).map((language) => resolveToolActionLabel({ ...mem, language })), ["访问记忆", "Accessed memory"]);

    const detail = "Antigravity failed with Bearer tok_supersecret1234567890 and sk-antigravity1234567890abcdef. "
      + "Available alternatives: Other online Antigravity devices: Mac Studio; Connected external clients: Codex (Mac Studio). "
      + "Please retry or switch models in Settings -> Models.";
    const secRe = /tok_supersecret1234567890|sk-antigravity1234567890abcdef/;
    ok(detail.length > 180);
    const chkErr = (e: { retryable: boolean; suggestModelSettings?: boolean; rawDetail?: string; hint: string }, retryable: boolean) => {
      mo(e, { retryable, suggestModelSettings: true });
      eq(e.rawDetail, undefined);
      no(secRe.test(e.hint));
    };
    for (const [reason, retryable] of [
      ["main_brain_quota", true], ["main_brain_offline", true], ["main_brain_auth", true],
      ["main_brain_isolation", false], ["main_brain", true],
    ] as const) {
      const proto = describeKuloError({ reason, detail });
      chkErr(proto, retryable);
      ok(proto.hint.length > 180);
      setLanguage("en");
      const webEn = describeLocalizedKuloError({ reason, detail });
      chkErr(webEn, retryable);
      ok(webEn.hint.includes("Settings -> Models"));
      setLanguage("zh");
    }
    eq(finalizeToolActionMeta(buildLiveToolActionMeta("Run mcp_kulo-brain_kulo_memory"), {
      name: "Run mcp_kulo-brain_kulo_memory", isError: true, content: [{ type: "text", text: "HR 122 bpm" }],
    }).errorBrief, undefined);
    ok(buildMainBrainDeltaContext({
      orderedEntries: [{
        id: 5, kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", privateContext: true, createdAt: 1 },
        model: [{ role: "user", content: "[HEALTH_ALERT]" }],
      } as never],
      excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), resetSession: false, envs: [], redact: (s) => s,
    }).hasPrivateHealth);
  });

  it("3. preserves turn lifecycle (busy, steer, error cleanup, abort)", async () => {
    const [s1Start, s1Gate, abStart] = [createGate(), createGate(), createGate()];
    const turns: Array<(t: FakeAcpTurnContext) => void | Promise<void>> = [
      async (t) => {
        t.emitText("seamless-1");
        await sleep(30);
        t.finish("end_turn");
      },
      async (t) => {
        s1Start.resolve();
        await s1Gate.promise;
        reply("seg-1")(t);
      },
      reply("seg-2"), (t) => t.finish("end_turn"), reply("commit-err"),
      (t) => {
        abStart.resolve();
        t.emitText("long...");
        t.onCancel(() => t.finish("cancelled"));
      },
    ];
    let n = 0;
    const fx = await openEvalHub({ rejectSteer: true, onAcpTurn: (t) => (turns[n++] ?? reply("after-abort-ok"))(t) });
    const frames: Array<{ busy: boolean; assistants: number }> = [];
    registerCleanup(fx.hub.subscribe({
      onTopicView: (_id, m, live) => frames.push({ busy: live.busy, assistants: m.filter((x) => x.role === "assistant").length }),
    }));

    await fx.send("m1", "l-1");
    await fx.waitReply("seamless-1");
    no(frames.slice(frames.findIndex((f) => f.busy)).some((f) => !f.busy && f.assistants === 0));
    await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview?.includes("seamless-1"));

    frames.length = 0;
    await fx.send("s1", "l-s1");
    await s1Start.promise;
    await fx.send("s2", "l-s2");
    await sleep(30);
    s1Gate.resolve();
    await fx.waitReply("seg-2");
    const busySeq = frames.slice(frames.findIndex((x) => x.busy));
    const firstIdle = busySeq.findIndex((x) => !x.busy);
    no(firstIdle >= 0 && busySeq.slice(firstIdle).some((x) => x.busy));

    await fx.send("empty", "l-emp");
    eq((await fx.waitRoot((v) => Boolean(v.live.runFailure))).live.runFailure?.reason, "main_brain");

    let rejects = 0;
    const origConv = fx.hub.harness.conversation.bind(fx.hub.harness);
    const cSpy = vi.spyOn(fx.hub.harness, "conversation").mockImplementation(async (id, c) => {
      const conv = await origConv(id, c);
      if (!conv) return conv;
      const originalAdmit = conv.admit.bind(conv);
      return new Proxy(conv, {
        get: (tgt, prop) => (prop !== "admit"
          ? ((v) => (typeof v === "function" ? v.bind(tgt) : v))(Reflect.get(tgt, prop, tgt))
          : (...args: Parameters<typeof originalAdmit>) => {
              const d = args[1];
              if (d.type === "write" && d.entry?.kind === AssistantEntry.kind) {
                rejects += 1;
                return Promise.reject(new Error("commit rejected"));
              }
              return originalAdmit(...args);
            }),
      });
    });
    await fx.send("fail", "l-cf");
    const cfV = await fx.waitRoot((v) => rejects > 0 && Boolean(v.live.runFailure));
    cSpy.mockRestore();
    eq([rejects, cfV.live.busy, cfV.live.runFailure?.reason], [1, false, "main_brain"]);

    await fx.send("abort-me", "l-ab");
    await abStart.promise;
    await fx.hub.abortForegroundTurn("root", ctx);
    const abV = await fx.waitRoot((v) => v.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复")));
    const synced = (await fx.hub.harness.snapshot(MainBrainStateDoc, ctx))?.sessions?.[String(abV.conversationId)]?.syncedThroughEntryId;
    expect(synced).toBeGreaterThan(0);

    await fx.send("next", "l-aa");
    await fx.waitReply("after-abort-ok");
    ok(fx.seenPrompts.at(-1)?.includes("[KULO_TURN_ABORTED]"));
    eq(fx.paid(), 0);
  });

  it("4. enforces 3+1 dispatch, distinguishes private @ text from assignments and checks EN/ZH prompts", async () => {
    const envs = [
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio", rootDir: "/srv", capabilities: ["external-agents"] }),
      makeEnvDescriptor({ id: "env-mbp", name: "MacBook Pro", kind: "remote", rootDir: "/Users/dev", capabilities: ["external-agents"] }),
    ];
    const projects: ProjectView[] = [{
      id: "proj-kulo", name: "Kulo", deviceId: "env-mbp", workspaceDir: "/Users/dev/Documents/Moco",
      directoryId: "d1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1, availability: "ready", deviceName: "MacBook Pro",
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
        scout: { ...defaultRolePresets("zh-CN").scout!, external: { kind: "codex", envId: "env-mbp", verifiedAt: 1 } },
      },
      identityDocuments: [{ file: "SOUL.md", text: "Stay calm. Secret sk-docsecret1234567890 must be masked." }],
      redact: (t) => t.replace(/custom-token/g, "[REDACTED]"),
    });
    has(enP, ["# Multi-Device Dispatch Ownership (3+1)", "local/always-on", "Default to English", "Kulo(proj-kulo@env-mbp)", "your own execution", 'kulo_tasks(action="environment")']);
    expect(enP).not.toMatch(/action="members"|member_id|assignment_versions|kulo_work/);
    expect(enP).not.toMatch(/sk-secretpath1234567890|tok_rolesecret1234567890|sk-docsecret1234567890|Scout|Codex Worker|侦察/);
    const enEnv = JSON.stringify(buildMainBrainEnvironmentView({
      language: "en", localEnvId: "env-studio", envs,
      projects: [{ ...projects[0]!, workspaceDir: "/Users/dev/Documents/Moco-sk-secretpath1234567890" }],
      roles: { codex: { ...roles.codex!, whenToUse: "Use for reviews without leaking Bearer tok_rolesecret1234567890 across packages." } },
    }));
    has(enEnv, ["/Users/dev/Documents/Moco-"]);
    expect(enEnv).not.toMatch(/sk-secretpath1234567890|tok_rolesecret1234567890|Use for reviews|"agents"/);
    expect(buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture: "isolated_brain" })).toContain("local/always-on");
    expect(buildMainBrainSessionSeed({ language: "en", localEnvId: "env-studio", envs, projects, roles })).toContain("Kulo(proj-kulo@env-mbp)");

    const zhP = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", localEnvId: "env-studio", envs, projects, roles });
    has(zhP, ["# 多设备派单归属原则（3+1）", "本机/常驻", "默认使用中文，跟随用户语言", "Kulo(proj-kulo@env-mbp)", "本人执行会话"]);
    const fx = await openEvalHub({ onAcpTurn: reply("agent-assigned-ok") });
    const coder = await saveFixtureMember(fx.hub, "Coder", "codex");
    await fx.send("@Coder check build", "e-at");
    await fx.waitReply("agent-assigned-ok");
    expect(fx.seenPrompts[0]).toContain("@Coder check build");
    expect(fx.seenPrompts[0]).not.toContain("[KULO_AGENT_ASSIGNMENT]");
    await fx.send("让 Coder 检查构建", "e-assignment");
    await fx.waitRoot(v => v.messages.filter(m => m.role === "assistant" && m.text.includes("agent-assigned-ok")).length === 2);
    has(fx.seenPrompts[1]!, ["[KULO_AGENT_ASSIGNMENT]", `"agentId":"${coder.id}"`]);
    expect(fx.seenPrompts[1]!).not.toContain('"agentId":"codex"');
    eq(fx.paid(), 0);
  });
});
