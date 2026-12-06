import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText,
  type Api, type AssistantMessage, type Message, type Model, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import {
  AgentDoc, AssistantEntry, Harness, MemoryStorage, ToolResultEntry, createRegistry, defineExtension,
  type ConversationId, type EntryId, type EntryRecord,
} from "@earendil-works/pi-durable";
import {
  describeKuloError, redactSensitiveText, type CompletedTaskDisplayHours, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalAgentRun, type TicketCardView, type TicketRecord,
} from "@kulo/protocol";
import {
  KuloStateDoc, classifyQuotaPauseFromExternalFailure as extQuota,
  classifyQuotaPauseFromUnanswered as unansQuota, closeSettledTicketsForDeletedTopic as closeDel,
  downgradeQuotaWaitingToUser as downgradeQ, resolveWorkerEffectiveModel as effModel,
  sanitizeTicketQuotaText as sanQuota, type KuloDurableState, type KuloHubConfigOverrides,
} from "@kulo/hub";
import { assertReadOnlyWorkspaceExists as assertRo } from "../packages/env/src/agent-stream-spawn.js";
import { ActionConfirmationsDoc, buildTicketDecisionCard as buildDec, ticketDecisionFingerprint as decFp } from "../packages/hub/src/action-confirmations.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { DeliveryReceiptDoc, clientDeliveryIntent as delIntent } from "../packages/hub/src/delivery-receipts.js";
import { MAX_EVIDENCE_PATHS, collectCoordinatorEvidencePaths as collectEv, formatEvidenceManifest as fmtEv } from "../packages/hub/src/dispatch-evidence-manifest.js";
import { extractAbsolutePaths as extPaths, inferDispatchWorkspace as inferWs, isDedicatedRemoteRoot as isDedRoot } from "../packages/hub/src/dispatch-workspace-infer.js";
import { extractDisplayMessages as extDisp, extractLiveState as extLive } from "../packages/hub/src/hub.js";
import { prepareNativeReplay as prepReplay, nativeContentHash as natHash, type NativeContentEnvelope, type NativeContentMessage } from "../packages/hub/src/model-native-replay.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import {
  KuloSettingsDoc, applySettingsBlockUpdate as updBlock, hydrateSettingsFromConfig as hydrateSet,
  rollbackSettingsToSnapshot as rbSet, toPublicSettingsView as pubSet,
} from "../packages/hub/src/settings.js";
import { WorkerRecoveryEntry, WorkerRelayEntry, transitionTicketStatus as trans } from "../packages/hub/src/state.js";
import {
  assertRecoveryGuard as recGuard, beginTicketRecovery as beginRec, createFailureRecoveryTask as mkRecTask,
  recoveryLeaf as recLeaf, resolveSupersededTickets as resSup,
} from "../packages/hub/src/task-recovery.js";
import { toTicketCardView } from "../packages/hub/src/ticket-card-view.js";
import { TicketReconciler } from "../packages/hub/src/ticket-reconciler.js";
import { UiCardsDoc } from "../packages/hub/src/ui-cards.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { taskNeedsAttention as needsAttn, taskStatusLabel as statusLbl, visibleTaskCards as visCards } from "../packages/web/src/features/tasks/task-model.js";
import { createHubFixture, reportTurn, toolTurn, type ScriptedHandlers } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const j = path.join;
const [O, A, L] = ["openai", "anthropic-cloud", "local-ollama"] as const;
const [G4, G4M, CS4, CO4, QW] = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4", "claude-opus-4", "qwen2.5-coder:32b"] as const;
const FUTURE_ISO = () => new Date(Date.now() + 3_600_000).toISOString();
const noop = () => {};
const anoop = async () => {};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const card = (t: TicketRecord) => toTicketCardView(t, {});
const gate = () => {
  const p = Promise.withResolvers<void>();
  registerCleanup(() => p.resolve());
  return p;
};

afterEach(() => {
  vi.restoreAllMocks();
});

const multiCfg: KuloHubConfigOverrides = {
  maxConcurrentWorkers: 2,
  model: {
    baseUrl: "https://api.openai.com/v1", apiMode: "openai-completions",
    defaultProvider: O, defaultModel: G4, thinkingLevel: "off",
    customProviders: [
      { id: A, name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", models: [{ id: CS4 }, { id: CO4 }] },
      { id: L, name: "Ollama", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", models: [{ id: QW }] },
    ],
  },
};

function multiModels(h: Record<string, (req: TranscriptContext, m: string) => AssistantMessage | Promise<AssistantMessage>>) {
  const models = createModels();
  for (const [pid, mids, url] of [
    [O, [G4, G4M], "https://api.openai.com/v1"],
    [A, [CS4, CO4], "https://api.anthropic.com/v1"],
    [L, [QW], "http://127.0.0.1:11434/v1"],
  ] as Array<[string, string[], string]>) {
    const f = fauxProvider({ provider: pid, models: mids.map((id) => ({ id })) });
    f.setResponses(Array.from({ length: 64 }, () => (req: TranscriptContext) => (h[pid] ?? h.default!)(req, mids[0]!)));
    models.setProvider(f.provider);
    for (const id of mids) {
      const m = models.getModel(pid, id);
      if (m) (m as { baseUrl: string }).baseUrl = url;
    }
  }
  return models;
}

const mkT = (id: string, over: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: id, goal: "g", scope: "/ws", role: "scout", status: "ready",
  envId: "local", workspaceDir: "/ws", workerConversationId: 10, originConversationId: 2,
  originTopicId: "topic-a", runEpoch: 1, createdAt: 100, updatedAt: 100, ...over,
});
const failT = (id: string, over: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: id, goal: "g", scope: "/ws", role: "coder", status: "failed",
  envId: "local", workspaceDir: "/ws", workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1, ...over,
});
const recMeta = (root: string, now: number, over: Partial<NonNullable<TicketRecord["recovery"]>> = {}) => ({
  state: "recovering" as const, attempts: 1, startedAt: now, deadlineAt: now + 600_000, rootTicketId: root, ...over,
});
const mkState = (...tickets: TicketRecord[]): KuloDurableState => ({
  nextTicketNumber: tickets.length + 1,
  tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: {}, conversationToTicket: {}, slots: { holders: [] },
});
const recTask = mkRecTask({
  review: async () => {
    throw new Error("Unregistered");
  },
});

function ticketOps(fx: Awaited<ReturnType<typeof createHubFixture>>) {
  const { hub } = fx;
  const snap = async () => (await hub.harness.snapshot(KuloStateDoc, ctx))!;
  const tkt = async (id: string) => (await snap()).tickets[id];
  const edit = (fn: (s: KuloDurableState) => void) => hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), ctx);
  const disp = (commandId: string, extra: Record<string, unknown> = {}) =>
    hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "s", ...extra } as never, ctx);
  const closeT = (ticketId: string, commandId: string, reason = "ign") => hub.closeTicket({ ticketId, commandId, kind: "obsolete", reason });
  const idle = () => hub.rootConversation.waitForIdle(ctx);
  const entries = async () => (await hub.rootConversation.context(ctx)).entries;
  const waitTkt = (id: string, pred: (t: TicketRecord) => boolean, ms = 10_000) =>
    waitFor(async () => {
      const t = await tkt(id);
      return t && pred(t) ? t : undefined;
    }, ms);
  const setQuota = (id: string, kind: "provider_quota" | "usage_cap", detail: string) =>
    edit((s) => {
      const t = s.tickets[id]!;
      t.status = "waiting";
      t.waiting = { reason: "quota", since: Date.now(), detail };
      t.quotaPause = { kind, provider: O, modelId: G4, errorMessage: detail, pausedAt: Date.now() };
    });
  const wake = async (id: string, change?: (t: TicketRecord) => void) => {
    const tid = await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[id]!;
      change?.(t);
      return tx.createTask(recTask, { ticketId: id, startedAt: t.recovery!.startedAt }, {
        ownership: { kind: "conversation" }, conversationId: hub.rootConversation.id, background: true,
      });
    }, ctx);
    hub.harness.resume();
    return tid;
  };
  const waitTask = (tid: unknown, status: "sleeping" | "terminal") =>
    waitFor(async () => (await hub.harness.commit((tx) => tx.task(tid as never), ctx))?.state.status === status);
  const waitBoard = (id: string, pred: (t: any) => boolean) =>
    waitFor(async () => pred((await hub.getBoardSnapshot()).tickets.find((t) => t.id === id)));
  return { snap, tkt, edit, disp, closeT, idle, entries, waitTkt, setQuota, wake, waitTask, waitBoard };
}

const openRecHub = async (handlers: ScriptedHandlers, stateDir?: string) => {
  const fx = await createHubFixture({ enableLocalEnv: true, ...(stateDir ? { config: { stateDir } } : {}), ...handlers });
  return { ...fx, ...ticketOps(fx) };
};

function failOnce<T extends object, K extends keyof T>(obj: T, key: K, msg: string) {
  const orig = (obj[key] as unknown as (...a: unknown[]) => Promise<unknown>).bind(obj);
  let fail = true;
  return vi.spyOn(obj, key as never).mockImplementation((async (...a: unknown[]) => {
    if (fail) {
      fail = false;
      throw new Error(msg);
    }
    return orig(...a);
  }) as never);
}

describe("Quota, Arbiter, 6-Way Replay & Rollback", () => {
  it("classifies quota/rate_limit, enforces Arbiter precedence, classifies external quota", () => {
    for (const detail of [
      '429 {"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit"}}',
      '429 {"error":{"type":"usage_limit_reached","message":"Weekly"}}',
      '429 {"error":{"type":"GoUsageLimitError","message":"Plan"}}',
      '429 {"error":{"type":"FreeUsageLimitError","message":"Free"}}',
      "429 Monthly usage limit reached", "429 Workspace is out of budget",
      "429 You have reached your specified API usage limits.",
      '429 {"error":{"code":"1308","message":"Rate limit reached"}}',
    ]) expect(describeKuloError({ reason: "model_error", detail }).kind).toBe("quota");
    expect(describeKuloError({ reason: "model_error", detail: '429 {"error":{"type":"rate_limit_error","message":"Too many"}}' }).kind).toBe("rate_limit");

    const defM = { provider: O, modelId: G4M, thinkingLevel: "low" as const };
    const roleP = { provider: O, modelId: G4, thinkingLevel: "medium" as const };
    const esc = (runEpoch: number, provider: string, modelId: string, thinkingLevel?: "high" | "xhigh", reason = "doom_loop") => ({
      runEpoch, activatedAtTurn: 5, escalatedModel: { provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) }, reason,
    });
    const eff = (ticket: any, rolePreset: any = roleP) => effModel({ ticket, rolePreset, defaultModel: defM });

    eq(
      eff({ providerOverride: A, modelOverride: CO4, thinkingOverride: "high", runEpoch: 2, modelEscalation: esc(2, O, "o3", "xhigh") }),
      { provider: A, modelId: CO4, thinkingLevel: "high", explicitThinking: true, source: "user_override" },
    );
    eq(eff({ runEpoch: 2, modelEscalation: esc(2, A, CO4, "high") }), { provider: A, modelId: CO4, thinkingLevel: "high", explicitThinking: true, source: "escalation" });
    eq(eff({ runEpoch: 3, modelEscalation: esc(2, A, CO4, undefined, "old") }), { provider: O, modelId: G4, thinkingLevel: "medium", explicitThinking: true, source: "role_preset" });
    eq(eff({ runEpoch: 1 }, { thinkingLevel: "auto" }), { provider: O, modelId: G4M, thinkingLevel: "low", explicitThinking: false, source: "default" });

    const extT = {
      id: "T-0099", role: "client:codex:local",
      externalExecution: { binding: { kind: "codex" as const, envId: "local" }, modelId: "gpt-5-codex" },
    } as unknown as TicketRecord;
    expect(extQuota({ ticket: extT, error: "429 You have reached your specified API usage limits", now: 12345 }))
      .toMatchObject({ kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex", pausedAt: 12345 });
  });

  const baseM = { reasoning: true, input: ["text", "image"] as Array<"text" | "image">, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 16_384 };
  const vendors: Record<"openai" | "anthropic" | "google", Model<Api>> = {
    openai: { ...baseM, id: "gpt-5.4", name: "GPT", api: "openai-responses", provider: O, baseUrl: "https://api.openai.com/v1", contextWindow: 200_000 },
    anthropic: { ...baseM, id: CS4, name: "Claude", api: "anthropic-messages", provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", contextWindow: 200_000 },
    google: {
      ...baseM, id: "gemini-2.5-pro", name: "Gemini", api: "google-generative-ai", provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com", contextWindow: 1_000_000,
    },
  };
  const pairs: Array<["openai" | "anthropic" | "google", "openai" | "anthropic" | "google"]> = [
    ["openai", "anthropic"], ["openai", "google"], ["anthropic", "openai"], ["anthropic", "google"], ["google", "openai"], ["google", "anthropic"],
  ];

  it.each(pairs)("scrubs thinking/signatures and normalizes toolCallId %s -> %s", (fromK, toK) => {
    const [fm, tm] = [vendors[fromK], vendors[toK]];
    const longId = `call_${"a".repeat(80)}|item_${"b".repeat(40)}`;
    const content: AssistantMessage["content"] = [
      { type: "thinking", thinking: "PRIVATE_COT", thinkingSignature: "c2ln" },
      { type: "text", text: "Check", textSignature: "dGV4dA==" },
      { type: "toolCall", id: longId, name: "read", arguments: { path: "README.md" }, thoughtSignature: "dGhvdWdodA==" },
    ];
    const nat = fm.api === "anthropic-messages" ? {
      kuloNativeContent: {
        version: 1, provider: fm.provider, api: "anthropic-messages", model: fm.id,
        contentHash: natHash(content), blocks: [{ type: "text", text: "Check" }],
      } satisfies NativeContentEnvelope,
    } : {};
    const asst: NativeContentMessage = {
      role: "assistant", content, api: fm.api, provider: fm.provider, model: fm.id,
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: 1000, ...nat,
    };
    const msgs: Message[] = [
      { role: "user", content: "Inspect", timestamp: 900 }, asst,
      { role: "toolResult", toolCallId: longId, toolName: "read", content: [{ type: "text", text: "# Kulo" }], isError: false, timestamp: 1100 },
    ];
    const replay = prepReplay({ messages: msgs }, tm);
    expect(replay.active).toBe(false);
    replay.release();
    const out = transformMessages(msgs, tm, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64));
    const oa = out.find((m) => m.role === "assistant") as AssistantMessage;
    expect(oa.content.some((b) => b.type === "thinking")).toBe(false);
    expect(JSON.stringify(oa.content)).not.toMatch(/PRIVATE_COT|textSignature|thoughtSignature/);
    const oc = oa.content.find((b) => b.type === "toolCall");
    const or = out.find((m) => m.role === "toolResult");
    expect(oc?.type === "toolCall" ? oc.id.length : 0).toBeLessThanOrEqual(64);
    expect(or?.role === "toolResult" ? or.toolCallId : "").toBe(oc?.type === "toolCall" ? oc.id : "");
  });

  it("downgrades waiting(quota) and redacts secrets before commit", async () => {
    const sentinel = "sk-test-sentinel-rollback-9876543210";
    const st = mkState(mkT("T-0001", {
      status: "waiting",
      waiting: { reason: "quota", since: 1000, detail: `429 insufficient_quota with ${sentinel}` },
      quotaPause: { kind: "provider_quota", provider: O, modelId: G4, errorMessage: `429 ${sentinel}`, pausedAt: 1000 },
    }));
    eq(downgradeQ(st).downgradedTicketIds, ["T-0001"]);
    const dg = st.tickets["T-0001"]!;
    eq(dg.waiting?.reason, "user");
    eq(dg.quotaPause, undefined);
    expect(dg.waiting?.detail).toContain("额度暂停");
    expect(dg.waiting?.detail).not.toContain(sentinel);
    const cv = card(dg);
    eq(needsAttn(cv), true);
    eq(statusLbl(cv), "等待确认");

    const [vault, apiKey] = ["vault-super-secret-xyz987654321", "sk-test-sentinel-abcdef1234567890"];
    const fx = await createHubFixture({ enableLocalEnv: true, config: multiCfg, models: multiModels({ default: () => fauxAssistantMessage(fauxText("ok")) }) });
    const ops = ticketOps(fx);
    fx.hub.connectionManager.rememberSecrets([vault]);
    const redact = (t: string) => fx.hub.connectionManager.redact(t);
    const rawErr = `429 usage_limit_reached: key=${apiKey} vault=${vault} ${"x".repeat(400)}`;
    const secretRe = new RegExp(`${apiKey}|${vault}`);
    const san = sanQuota(rawErr, redact);
    expect(san.length).toBeLessThanOrEqual(240);
    expect(san).not.toMatch(secretRe);

    const tc = await ops.disp("cmd-sen");
    await expect(ops.edit((s) => {
      const live = s.tickets[tc.id]!;
      const pause = unansQuota({ ticket: live, unansweredReason: "model_error", unansweredDetail: rawErr, redact, now: Date.now() })!;
      expect(pause.kind).toBe("provider_quota");
      live.quotaPause = pause;
      live.waiting = { reason: "quota", since: Date.now(), detail: pause.errorMessage };
      live.runHealthStuck = { kind: "doom_loop", reason: sanQuota(`stuck ${apiKey} ${vault}`, redact), at: Date.now() };
    })).resolves.toBeUndefined();
    const stored = (await ops.tkt(tc.id))!;
    expect(stored.quotaPause?.errorMessage.length).toBeLessThanOrEqual(240);
    expect(JSON.stringify(stored)).not.toMatch(secretRe);
  });
});

describe("Hub Quota Pause, Resume-Override, Usage Cap & Stuck Escalation", () => {
  it("pauses on 429, blocks reconciler wake, dedups HTTP resume, keeps AgentDoc override", async () => {
    let [openAi, anthropic] = [0, 0];
    const fx = await createHubFixture({
      http: true, enableLocalEnv: true, config: multiCfg,
      models: multiModels({
        [O]: () => {
          openAi += 1;
          return fauxAssistantMessage(fauxText(""), {
            stopReason: "error",
            errorMessage: '429 {"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit"}}',
          });
        },
        [A]: () => {
          anthropic += 1;
          return reportTurn("ok");
        },
      }),
    });
    const ops = ticketOps(fx);
    const pDir = useTempDir("kulo-qp-");
    fs.writeFileSync(j(pDir, "app.ts"), "export const v = 1;\n");
    const proj = await fx.hub.projects.create({ commandId: "proj-q-1", name: "QProj", deviceId: fx.hub.envManager.localEnvId, workspaceDir: pDir }, ctx);
    const d = await ops.disp("cmd-q-1", { role: "developer", projectId: proj.id, workspaceMode: "staged" });
    await ops.waitTkt(d.id, (t) => t.status === "waiting" && t.waiting?.reason === "quota");
    expect(openAi).toBeGreaterThanOrEqual(1);

    await ops.edit((s) => {
      s.tickets[d.id]!.workspaceStaging = {
        mode: "staged", stagedCwd: j(fx.dir, "staged-copy"),
        stagedDiff: { hasChanges: true, added: [], modified: ["app.ts"], deleted: [], totalFiles: 1, digest: "sha256:t", truncated: false },
      };
    });
    const ps = await ops.snap();
    expect(ps.tickets[d.id]!.quotaPause).toMatchObject({ kind: "provider_quota", modelId: G4 });
    eq(ps.tickets[d.id]!.recovery, undefined);
    eq(ps.slots.holders.includes(d.id), false);
    eq(ps.slots.writeHolders?.includes(d.id), true);

    const before = openAi;
    let steers = 0;
    const probe = new TicketReconciler({
      harness: fx.hub.harness, envManager: fx.hub.envManager, projects: fx.hub.projects,
      connectionManager: fx.hub.connectionManager, usageCaps: fx.hub.usageCaps,
      runtimeGates: {
        isClosed: () => false, isRecovering: () => false, isHandoverBarrierActive: () => false,
        resumeIfNotRecovering: noop, broadcastTickets: anoop, recordTicketOutwardAction: anoop,
      },
      ports: {
        watchdog: { untrack: noop }, computer: { buildTicketSessionCleanupTasks: () => [] }, hostActions: { relayRequest: anoop },
        connectionsBridge: { resumeConnectionDecision: anoop }, stagedApply: { discardTicketStagedWorkspace: async () => false },
        mediaJobs: () => fx.hub.mediaJobs, workerTicketTask: {} as never, notifyInlineWaiters: noop, ensureTopicWatchedByConversation: anoop, broadcastProjects: anoop,
        steerTicket: async () => {
          steers += 1;
          throw new Error("must not auto-wake");
        },
      },
    });
    await ops.edit((s) => {
      s.tickets[d.id]!.wakePending = true;
    });
    await probe.queueWaitReconcile();
    await probe.queueEnvReconcile();
    await probe.resumeWaitingTicket(d.id, ctx);
    eq(steers, 0);
    eq(openAi, before);
    await ops.edit((s) => {
      s.tickets[d.id]!.wakePending = undefined;
    });

    const rPath = `/api/tickets/${encodeURIComponent(d.id)}/resume-override`;
    const b1 = { commandId: "res-1", provider: A, modelId: CS4, thinkingLevel: "high" };
    const [r1, r2] = await Promise.all([fx.api!.post<any>(rPath, b1), fx.api!.post<any>(rPath, b1)]);
    eq(r1.status, 200);
    eq(r2.status, 200);
    eq([r1.data.resumed, r2.data.resumed].filter(Boolean).length, 1);

    const done = await ops.waitTkt(d.id, (t) => t.status === "ready");
    expect(done).toMatchObject({ runEpoch: 2, providerOverride: A, modelOverride: CS4, thinkingOverride: "high" });
    eq(done.quotaPause, undefined);
    eq(anthropic >= 1, true);

    const wCid = done.workerConversationId as ConversationId;
    const wModel = async () => (await fx.hub.harness.snapshot(AgentDoc, wCid, ctx))?.model;
    eq(await wModel(), { provider: A, modelId: CS4 });
    const cur = fx.hub.getSettingsView();
    await fx.hub.updateSettingsBlock("model", cur.blocks.model.revision, { ...cur.blocks.model.value, defaultModel: G4M }, ctx);
    eq(await wModel(), { provider: A, modelId: CS4 });

    await ops.setQuota(d.id, "provider_quota", "Monthly limit");
    const b2 = { provider: A, modelId: CO4 };
    const [n1, n2] = await Promise.all([fx.api!.post<any>(rPath, b2), fx.api!.post<any>(rPath, b2)]);
    expect([n1.data.resumed, n2.data.resumed].filter(Boolean)).toHaveLength(1);
    expect((await ops.waitTkt(d.id, (t) => t.status === "ready")).runEpoch).toBe(3);
  });

  it("pauses external ACP, enforces usage_cap/project rev, and supports stuck escalation", async () => {
    let strong = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true, config: multiCfg,
      models: multiModels({
        [L]: () => reportTurn("local ok"),
        [O]: () => toolTurn("kulo_report", { state: "blocked", summary: "need strong", question: "upgrade?" }),
        [A]: () => {
          strong += 1;
          return reportTurn("strong ok");
        },
        default: () => fauxAssistantMessage(fauxText("ok")),
      }),
    });
    const ops = ticketOps(fx);
    const localId = fx.hub.envManager.localEnvId;
    const resOv = (id: string, body: Parameters<typeof fx.hub.resumeTicketWithOverride>[1]) => fx.hub.resumeTicketWithOverride(id, body, ctx);

    const clientId = `codex:${localId}`;
    const extReqs: ExternalAgentRequest[] = [];
    let [attempt, lastEpoch] = [0, 1];
    const stagedDiff = { hasChanges: true, added: ["new.ts"], modified: [], deleted: [], totalFiles: 1, digest: "sha256:e", truncated: false };
    fx.hub.envManager.requestExternalAgent = (async (_e: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
      extReqs.push(req);
      const base = { taskId: "T-0001", kind: "codex" as const, sessionId: "s-1", events: [], permissions: [], startedAt: Date.now(), updatedAt: Date.now() };
      const stagedCwd = j(fx.dir, "ext-staged");
      if (req.operation === "run") {
        attempt += 1;
        lastEpoch = req.runEpoch;
        return {
          type: "run",
          run: { ...base, id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, state: "running", text: "", nextSequence: 1, stagedCwd, stagedDiff, quiescent: false },
        };
      }
      if (req.operation === "inspect") {
        const first = attempt === 1;
        return {
          type: "run",
          run: {
            ...base, id: req.runId, runEpoch: lastEpoch, state: first ? "failed" : "completed", text: first ? "" : "Done",
            ...(first ? { error: '429 {"error":{"code":"1308","message":"Weekly limit"}}' } : {}),
            nextSequence: 2, stagedCwd, stagedDiff, quiescent: true,
          },
        };
      }
      return {
        type: "run",
        run: { ...base, id: "runId" in req ? req.runId : "closed", runEpoch: attempt, state: "cancelled", text: "", nextSequence: 2, quiescent: true } as ExternalAgentRun,
      };
    }) as typeof fx.hub.envManager.requestExternalAgent;

    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSettingsDoc);
      doc.externalClients = {
        ...(doc.externalClients ?? {}),
        [clientId]: {
          id: clientId, kind: "codex", envId: localId, verifiedAt: Date.now(), updatedAt: Date.now(),
          models: [
            { id: "gpt-5-codex", name: "Codex", efforts: ["low", "high"], effortCapability: "supported" },
            { id: "gpt-5-codex-mini", name: "Mini", efforts: [], effortCapability: "unsupported" },
          ],
        },
      };
    }, ctx);
    const sv = fx.hub.getSettingsView();
    await fx.hub.updateSettingsBlock("roles", sv.blocks.roles.revision, {
      ...sv.blocks.roles.value,
      codex_dev: {
        id: "codex_dev", label: "Codex", whenToUse: "code", prompt: "code", enabled: true,
        modelId: "gpt-5-codex", externalClientId: clientId, external: { kind: "codex", envId: localId, verifiedAt: Date.now() },
      },
    }, ctx);

    const extC = await ops.disp("cmd-ext-q", { role: "codex_dev" });
    const extP = await ops.waitTkt(extC.id, (t) => t.waiting?.reason === "quota");
    eq(extP.quotaPause?.kind, "external_quota");
    eq(extP.recovery, undefined);
    eq(extP.externalExecution?.stagedDiff?.hasChanges, true);

    await expect(resOv(extC.id, { provider: O, modelId: G4 })).rejects.toMatchObject({ status: 409, code: "cross_engine_resume_denied" });
    expect((await resOv(extC.id, { commandId: "ext-res-1", modelId: "gpt-5-codex-mini" })).resumed).toBe(true);
    const extD = await ops.waitTkt(extC.id, (t) => t.status === "ready");
    eq(extD.modelOverride, "gpt-5-codex-mini");
    eq(extD.externalExecution?.modelId, "gpt-5-codex-mini");
    expect(extReqs.filter((r): r is Extract<ExternalAgentRequest, { operation: "run" }> => r.operation === "run")[1]?.modelId).toBe("gpt-5-codex-mini");

    const setCap = (dailyTokenLimit: number) => fx.hub.usageCaps.updateConfig(fx.hub.usageCaps.snapshot().revision, {
      enabled: true, dailyTokenLimit, weeklyTokenLimit: null, dailyCostUsdLimit: null, weeklyCostUsdLimit: null, scope: "all_background",
    });
    await setCap(100);
    fx.hub.usageCaps.recordUsage({ baseUrl: "https://api.openai.com/v1", provider: O, id: G4 }, { input: 80, output: 50, totalTokens: 130 });
    expect(fx.hub.usageCaps.snapshot().capped).toBe(true);

    const proj = await fx.hub.projects.create({ commandId: "proj-cap", name: "Cap", deviceId: localId, workspaceDir: useTempDir("kulo-cap-") }, ctx);
    const capC = await ops.disp("cmd-cap", { role: "scout", projectId: proj.id });
    await ops.waitTkt(capC.id, (t) => t.status === "waiting");
    await ops.setQuota(capC.id, "usage_cap", "cap");

    await expect(resOv(capC.id, { provider: A, modelId: CS4 })).rejects.toMatchObject({ status: 403, code: "usage_cap_bypass_denied" });
    const bump = (d: number) => fx.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects[proj.id]!.revision += d;
    }, ctx);
    await bump(1);
    await expect(resOv(capC.id, { provider: L, modelId: QW })).rejects.toMatchObject({ status: 409, code: "project_revision_changed" });
    await bump(-1);

    expect((await resOv(capC.id, { commandId: "res-loc", provider: L, modelId: QW })).resumed).toBe(true);
    await ops.waitTkt(capC.id, (t) => t.status === "ready");
    await ops.setQuota(capC.id, "usage_cap", "cap");
    await setCap(1_000_000);
    expect((await resOv(capC.id, { commandId: "res-rel", provider: A, modelId: CS4 })).resumed).toBe(true);
    await ops.waitTkt(capC.id, (t) => t.status === "ready");

    const stuckC = await ops.disp("cmd-stuck", { role: "scout" });
    await ops.waitTkt(stuckC.id, (t) => t.status === "waiting");
    await ops.edit((s) => {
      s.tickets[stuckC.id]!.runHealthStuck = { kind: "doom_loop", reason: "stuck", detectedAt: Date.now() };
    });
    expect((await resOv(stuckC.id, { commandId: "esc-1", provider: A, modelId: CO4 })).resumed).toBe(true);
    const stuckD = await ops.waitTkt(stuckC.id, (t) => t.status === "ready");
    expect(stuckD).toMatchObject({ providerOverride: A, modelOverride: CO4 });
    eq(stuckD.runHealthStuck, undefined);
    eq(strong >= 1, true);
  });
});

describe("Ticket Control Invariants & Topic Delete Cleanup", () => {
  it("recovers stop tail failures, stops parent/child/self-ref, runs steer reconcile async", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true, orchestrator: "ok", worker: "ok" });
    const ops = ticketOps(fx);

    const tail = await ops.disp("tail-1", { executeAt: FUTURE_ISO() });
    const dOpts = [{ id: "go", label: "Go" }, { id: "halt", label: "Stop", action: "stop" as const }];
    const built = buildDec({ title: "Tail", question: "Proceed?", options: dOpts });
    const pay = { ticketId: tail.id, runEpoch: tail.runEpoch, question: "Proceed?", options: dOpts };
    const ens = await fx.hub.actionConfirmations.ensurePendingCard({
      conversationId: Number(fx.hub.rootConversation.id), topicId: "root", kind: "ticket_decision",
      fingerprint: decFp(pay), payload: { kind: "ticket_decision", ...pay }, cardInput: built.input, logicalIds: built.logicalIds,
    });
    await ops.edit((s) => {
      const t = s.tickets[tail.id]!;
      t.schedule = undefined;
      t.status = "waiting";
      t.waiting = { reason: "user", since: Date.now(), detail: "Proceed?", cardId: ens.card.cardId, requestId: ens.confirmation.id };
    });
    failOnce(fx.hub.actionConfirmations, "settlePendingForTicket", "Simulated tail fail");
    failOnce(fx.hub.uiCards, "settle", "Simulated UI fail");

    const intent = delIntent({ type: "ticket.stop", ticketId: tail.id, commandId: "cmd-stop-tail", reason: "Tail" });
    await expect(fx.hub.stopTicket(tail.id, "Tail", ctx, "cmd-stop-tail", undefined, intent)).rejects.toThrow(/Simulated/);
    const after1 = (await ops.tkt(tail.id))!;
    const confStatus = async () => (await fx.hub.harness.snapshot(ActionConfirmationsDoc, ctx))?.byId?.[ens.confirmation.id]?.status;
    const uiStatus = async () => (await fx.hub.harness.snapshot(UiCardsDoc, ctx))?.cards?.[ens.card.cardId]?.status;
    expect(after1.status).toBe("stopped");
    expect((await fx.hub.harness.snapshot(DeliveryReceiptDoc, intent!.key, ctx))?.phase).toBe("complete");
    eq(await confStatus(), "pending");
    eq(await uiStatus(), "ready");

    const repl = await fx.hub.stopTicket(tail.id, "Tail", ctx, "cmd-stop-tail", undefined, intent);
    eq(repl.status, "stopped");
    eq((await ops.tkt(tail.id))?.runEpoch, after1.runEpoch);
    eq(await confStatus(), "denied");
    eq(await uiStatus(), "cancelled");

    const [parent, child, selfRef] = await Promise.all(["p-1", "c-1", "s-1"].map((id) => ops.disp(id, { executeAt: FUTURE_ISO() })));
    await ops.edit((s) => {
      s.tickets[child!.id]!.parentTicketId = parent!.id;
      s.tickets[selfRef!.id]!.parentTicketId = selfRef!.id;
      for (const c of [parent!, child!, selfRef!]) s.tickets[c.id]!.schedule = undefined;
    });
    const stops = await Promise.all([fx.hub.stopTicket(parent!.id, "s", ctx, "sp"), fx.hub.stopTicket(child!.id, "s", ctx, "sc"), fx.hub.stopTicket(selfRef!.id, "s", ctx, "ss")]);
    for (const st of stops) eq([st.status, Boolean(st.cleanupPending)], ["stopped", false]);

    const rec = await ops.disp("rec-1", { executeAt: FUTURE_ISO() });
    const origRel = fx.hub.envManager.releaseWorkerExecutionEnv.bind(fx.hub.envManager);
    const [entered, allow] = [gate(), gate()];
    vi.spyOn(fx.hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async (...a) => {
      entered.resolve();
      await allow.promise;
      return origRel(...a);
    });
    const act = (await ops.tkt(rec.id))?.activeTaskId;
    if (act !== undefined) await fx.hub.harness.abortTask(act as never, ctx);
    await ops.edit((s) => {
      const t = s.tickets[rec.id]!;
      t.schedule = t.waiting = t.wakePending = t.activeTaskId = undefined;
      t.status = "ready";
      t.cleanupPending = true;
      s.slots.holders = s.slots.holders.filter((id) => id !== rec.id);
    });
    expect(await fx.hub.steerTicket({ ticketId: rec.id, commandId: "steer-rec", text: "Go" })).toMatchObject({ status: "waiting", cleanupPending: true });
    await entered.promise;
    allow.resolve();
    await ops.waitTkt(rec.id, (t) => t.cleanupPending === false && t.status !== "waiting", 5_000);
  });

  it("closes settled topic tickets on deleteTopic, keeps active/staged guards, supports stopTasks", async () => {
    const emptyDiff = { hasChanges: false, files: [], added: 0, modified: 0, deleted: 0, binaryCount: 0, truncated: false };
    const st = mkState(
      mkT("T-0001", {
        originTopicId: "topic-del", waiting: { reason: "env", since: 50, summary: "stale" }, activeTaskId: "task-stale",
        resumePrompt: "stale", resumeAttachmentIds: ["att-1"], wakePending: true,
        schedule: { kind: "cron", expr: "0 9 * * *", nextRunAt: 99999 }, recovery: recMeta("T-0001", 50, { deadlineAt: 500 }),
        workspaceStaging: { mode: "staged", targetDir: "/ws", stagedCwd: "/tmp/s1", stagedDiff: emptyDiff },
      }),
      mkT("T-0002", { status: "failed", originTopicId: "topic-keep", recovery: recMeta("T-0001", 50, { deadlineAt: 500 }) }),
      mkT("T-0003", { status: "stopped", originTopicId: undefined, originConversationId: 42 }),
      mkT("T-0004", { status: "stopped", originTopicId: "topic-del", cleanupPending: true }),
      mkT("T-0005", {
        originTopicId: "topic-del",
        workspaceStaging: {
          mode: "staged", targetDir: "/ws", stagedCwd: "/tmp/s2",
          stagedDiff: { ...emptyDiff, hasChanges: true, files: [{ path: "a.ts", kind: "modified" }], modified: 1 },
        },
      }),
      mkT("T-0006", { originTopicId: "topic-other" }),
    );
    st.slots.writeHolders = ["T-0001", "T-0004"];

    const res = closeDel(st, "topic-del", 500, 42);
    eq(res.closedCount, 2);
    eq(res.stagedToDiscard.map((t) => t.id), ["T-0001"]);
    expect(st.tickets["T-0001"]).toMatchObject({
      status: "closed", updatedAt: 500, closure: { kind: "obsolete", reason: "会话已删除", at: 500 },
      waiting: undefined, activeTaskId: undefined, resumePrompt: undefined, schedule: { nextRunAt: null }, workspaceStaging: { discardedAt: 500 },
    });
    expect(st.tickets["T-0002"]).toMatchObject({ status: "failed", autoRecoverySuppressed: true, recovery: undefined });
    eq(st.tickets["T-0003"]?.status, "closed");
    eq(st.tickets["T-0005"]?.status, "ready");
    eq(st.tickets["T-0006"]?.status, "ready");
    expect(st.tickets["T-0004"]).toMatchObject({ status: "stopped", cleanupPending: true });
    eq(st.slots.writeHolders, ["T-0004", "T-0005"]);

    const fx = await createHubFixture({ enableLocalEnv: true });
    const ops = ticketOps(fx);
    const [tDel, tArc] = [await fx.hub.createTopic("Del", ctx), await fx.hub.createTopic("Arc", ctx)];
    await ops.edit((s) => {
      s.tickets["T-0001"] = mkT("T-0001", { completedAt: Date.now(), originTopicId: tDel.id, originConversationId: tDel.conversationId });
      s.tickets["T-0002"] = mkT("T-0002", { completedAt: Date.now(), originTopicId: tArc.id, originConversationId: tArc.conversationId });
    });
    await fx.hub.patchTopic(tArc.id, { archived: true }, ctx);
    expect((await ops.tkt("T-0002"))?.status).toBe("ready");

    let broadcast: TicketCardView[] | undefined;
    registerCleanup(fx.hub.subscribe({
      onTickets: (tickets) => {
        broadcast = tickets;
      },
    }));
    await fx.hub.deleteTopic(tDel.id, ctx);
    expect(await ops.tkt("T-0001")).toMatchObject({ status: "closed", closure: { kind: "obsolete", reason: "会话已删除" } });
    expect((await ops.tkt("T-0002"))?.status).toBe("ready");
    const vis = visCards(broadcast!, Date.now(), 3).map((t) => t.id);
    eq(vis.includes("T-0001"), false);
    eq(vis.includes("T-0002"), true);

    const tAct = await fx.hub.createTopic("Act", ctx);
    const oDesc = fx.hub.envManager.getEnvDescriptor.bind(fx.hub.envManager);
    const off = vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = oDesc(id);
      return v && id === "local" ? { ...v, online: false } : v;
    });
    const actC = await ops.disp("del-stop", { envId: "local", originConversationId: tAct.conversationId });
    await ops.waitTkt(actC.id, (t) => t.status === "waiting" && t.activeTaskId === undefined, 5_000);
    off.mockRestore();

    await expect(fx.hub.deleteTopic(tAct.id, ctx)).rejects.toMatchObject({ code: "topic_tasks_running" });
    await fx.hub.deleteTopic(tAct.id, ctx, { stopTasks: true });
    expect(await ops.tkt(actC.id)).toMatchObject({ status: "closed", cleanupPending: false, closure: { kind: "obsolete", reason: "会话已删除" } });
    expect(visCards(broadcast!, Date.now(), 3).map((t) => t.id)).not.toContain(actC.id);
  });
});

describe("Failure Recovery Lineage & Durable Automatic Recovery", () => {
  it("enforces lineage closure, guards, cycle safety, voice isolation, recheck, and control task", async () => {
    const entries = [
      { kind: WorkerRecoveryEntry.kind, id: 1, data: {} }, { kind: VoiceTranscriptEntry.kind, id: 2, data: { role: "user" } },
      { kind: "pi.assistant", id: 3, data: {} }, { kind: "kulo.voice.delegation", id: 4, data: {} }, { kind: "pi.assistant", id: 5, data: {} },
    ];
    const contributions = [
      [{ role: "user", content: "hidden" }], [{ role: "user", content: "[KULO_VOICE_CONTEXT: 用户在通话中说]\n新请求" }],
      [{ role: "assistant", content: "[RECOVERY_OK]" }], [{ role: "user", content: "委派" }], [{ role: "assistant", content: "已处理" }],
    ];
    eq(voiceHistory({ entries, contributions } as never, (t) => t), [{ role: "user", text: "新请求" }, { role: "assistant", text: "已处理" }]);
    const liveDoc = { "pi.live": { run: {}, generation: { message: { content: [{ type: "text", text: "已处理" }] } } } };
    expect(extLive({ entries, docs: liveDoc } as never).streamingText).toBe("已处理");

    const a = failT("A");
    beginRec(a, 100);
    const b = failT("B", { supersedes: ["A"], recovery: { ...a.recovery! } });
    const c = failT("C", { status: "running", supersedes: ["B"] });
    const s = mkState(a, b, c);
    resSup(s, c, 200);
    eq(a.status, "failed");
    eq(b.status, "failed");
    eq(recLeaf(s, a).id, "C");
    c.status = "ready";
    resSup(s, c, 300);
    expect(a).toMatchObject({ status: "closed", closure: { replacementTicketId: "C" } });
    eq(a.recovery, undefined);
    eq(b.status, "closed");

    const gT = failT("A");
    const rec = beginRec(gT, 100);
    rec.attempts = 1;
    const gs = mkState(gT);
    const guard = { ticketId: "A", rootTicketId: "A", startedAt: 100, attempt: 1, runEpoch: 1 };
    expect(() => recGuard(gs, guard)).not.toThrow();
    for (const [runEpoch, attempts, status] of [[2, 1, "failed"], [1, 2, "failed"], [1, 1, "closed"]] as const) {
      gT.runEpoch = runEpoch;
      rec.attempts = attempts;
      gT.status = status;
      expect(() => recGuard(gs, guard)).toThrow("过期");
    }

    const other = failT("A", { originTopicId: "other", supersedes: ["B"] });
    const cyc = failT("B", { status: "ready", supersedes: ["A"] });
    resSup(mkState(other, cyc), cyc, 200);
    expect(other.status).toBe("failed");

    const fx = await openRecHub({ fallback: "ready" });
    const spoken = vi.spyOn(fx.hub.voiceCalls, "taskUpdated");
    const mkFail = (id: string) => failT(id, {
      originTopicId: "root",
      latestReport: { state: "failed", summary: id, at: 1 },
      recovery: { state: "exhausted", startedAt: 1, attempts: 2, deadlineAt: 2 },
    });
    await fx.edit((st) => {
      st.tickets.old = mkFail("old");
      st.tickets.original = mkFail("original");
      st.tickets.replacement = failT("replacement", { originTopicId: "root", status: "blocked", supersedes: ["original"] });
    });
    fx.hub.getCurrentTicketBoard();
    expect(spoken.mock.calls.map((x) => x[1])).toContain("old");
    expect(spoken.mock.calls.map((x) => x[1])).not.toContain("original");
    spoken.mockClear();
    await fx.edit((st) => {
      delete st.tickets.replacement;
    });
    fx.hub.getCurrentTicketBoard();
    eq(spoken.mock.calls.map((x) => x[1]), ["original"]);

    const errSpy = vi.spyOn(console, "error").mockImplementation(noop);
    const changed = vi.fn(anoop);
    const broken = mkRecTask({
      review: async () => {
        throw new Error("控制失败");
      },
      onChanged: changed,
    });
    const reg = createRegistry();
    reg.install(defineExtension({ name: "rec-ctrl", tasks: [broken] }));
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, ctx);
    registerCleanup(() => h.close(ctx));
    const root = await h.root(ctx);
    const now = Date.now();
    const tid = await root.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets.A = failT("A", { recovery: recMeta("A", now, { deadlineAt: now - 1 }) });
      return tx.createTask(broken, { ticketId: "A", startedAt: now }, { ownership: { kind: "conversation" }, background: true });
    }, ctx);
    h.resume();
    await waitFor(async () => (await h.commit((tx) => tx.task(tid), ctx))?.state.status === "terminal");
    expect((await h.snapshot(KuloStateDoc, ctx))!.tickets.A?.recovery).toMatchObject({ state: "exhausted", attempts: 2, lastError: "控制失败" });
    eq(changed.mock.calls.length, 1);
    eq(errSpy.mock.calls.length, 1);
  });

  it("handles silent steer, replacement, old-stop race guard, and blocked budget end", async () => {
    const runRec = async (opts: {
      orchTool: () => ReturnType<typeof toolTurn>; orchDone?: string; w1?: string;
      w2: () => Promise<ReturnType<typeof toolTurn>> | ReturnType<typeof toolTurn>;
    }) => {
      let [r, acted] = [0, false];
      return openRecHub({
        orchestrator: () => {
          if (!acted) {
            acted = true;
            return opts.orchTool();
          }
          return opts.orchDone ?? "[RECOVERY_OK]";
        },
        worker: () => (++r === 1 ? toolTurn("kulo_report", { state: "failed", summary: opts.w1 ?? "f" }) : opts.w2()),
      });
    };

    let [r1, revIn, autoStop, uStop, uSent] = [0, false, false, false, false];
    const g1 = gate();
    const fx1 = await openRecHub({
      orchestrator: async () => {
        if (uStop && !uSent) {
          uSent = true;
          return toolTurn("kulo_stop", { ticket_id: "T-0001", reason: "user" });
        }
        if (!autoStop) {
          revIn = true;
          await g1.promise;
          autoStop = true;
          return toolTurn("kulo_stop", { ticket_id: "T-0001", reason: "old" });
        }
        return uStop ? "stopped" : "[RECOVERY_OK]";
      },
      worker: () => toolTurn("kulo_report", { state: ++r1 === 1 ? "failed" : "ready", summary: r1 === 1 ? "f" : "ok" }),
    });
    await fx1.disp("old-stop");
    await waitFor(() => revIn);
    await fx1.hub.retryTicket("T-0001");
    await fx1.waitBoard("T-0001", (t) => t?.status === "ready");
    g1.resolve();
    await fx1.idle();
    expect((await fx1.tkt("T-0001"))?.status).toBe("ready");
    const stopErrs = (await fx1.entries()).filter(ToolResultEntry.is).map((e) => e.model?.[0])
      .filter((m) => m?.role === "toolResult" && m.toolName === "kulo_stop" && m.isError);
    expect(JSON.stringify(stopErrs)).toContain("自动恢复回合不能自行停止任务");
    uStop = true;
    await (await fx1.hub.sendUserMessage("停止", { requestId: "explicit-stop" })).wait(ctx);
    expect((await fx1.tkt("T-0001"))?.status).toBe("stopped");

    const fx2 = await runRec({
      w1: "first-fail", orchTool: () => toolTurn("kulo_steer", { command_id: "auto-rec", ticket_id: "T-0001", text: "retry" }),
      w2: () => toolTurn("kulo_report", { state: "ready", summary: "ok" }),
    });
    const sp2 = vi.spyOn(fx2.hub.voiceCalls, "taskUpdated");
    const d2 = await fx2.disp("rec-steer");
    await fx2.waitBoard(d2.id, (t) => t?.status === "ready");
    const t2 = await fx2.tkt(d2.id);
    expect(t2).toMatchObject({ status: "ready", runEpoch: 2 });
    expect(t2?.recovery).toBeUndefined();
    const e2 = await fx2.entries();
    expect(e2.filter(WorkerRecoveryEntry.is)).toHaveLength(1);
    expect(extDisp(e2).some((i) => i.text.includes("[RECOVERY_OK]") || i.text.includes("first-fail"))).toBe(false);
    eq(extLive({
      entries: [e2.find(WorkerRecoveryEntry.is)!],
      docs: {
        "pi.live": {
          run: {}, runFailure: { reason: "model_error", detail: "e" },
          generation: { message: { content: [{ type: "text", text: "[REC" }] } },
          tools: [{ callId: "rec", name: "kulo_inspect", status: "running" }],
        },
        "pi.inbox": { items: [{ content: "q" }] },
      },
    } as never), { busy: true, activeTools: [], queuedCount: 1 });
    expect(voiceHistory(await fx2.hub.rootConversation.context(ctx), (t) => t).some((i) => i.text.includes("[RECOVERY_OK]"))).toBe(false);
    expect(sp2.mock.calls.some((c) => c[3] === "failed")).toBe(false);

    const g3 = gate();
    const altTool = (cmd: string) => () => toolTurn("kulo_dispatch", {
      command_id: cmd, title: "Alt", goal: "g", scope: "s", env_id: "local",
      supersedes: [{ ticket_id: "T-0001", reason: "alt" }],
    });
    const fx3 = await runRec({
      orchTool: altTool("rep-3"),
      w2: async () => {
        await g3.promise;
        return toolTurn("kulo_report", { state: "ready", summary: "ok" });
      },
    });
    await fx3.disp("orig-3");
    await fx3.waitBoard("T-0002", (t) => t?.status === "running");
    expect((await fx3.tkt("T-0001"))?.status).toBe("failed");
    g3.resolve();
    await fx3.waitBoard("T-0001", (t) => t?.status === "closed");
    expect((await fx3.tkt("T-0001"))?.closure?.replacementTicketId).toBe("T-0002");

    const fx4 = await runRec({
      orchTool: altTool("rep-4"), orchDone: "authorize backup?",
      w2: () => toolTurn("kulo_report", { state: "blocked", summary: "auth", question: "authorize backup?" }),
    });
    const sp4 = vi.spyOn(fx4.hub.voiceCalls, "taskUpdated");
    await fx4.disp("orig-4");
    await fx4.waitBoard("T-0002", (t) => t?.waiting?.reason === "coordinator");
    await waitFor(async () => (await fx4.entries()).filter(WorkerRelayEntry.is).some((e) => e.data.state === "blocked"));
    await fx4.idle();
    await fx4.waitTask(await fx4.wake("T-0001"), "terminal");
    eq((await fx4.tkt("T-0001"))?.recovery?.state, "exhausted");
    eq(sp4.mock.calls.some((c) => c[3] === "failed"), false);
  });

  it("exhausts all 6 waiting states, keeps running past deadline, retires ancestors, persists", async () => {
    let [notifs, reply] = [0, "still waiting"];
    const fx = await openRecHub({
      fallback: () => {
        notifs += 1;
        return reply;
      },
    });
    const waitCases = [
      { status: "queued" as const, waiting: undefined, label: "排队" },
      { status: "waiting" as const, waiting: { reason: "env" as const, since: 1, detail: "设备离线" }, label: "等待设备" },
      { status: "waiting" as const, waiting: { reason: "time" as const, since: 1, until: Date.now() + 3_600_000, detail: "未到时间" }, label: "等待约定时间" },
      { status: "waiting" as const, waiting: { reason: "external" as const, since: 1, detail: "外部未返回" }, label: "等待外部结果" },
      { status: "waiting" as const, waiting: { reason: "project" as const, since: 1, detail: "项目不可用" }, label: "等待项目可用" },
      { status: "waiting" as const, waiting: { reason: "connection" as const, since: 1, detail: "授权未完成" }, label: "等待连接授权" },
    ];
    for (const [i, c] of waitCases.entries()) {
      const [aid, bid, now] = [`WA${i}`, `WB${i}`, Date.now()];
      const beforeR = (await fx.entries()).filter(WorkerRelayEntry.is).length;
      const beforeN = notifs;
      await fx.edit((s) => {
        const r = recMeta(aid, now);
        s.tickets[aid] = failT(aid, { recovery: r });
        s.tickets[bid] = failT(bid, { supersedes: [aid], status: c.status, ...(c.waiting ? { waiting: c.waiting } : {}), recovery: { ...r }, envId: "offline-dev" });
      });
      await fx.waitTask(await fx.wake(aid), "sleeping");
      await fx.wake(aid, (t) => {
        t.recovery!.deadlineAt = Date.now() - 1;
      });
      await fx.waitBoard(aid, (t) => t?.recovery?.state === "exhausted");
      await fx.idle();
      const tb = await fx.tkt(bid);
      expect(tb).toMatchObject({ status: c.status, recovery: { state: "exhausted" } });
      eq(tb?.waiting, c.waiting);
      const added = (await fx.entries()).filter(WorkerRelayEntry.is).slice(beforeR);
      expect(added).toHaveLength(1);
      expect(added[0]?.data.summary).toContain(c.label);
      if (c.waiting) expect(added[0]?.data.summary).toContain(c.waiting.detail);
      expect(notifs - beforeN).toBe(1);
    }

    reply = "[RECOVERY_OK]";
    const now = Date.now();
    for (const act of ["running", "pausing"] as const) {
      const [rid, rep] = [`ACT_${act}`, `REP_${act}`];
      await fx.edit((s) => {
        const r = recMeta(rid, now, { deadlineAt: now - 1 });
        s.tickets[rid] = failT(rid, { recovery: r });
        s.tickets[rep] = failT(rep, { status: act, supersedes: [rid], recovery: { ...r } });
      });
      await fx.waitTask(await fx.wake(rid), "sleeping");
      expect((await fx.tkt(rep))?.status).toBe(act);
    }

    await fx.edit((s) => {
      s.tickets.DELAY = failT("DELAY", { recovery: recMeta("DELAY", now, { attempts: 0 }) });
    });
    await fx.wake("DELAY");
    await fx.waitBoard("DELAY", (t) => t?.recovery?.attempts === 1);
    await fx.idle();
    await fx.wake("DELAY", (t) => {
      t.recovery!.nextAttemptAt = Date.now() - 1;
    });
    await fx.waitBoard("DELAY", (t) => t?.recovery?.attempts === 2);
    await fx.idle();
    expect((await fx.tkt("DELAY"))!.recovery?.notifiedAt).toBeUndefined();
    await fx.wake("DELAY", (t) => {
      t.recovery!.deadlineAt = Date.now() - 1;
    });
    await fx.waitBoard("DELAY", (t) => Boolean(t?.recovery?.notifiedAt));
    await fx.closeT("DELAY", "ign:D");
    await expect(fx.hub.retryTicket("DELAY")).rejects.toThrow("stopped or closed");

    const rec = recMeta("LA", now);
    await fx.edit((s) => {
      const r2 = recMeta("R1", now);
      Object.assign(s.tickets, {
        LA: failT("LA", { originTopicId: "root", recovery: { ...rec } }),
        LB: failT("LB", { originTopicId: "root", supersedes: ["LA"], recovery: { ...rec } }),
        LC: failT("LC", { originTopicId: "root", supersedes: ["LB"], recovery: { ...rec, state: "exhausted" } }),
        OTHER: failT("OTHER", { originTopicId: "other-topic", recovery: recMeta("OTHER", now) }),
        R1: failT("R1", { originTopicId: "root", recovery: { ...r2 } }),
        R2: failT("R2", { originTopicId: "root", supersedes: ["R1"], recovery: { ...r2 } }),
        R3: failT("R3", { originTopicId: "root", status: "running", supersedes: ["R2"], recovery: { ...r2 } }),
        BR: failT("BR", { originTopicId: "root" }),
        B1: failT("B1", { originTopicId: "root", supersedes: ["BR"] }),
        B2: failT("B2", { originTopicId: "root", status: "running", supersedes: ["BR"] }),
      });
    });
    eq(card((await fx.tkt("LC"))!).supersedes, ["LB"]);
    await fx.closeT("LC", "ign:LC");
    const ac = (await fx.snap()).tickets;
    eq(ac.LA?.status, "closed");
    eq(ac.LB?.status, "closed");
    eq(ac.LC?.status, "closed");
    expect(ac.OTHER).toMatchObject({ status: "failed", recovery: { state: "recovering" } });

    await fx.hub.stopTicket("R3", "arc", ctx, "stop:R3");
    const as = (await fx.snap()).tickets;
    eq(as.R1?.autoRecoverySuppressed, true);
    eq(as.R2?.recovery, undefined);
    await fx.closeT("R3", "arc:R3", "arc");
    const aa = (await fx.snap()).tickets;
    eq(aa.R1?.status, "closed");
    eq(aa.R2?.status, "closed");
    eq(aa.R3?.status, "closed");

    await fx.closeT("B1", "cls:B1");
    const ab = (await fx.snap()).tickets;
    eq(ab.BR?.status, "failed");
    eq(ab.B2?.status, "running");

    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const fxR = await openRecHub({ fallback: "[RECOVERY_OK]" });
    const rNow = Date.now();
    await fxR.edit((s) => {
      const qRec = recMeta("QA", rNow);
      Object.assign(s.tickets, {
        QA: failT("QA", { recovery: qRec }), QB: failT("QB", { status: "queued", supersedes: ["QA"], recovery: { ...qRec } }),
        IA: failT("IA"), IB: failT("IB", { supersedes: ["IA"], createdAt: 2, recovery: recMeta("IB", rNow, { attempts: 2 }) }),
        IC: failT("IC"), ID: failT("ID", { supersedes: ["IC"], status: "ready", createdAt: 3 }),
        IE: failT("IE"), IF: failT("IF", { supersedes: ["IE"], createdAt: 4 }),
      });
    });
    await fxR.waitTask(await fxR.wake("QA"), "sleeping");
    await fxR.close();
    offset = 600_001;
    const reopened = await openRecHub({ fallback: "[RECOVERY_OK]" }, fxR.stateDir);
    await reopened.waitBoard("QA", (t) => t?.recovery?.state === "exhausted");
    await reopened.waitBoard("IF", (t) => Boolean(t?.recovery?.attempts));
    const rs = (await reopened.snap()).tickets;
    expect(rs.QB?.status).toBe("queued");
    expect(rs.IA?.recovery).toMatchObject({ rootTicketId: "IB", attempts: 2, startedAt: rNow });
    expect(rs.IC).toMatchObject({ status: "closed", closure: { replacementTicketId: "ID" } });
    eq(rs.IF?.recovery, rs.IE?.recovery);
  });
});

describe("Timing, Transcript Projection, Display Settings & Dispatch Evidence/Workspace", () => {
  it("tracks timing, projects transcripts, validates display settings & workspaces", async () => {
    const mk = (ex: Partial<TicketRecord> = {}) => failT("T1", { status: "queued", createdAt: 100, updatedAt: 100, queuedAt: 100, accumulatedRunningMs: 0, ...ex });
    const run = (steps: Array<[TicketRecord["status"], number]>, ex?: Partial<TicketRecord>) => {
      const c = mk(ex);
      for (const [st, at] of steps) trans(c, st, at);
      return c;
    };

    const c = run([["running", 1_000], ["pausing", 1_200]]);
    expect(c).toMatchObject({ startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    trans(c, "waiting", 1_400);
    eq(c.accumulatedRunningMs, 400);
    eq(c.startedRunningAt, undefined);
    for (const [st, at] of [["queued", 10_000], ["running", 12_000], ["ready", 12_600]] as const) trans(c, st, at);
    expect(c).toMatchObject({ accumulatedRunningMs: 1_000, completedAt: 12_600 });
    eq(run([["running", 1_000], ["running", 1_600], ["ready", 2_000]]).accumulatedRunningMs, 1_000);
    eq(run([["pausing", 1_000], ["waiting", 9_000]]).accumulatedRunningMs, 0);

    const frz = run([["running", 1_000], ["ready", 2_000], ["ready", 9_000]]);
    expect(card(frz).completedAt).toBe(2_000);
    trans(frz, "queued", 10_000);
    expect(frz.completedAt).toBeUndefined();
    trans(frz, "running", 11_000);
    trans(frz, "failed", 11_500);
    expect(frz.accumulatedRunningMs).toBe(1_500);
    trans(frz, "closed", 12_000);
    expect(run([["running", 1_000], ["ready", 1_500], ["closed", 9_000]])).toMatchObject({ completedAt: 1_500, accumulatedRunningMs: 500 });

    const leg = mk({ status: "ready", accumulatedRunningMs: undefined, queuedAt: undefined, updatedAt: 9_000, latestReport: { state: "ready", summary: "ok", at: 2_000 } });
    expect(card(leg)).toMatchObject({ completedAt: 2_000 });
    eq(card(mk({ queuedAt: undefined })).queuedAt, 100);
    eq(card(mk({ status: "failed", latestReport: leg.latestReport })).completedAt, undefined);
    const live = run([["running", 1_000]]);
    expect(card(live)).toMatchObject({ queuedAt: 100, startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    live.cleanupPending = true;
    trans(live, "ready", 2_000);
    expect(card(live)).toMatchObject({ cleanupPending: true, completedAt: 2_000, accumulatedRunningMs: 1_000 });

    const ent = (id: number, kind: string, model: unknown) => ({ id, kind, conversationId: 1, model: [model] }) as unknown as EntryRecord;
    const call = (id: number, callId: string, name = "bash", args: Record<string, unknown> = { command: "pwd" }) =>
      ent(id, "pi.assistant", { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }], timestamp: 1000 + id });
    const tres = (id: number, callId: string, text: string, isError = false, name = "bash") =>
      ent(id, "pi.tool-result", { role: "toolResult", toolCallId: callId, toolName: name, content: [{ type: "text", text }], isError, timestamp: 1000 + id });
    const ans = (id: number, text = "ok") => ent(id, "pi.assistant", { role: "assistant", content: [{ type: "text", text }], timestamp: 1000 + id });
    const dispE = (id: number, tid: string) => tres(id, `d-${id}`, JSON.stringify({ ticket: { id: tid, title: tid } }), false, "kulo_dispatch");

    eq(extDisp([dispE(10, "T-1"), dispE(11, "T-2"), ans(12)]).map((i) => [i.id, i.role, i.createdAt]), [[10, "dispatch", 1010], [11, "dispatch", 1011], [12, "assistant", 1012]]);
    const ooo = extDisp([call(1, "a"), call(2, "b"), tres(3, "b", "fail", true), tres(4, "a", "/ws"), ans(5, "ok")], { includeToolResults: true });
    eq(ooo.map((i) => i.id), [1, 2, 5]);
    eq(ooo[0]?.toolCalls?.[0]?.result, { text: "/ws", isError: false, createdAt: 1004 });
    eq(ooo[1]?.toolCalls?.[0]?.result, { text: "fail", isError: true, createdAt: 1003 });
    expect(extDisp([call(1, "d"), tres(2, "d", "raw")]).every((i) => i.toolCalls?.every((t) => t.result === undefined))).toBe(true);
    expect(extDisp([call(1, "same"), tres(2, "same", "other", false, "read")], { includeToolResults: true })[0]?.toolCalls?.[0]?.result).toBeUndefined();

    const bndEntries = Array.from({ length: 10 }, (_, i) => [call(i * 2 + 1, String(i)), tres(i * 2 + 2, String(i), "line\n".repeat(1000), i === 9)]).flat();
    const bnd = extDisp(bndEntries, { includeToolResults: true }).flatMap((i) => i.toolCalls ?? []);
    expect(bnd.every((t) => t.result!.text.length <= 4096 && t.result!.truncated)).toBe(true);
    expect(bnd.reduce((s, t) => s + t.result!.text.length, 0)).toBeLessThanOrEqual(32_768);
    eq(bnd.at(-1)?.result, { text: "", isError: true, createdAt: 1020, truncated: true });

    const cred = "synthetic-task-inspector-credential-0123456789";
    const red = extDisp([
      call(1, "p", "bash", { token: cred, command: "x".repeat(105) + cred }), tres(2, "p", "x".repeat(4090) + cred),
      call(3, "w", "write", { content: "<html>".repeat(500), path: "/workspace/index.html" }),
      call(4, "pa", "bash", { command: `\n  echo ${cred}\nsecond`, path: "/unused" }),
      call(5, "unk", "custom", { contents: "none" }), call(6, "long", "read", { command: " ", file_path: "a".repeat(200) }),
    ], { includeToolResults: true, redactToolText: (t) => redactSensitiveText(t, [cred]) });
    expect(JSON.stringify(red)).not.toContain(cred);
    expect(red[0]!.toolCalls![0]!.argsSummary).toContain("[已隐藏]");
    expect(red[0]!.toolCalls![0]!.result?.text).toContain("[已隐藏]");
    eq(red.slice(1, 4).map((i) => i.toolCalls?.[0]?.actionSummary), ["/workspace/index.html", "echo [已隐藏]", undefined]);
    expect(red[4]?.toolCalls?.[0]?.actionSummary).toHaveLength(140);

    const img = ent(2, "pi.tool-result", {
      role: "toolResult", toolCallId: "img", toolName: "read",
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false, timestamp: 1002,
    });
    const nonT = extDisp([call(1, "img", "read"), img], { includeToolResults: true });
    eq(nonT[0]?.toolCalls?.[0]?.result, { text: "", isError: false, createdAt: 1002 });
    expect(JSON.stringify(nonT)).not.toContain("AA==");

    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const mkDoc = () => {
      const d = KuloSettingsDoc.definition.initial();
      hydrateSet(d, resolveHubConfig({ enableLocalEnv: false }));
      return d;
    };
    const updEx = (d: ReturnType<typeof mkDoc>, patch: Record<string, unknown>, rev = d.revisions.executor) =>
      updBlock(d, "executor", rev, { ...d.executor, ...patch });
    const doc = mkDoc();
    delete doc.executor.completedTaskDisplayHours;
    expect(pubSet(doc, "/tmp/id").blocks.executor.value.completedTaskDisplayHours).toBe(3);
    doc.executor.completedTaskDisplayHours = null;
    hydrateSet(doc, resolveHubConfig({ enableLocalEnv: false }));
    expect(pubSet(doc, "/tmp/id").blocks.executor.value.completedTaskDisplayHours).toBeNull();
    for (const val of [1, 3, 6, null] satisfies CompletedTaskDisplayHours[]) {
      const d = mkDoc();
      updEx(d, { completedTaskDisplayHours: val });
      const { completedTaskDisplayHours: _o, ...older } = d.executor;
      updBlock(d, "executor", d.revisions.executor, { ...older, maxConcurrentWorkers: 4 });
      expect(d.executor.completedTaskDisplayHours).toBe(val);
    }
    for (const bad of [0, 2, 24, -1, 1.5, "3", true, {}, []]) {
      expect(() => updEx(mkDoc(), { completedTaskDisplayHours: bad })).toThrow("已完成任务显示时长");
    }
    const cas = mkDoc();
    updEx(cas, { completedTaskDisplayHours: null });
    expect(() => updEx(cas, { completedTaskDisplayHours: 6 }, 1)).toThrow("已被其他操作更新");
    rbSet(cas, cas.snapshots[0]!.revision, cas.globalRevision);
    expect(cas.executor.completedTaskDisplayHours).toBe(3);

    const fxD = await createHubFixture({ enableLocalEnv: false });
    const exec = fxD.hub.getSettingsView().blocks.executor;
    await fxD.hub.updateSettingsBlock("executor", exec.revision, { ...exec.value, completedTaskDisplayHours: null });
    await fxD.close();
    const reo = await createHubFixture({ enableLocalEnv: false, config: { stateDir: fxD.stateDir } });
    expect(reo.hub.getSettingsView().blocks.executor.value.completedTaskDisplayHours).toBeNull();

    const mkAsst = (id: number, calls: Array<{ name: string; arguments: Record<string, unknown> }>): EntryRecord => ({
      id: id as EntryId, conversationId: 1 as ConversationId, kind: AssistantEntry.kind, createdAt: id * 1000,
      model: [{ role: "assistant", content: calls.map((c, i) => ({ type: "toolCall", id: `c-${id}-${i}`, name: c.name, arguments: c.arguments })) }],
    }) as unknown as EntryRecord;
    eq(collectEv([
      { id: 1 as EntryId, conversationId: 1 as ConversationId, kind: "pi.user", model: [{ role: "user", content: "/app/data" }], createdAt: 1 } as unknown as EntryRecord,
      mkAsst(2, [{ name: "read", arguments: { path: "/app/data/a.csv" } }, { name: "bash", arguments: { command: "cat /app/secret" } }]),
      mkAsst(3, [{ name: "read", arguments: { path: "/app/data/a.csv" } }, { name: "edit", arguments: { path: "/app/output/note.md" } }]),
      mkAsst(4, [{ name: "read", arguments: { path: "relative/file.txt" } }, { name: "write", arguments: { path: "/app/output/new.md" } }]),
      mkAsst(5, [{ name: "read", arguments: { path: "C:\\work\\data\\sheet.xlsx" } }]),
    ]), ["/app/data/a.csv", "/app/output/note.md", "C:\\work\\data\\sheet.xlsx"]);
    const sens = ["/app/.kulo-env/token", "/app/.kulo-state/kulo-state.sqlite", "/app/data/\u0007bell", "/app/keys/sk-live-SECRET.txt", "/app/data/ok.txt"];
    eq(collectEv([mkAsst(2, sens.map((p) => ({ name: "read", arguments: { path: p } })))], { redact: (t) => t.replace(/sk-live-[A-Z]+/g, "[REDACTED]") }), ["/app/data/ok.txt"]);
    const cap = collectEv([mkAsst(2, Array.from({ length: 60 }, (_, i) => ({ name: "read", arguments: { path: `/app/data/file-${i}.txt` } })))]);
    expect(cap).toHaveLength(MAX_EVIDENCE_PATHS);
    eq(fmtEv(cap).length <= 2_010, true);
    eq(fmtEv([]), "");

    for (const [inp, exp] of [
      [{ envRootDir: "/app", isReadOnly: true, texts: ["Audit `/app/data/packet/manifest.csv` and /app/data/packet/notes.md."] }, { kind: "inferred", dir: "/app/data/packet" }],
      [{ envRootDir: "/app", isReadOnly: true, texts: ["Compare"], coordinatorReadPaths: ["/app/mail/a.eml", "/app/data/rates.json"] }, { kind: "inferred", dir: "/app" }],
      [{ envRootDir: "/app", isReadOnly: true, texts: ["Read /etc/passwd and /app/../etc/shadow"], isRemoteDedicatedRoot: false }, { kind: "default" }],
      [{ envRootDir: "/app", isReadOnly: true, texts: ["Find packet"], isRemoteDedicatedRoot: true }, { kind: "env_root_readonly", dir: "/app" }],
      [{ envRootDir: "/app", isReadOnly: false, texts: ["Write /app/out.md"], coordinatorReadPaths: ["/app/in.csv"], isRemoteDedicatedRoot: true }, { kind: "default" }],
      [{ envRootDir: "C:\\kulo\\work", isReadOnly: true, texts: ["C:\\kulo\\work\\data\\a.xlsx C:\\kulo\\work\\data\\b.txt"] }, { kind: "inferred", dir: "C:\\kulo\\work\\data" }],
    ] as Array<[Parameters<typeof inferWs>[0], ReturnType<typeof inferWs>]>) eq(inferWs(inp), exp);
    eq(extPaths("See https://example.com/docs/page and 1/2 cup; use /srv/app/config.yaml."), ["/srv/app/config.yaml"]);
    eq(isDedRoot({ isLocal: false, rootDir: "/app" }), true);
    eq(isDedRoot({ isLocal: true, rootDir: "/app" }), false);
    eq(isDedRoot({ isLocal: false, rootDir: "D:\\kulo" }), true);
    for (const rootDir of ["/", "/home/dev", "/Users/dev", "/root", "/etc", "/tmp/x", "C:\\Users\\dev", undefined]) {
      expect(isDedRoot({ isLocal: false, rootDir })).toBe(false);
    }

    vi.restoreAllMocks();
    const roRoot = useTempDir("kulo-ro-ws-");
    fs.mkdirSync(j(roRoot, "data"));
    fs.writeFileSync(j(roRoot, "data", "file.txt"), "x");
    expect(() => assertRo(roRoot, j(roRoot, "data"))).not.toThrow();
    expect(() => assertRo(roRoot, j(roRoot, "table", "T-0001-research"))).not.toThrow();
    expect(() => assertRo(roRoot, j(roRoot, "missing"))).toThrow(/does not exist on target Env/);
    expect(() => assertRo(roRoot, j(roRoot, "data", "file.txt"))).toThrow(/does not exist on target Env/);
  });
});
