import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage as fam,
  fauxProvider as fp, fauxText as ft,
} from "@earendil-works/pi-ai";
import { transformMessages as xform } from "@earendil-works/pi-ai/api/transform-messages";
import {
  AgentDoc, AssistantEntry,
  Harness, MemoryStorage,
  ToolResultEntry, createRegistry,
  defineExtension,
} from "@earendil-works/pi-durable";
import {
  describeKuloError as descErr, redactSensitiveText as redSens,
  type ExternalAgentRequest, type TicketCardView,
  type TicketRecord,
} from "@kulo/protocol";
import { KuloStateDoc as StateDoc, closeSettledTicketsForDeletedTopic as closeDel, type KuloDurableState } from "../packages/hub/src/state.js";
import { resolveWorkerEffectiveModel as effModel } from "../packages/hub/src/ticket-card-view.js";
import { classifyQuotaPauseFromExternalFailure as extQuota, classifyQuotaPauseFromUnanswered as unansQuota, downgradeQuotaWaitingToUser as downgradeQ, sanitizeTicketQuotaText as sanQuota } from "../packages/hub/src/ticket-quota-pause.js";
import {
  assertReadOnlyWorkspaceExists as assertRo,
} from "../packages/env/src/agent-stream-spawn.js";
import {
  ActionConfirmationsDoc as ConfDoc, buildTicketDecisionCard as buildDec,
  ticketDecisionFingerprint as decFp,
} from "../packages/hub/src/action-confirmations.js";
import { resolveHubConfig as resCfg } from "../packages/hub/src/config.js";
import {
  DeliveryReceiptDoc as RcptDoc, clientDeliveryIntent as delIntent,
} from "../packages/hub/src/delivery-receipts.js";
import {
  MAX_EVIDENCE_PATHS as MAX_EV, collectCoordinatorEvidencePaths as collectEv,
  formatEvidenceManifest as fmtEv,
} from "../packages/hub/src/ticket-dispatch.js";
import {
  extractAbsolutePaths as extPaths, inferDispatchWorkspace as inferWs,
  isDedicatedRemoteRoot as isDedRoot,
} from "../packages/hub/src/ticket-dispatch.js";
import {
  extractDisplayMessages as extDisp, extractLiveState as extLive,
} from "../packages/hub/src/hub.js";
import {
  prepareNativeReplay as prepReplay, nativeContentHash as natHash,
} from "../packages/hub/src/model-native-tools.js";
import { KuloProjectsDoc as ProjDoc } from "../packages/hub/src/projects.js";
import {
  KuloSettingsDoc as SetDoc, applySettingsBlockUpdate as updBlock,
  hydrateSettingsFromConfig as hydrateSet, rollbackSettingsToSnapshot as rbSet,
  toPublicSettingsView as pubSet,
} from "../packages/hub/src/settings.js";
import {
  WorkerRecoveryEntry as RecE, WorkerRelayEntry as RelE,
  transitionTicketStatus as trans,
} from "../packages/hub/src/state.js";
import {
  assertRecoveryGuard as recGuard, beginTicketRecovery as beginRec,
  createFailureRecoveryTask as mkRecTask, recoveryLeaf as recLeaf,
  resolveSupersededTickets as resSup,
} from "../packages/hub/src/task-recovery.js";
import { toTicketCardView as cardView } from "../packages/hub/src/ticket-card-view.js";
import { TicketReconciler as Reconciler } from "../packages/hub/src/ticket-reconciler.js";
import { UiCardsDoc as UiDoc } from "../packages/hub/src/ui-cards.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import { VoiceTranscriptEntry as VoiceE } from "../packages/hub/src/voice-transcripts.js";
import {
  taskNeedsAttention as needsAttn, taskStatusLabel as statusLbl,
  visibleTaskCards as visCards,
} from "../packages/web/src/features/tasks/task-model.js";
import {
  createHubFixture as mkHub, reportTurn as rt,
  sendAndWait as sendW, toolTurn as tt,
  waitForTicketStatus as waitSt,
} from "./helpers/hub-harness.js";
import {
  createGate as gate, registerCleanup as cleanup,
  stubEnv, useTempDir as tmpDir,
  waitFor, writeFile as wf,
} from "./helpers/temp-env.js";

const j = path.join;
const [O, A, L] = ["openai", "anthropic-cloud", "local-ollama"] as const;
const [G4, G4M, CS4, CO4, QW] = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4", "claude-opus-4", "qwen2.5-coder:32b"] as const;
const [U_O, U_A, U_L] = ["https://api.openai.com/v1", "https://api.anthropic.com/v1", "http://127.0.0.1:11434/v1"];
const SUB_ERR = '{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit"}}';
const [REC_OK, DEL_REASON] = ["[RECOVERY_OK]", "会话已删除"];
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();
const noop = () => {};
const anoop = async () => {};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const has = (a: unknown, b: string) => expect(a).toContain(b);
const no = (a: unknown, b: string) => expect(a).not.toContain(b);
const le = (a: number, b: number) => expect(a).toBeLessThanOrEqual(b);
const thr = (fn: () => unknown, e: string | RegExp) => expect(fn).toThrow(e);
const okFn = (fn: () => unknown) => expect(fn).not.toThrow();
const rej = (p: Promise<unknown>, e: string | RegExp | Record<string, unknown>) =>
  typeof e === "string" || e instanceof RegExp ? expect(p).rejects.toThrow(e) : expect(p).rejects.toMatchObject(e);
const card = (t: TicketRecord) => cardView(t, {});
const repT = (state: string, summary: string, ex: Record<string, unknown> = {}) =>
  tt("kulo_report", { state, summary, ...ex });

afterEach(() => vi.restoreAllMocks());

const multiCfg = {
  maxConcurrentWorkers: 2,
  model: {
    baseUrl: U_O, apiMode: "openai-completions" as const, defaultProvider: O, defaultModel: G4, thinkingLevel: "off" as const,
    customProviders: [
      { id: A, name: "Anthropic", api: "anthropic-messages" as const, baseUrl: U_A, models: [{ id: CS4 }, { id: CO4 }] },
      { id: L, name: "Ollama", api: "openai-completions" as const, baseUrl: U_L, models: [{ id: QW }] },
    ],
  },
};

function multiModels(h: Record<string, (req: any, m: string) => any>) {
  const models = createModels();
  for (const [pid, mids, url] of [[O, [G4, G4M], U_O], [A, [CS4, CO4], U_A], [L, [QW], U_L]] as const) {
    const f = fp({ provider: pid, models: mids.map((id) => ({ id })) });
    f.setResponses(Array.from({ length: 64 }, () => (r) => (h[pid] ?? h.default!)(r, mids[0]!)));
    models.setProvider(f.provider);
    for (const id of mids) {
      const m = models.getModel(pid, id);
      if (m) (m as { baseUrl: string }).baseUrl = url;
    }
  }
  return models;
}

const failT = (id: string, over: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: id, goal: "g", scope: "/ws", role: "coder", status: "failed",
  envId: "local", workspaceDir: "/ws", workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1, ...over,
});
const mkT = (id: string, over: Partial<TicketRecord> = {}) => failT(id, {
  role: "scout", status: "ready", workerConversationId: 10, originConversationId: 2,
  originTopicId: "topic-a", createdAt: 100, updatedAt: 100, ...over,
});
const recMeta = (root: string, now: number, over: Partial<NonNullable<TicketRecord["recovery"]>> = {}) => ({
  state: "recovering" as const, attempts: 1, startedAt: now, deadlineAt: now + 600_000, rootTicketId: root, ...over,
});
const mkState = (...tickets: TicketRecord[]): KuloDurableState => ({
  nextTicketNumber: tickets.length + 1,
  tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: {}, conversationToTicket: {}, slots: { holders: [] },
});
const mkDiff = (over: Record<string, unknown> = {}) => ({
  hasChanges: true, added: [], modified: [], deleted: [], totalFiles: 1, digest: "sha256:t", truncated: false, ...over,
});
const recTask = mkRecTask({ review: async () => { throw new Error("Unregistered"); } });

async function openFx(opts: Parameters<typeof mkHub>[0] = {}) {
  const fx = await mkHub({ enableLocalEnv: true, ...opts });
  const { hub } = fx;
  const doc = (D: any, k?: any) => (k === undefined ? hub.harness.snapshot(D, ctx) : hub.harness.snapshot(D, k, ctx));
  const snap = async () => (await doc(StateDoc))! as KuloDurableState;
  const tkt = async (id: string) => (await snap()).tickets[id];
  const edit = (fn: (s: KuloDurableState) =>
    void) => hub.harness.commit(async (tx) => fn(await tx.doc(StateDoc)), ctx);
  const editT = (id: string, fn: (t: TicketRecord, s: KuloDurableState) =>
    void) => edit((s) => fn(s.tickets[id]!, s));
  const seed = (ts: Record<string, TicketRecord>) => edit((s) => Object.assign(s.tickets, ts));
  const disp = (commandId: string, ex: Record<string, unknown> = {}) =>
    hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "s", ...ex } as never, ctx);
  const closeT = (ticketId: string, commandId: string, reason = "ign") =>
    hub.closeTicket({ ticketId, commandId, kind: "obsolete", reason });
  const idle = () => hub.rootConversation.waitForIdle(ctx);
  const entries = async () => (await hub.rootConversation.context(ctx)).entries;
  const waitTkt = (id: string, pred: (t: TicketRecord) => boolean, ms = 10_000) =>
    waitFor(async () => {
      const t = await tkt(id);
      return t && pred(t) ? t : undefined;
    }, ms);
  const waitReady = (id: string) => waitSt(hub, id, "ready", { timeoutMs: 10_000 });
  const setQuota = (id: string, kind: "provider_quota" | "usage_cap", detail: string) =>
    editT(id, (t) => {
      const now = Date.now();
      t.status = "waiting";
      t.waiting = { reason: "quota", since: now, detail };
      t.quotaPause = { kind, provider: O, modelId: G4, errorMessage: detail, pausedAt: now };
    });
  const wake = async (id: string, change?: (t: TicketRecord) => void) => {
    const tid = await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(StateDoc)).tickets[id]!;
      change?.(t);
      return tx.createTask(recTask, { ticketId: id, startedAt: t.recovery!.startedAt }, {
        ownership: { kind: "conversation" }, conversationId: hub.rootConversation.id, background: true,
      });
    }, ctx);
    hub.harness.resume();
    return tid;
  };
  const wakeW = async (id: string, status: "sleeping" | "terminal", change?: (t: TicketRecord) => void) => {
    const tid = await wake(id, change);
    await waitFor(async () => (await hub.harness.commit((tx) => tx.task(tid), ctx))?.state.status === status);
  };
  const wb = (id: string, pred: (t: any) => boolean) =>
    waitFor(async () => pred((await hub.getBoardSnapshot()).tickets.find((t) => t.id === id)));
  const sts = async (...ids: string[]) => {
    const t = (await snap()).tickets;
    return ids.map((id) => t[id]?.status);
  };
  return { ...fx, doc, snap, tkt, edit, editT, seed, disp, closeT, idle, entries, waitTkt, waitReady, setQuota, wake, wakeW, wb, sts };
}

const openMulti = (h: Record<string, (req: any, m: string) => any>, ex: Parameters<typeof mkHub>[0] = {}) =>
  openFx({ config: multiCfg, models: multiModels(h), ...ex });
const openRec = (h: Parameters<typeof mkHub>[0], stateDir?: string) =>
  openFx({ ...(stateDir ? { config: { stateDir } } : {}), ...h });

function failOnce<T extends object, K extends keyof T>(obj: T, key: K, msg: string) {
  const orig = (obj[key] as any).bind(obj);
  let fail = true;
  return vi.spyOn(obj, key as never).mockImplementation((async (...a: unknown[]) => {
    if (!fail) return orig(...a);
    fail = false;
    throw new Error(msg);
  }) as never);
}

describe("Quota, Arbiter, Replay & Rollback", () => {
  it("quota/rate_limit, Arbiter precedence & external quota", () => {
    const kindOf = (d: string) => descErr({ reason: "model_error", detail: `429 ${d}` }).kind;
    const ej = (k: string, v: string, m = "Limit") => `{"error":{"${k}":"${v}","message":"${m}"}}`;
    for (const d of [
      SUB_ERR, ej("type", "usage_limit_reached"), ej("type", "GoUsageLimitError"), ej("type", "FreeUsageLimitError"),
      "Monthly usage limit reached", "Workspace is out of budget",
      "You have reached your specified API usage limits.", ej("code", "1308", "Rate limit reached"),
    ]) eq(kindOf(d), "quota");
    eq(kindOf(ej("type", "rate_limit_error", "Too many")), "rate_limit");

    const defM = { provider: O, modelId: G4M, thinkingLevel: "low" as const };
    const roleP = { provider: O, modelId: G4, thinkingLevel: "medium" as const };
    const esc = (runEpoch: number, provider: string, modelId: string, tl?: "high" | "xhigh", reason = "doom_loop") =>
      ({
      runEpoch, activatedAtTurn: 5, reason, escalatedModel: { provider, modelId, ...(tl ? { thinkingLevel: tl } : {}) },
    });
    for (const [ticket, rp, provider, modelId, thinkingLevel, explicitThinking, source] of [
      [{ providerOverride: A, modelOverride: CO4, thinkingOverride: "high", runEpoch: 2, modelEscalation: esc(2, O, "o3", "xhigh") }, roleP, A, CO4, "high", true, "user_override"],
      [{ runEpoch: 2, modelEscalation: esc(2, A, CO4, "high") }, roleP, A, CO4, "high", true, "escalation"],
      [{ runEpoch: 3, modelEscalation: esc(2, A, CO4, undefined, "old") }, roleP, O, G4, "medium", true, "role_preset"],
      [{ runEpoch: 1 }, { thinkingLevel: "auto" }, O, G4M, "low", false, "default"],
    ] as const) {
      eq(effModel({ ticket: ticket as any, rolePreset: rp as any, defaultModel: defM }), {
        provider, modelId, thinkingLevel, explicitThinking, source,
      });
    }

    const extT = { id: "T-0099", role: "client:codex:local", externalExecution: { binding: { kind: "codex", envId: "local" }, modelId: "gpt-5-codex" } } as any;
    mo(extQuota({ ticket: extT, error: "429 You have reached your specified API usage limits", now: 12345 }), {
      kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex", pausedAt: 12345,
    });
  });

  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const baseM = { reasoning: true, input: ["text", "image"], cost: zero, maxTokens: 16_384 };
  const vendors: Record<string, any> = Object.fromEntries([
    ["openai", "gpt-5.4", "GPT", "openai-responses", O, U_O, 200_000],
    ["anthropic", CS4, "Claude", "anthropic-messages", "anthropic", U_A, 200_000],
    ["google", "gemini-2.5-pro", "Gemini", "google-generative-ai", "google", "https://generativelanguage.googleapis.com", 1_000_000],
  ].map(([k, id, name, api, provider, baseUrl, contextWindow]) => [k, { ...baseM, id, name, api, provider, baseUrl, contextWindow }]));
  const vKeys = ["openai", "anthropic", "google"] as const;
  const pairs = vKeys.flatMap((a) => vKeys.filter((b) => b !== a).map((b) => [a, b] as const));

  it.each(pairs)("scrubs thinking/signatures %s -> %s", (fromK, toK) => {
    const [fm, tm] = [vendors[fromK], vendors[toK]];
    const longId = `call_${"a".repeat(80)}|item_${"b".repeat(40)}`;
    const content: any[] = [
      { type: "thinking", thinking: "PRIVATE_COT", thinkingSignature: "c2ln" },
      { type: "text", text: "Check", textSignature: "dGV4dA==" },
      { type: "toolCall", id: longId, name: "read", arguments: { path: "README.md" }, thoughtSignature: "dGhvdWdodA==" },
    ];
    const nat = fm.api === "anthropic-messages" ? {
      kuloNativeContent: { version: 1, provider: fm.provider, api: fm.api, model: fm.id, contentHash: natHash(content), blocks: [{ type: "text", text: "Check" }] },
    } : {};
    const msgs: any[] = [
      { role: "user", content: "Inspect", timestamp: 900 },
      { role: "assistant", content, api: fm.api, provider: fm.provider, model: fm.id, usage: { ...zero, input: 10, output: 10, totalTokens: 20, cost: { ...zero, total: 0 } }, stopReason: "toolUse", timestamp: 1000, ...nat },
      { role: "toolResult", toolCallId: longId, toolName: "read", content: [{ type: "text", text: "# Kulo" }], isError: false, timestamp: 1100 },
    ];
    const replay = prepReplay({ messages: msgs }, tm);
    eq(replay.active, false);
    replay.release();
    const out = xform(msgs, tm, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64));
    const oa = out.find((m) => m.role === "assistant") as any;
    eq(oa.content.some((b: any) => b.type === "thinking"), false);
    expect(JSON.stringify(oa.content)).not.toMatch(/PRIVATE_COT|textSignature|thoughtSignature/);
    const oc = oa.content.find((b: any) => b.type === "toolCall");
    const or = out.find((m) => m.role === "toolResult") as any;
    le(oc?.id.length ?? 0, 64);
    eq(or?.toolCallId, oc?.id);
  });

  it("downgrades waiting(quota) & redacts secrets before commit", async () => {
    const sen = "sk-test-sentinel-rollback-9876543210";
    const st = mkState(mkT("T-0001", {
      status: "waiting",
      waiting: { reason: "quota", since: 1000, detail: `429 insufficient_quota with ${sen}` },
      quotaPause: { kind: "provider_quota", provider: O, modelId: G4, errorMessage: `429 ${sen}`, pausedAt: 1000 },
    }));
    eq(downgradeQ(st).downgradedTicketIds, ["T-0001"]);
    const dg = st.tickets["T-0001"]!;
    eq([dg.waiting?.reason, dg.quotaPause], ["user", undefined]);
    has(dg.waiting?.detail, "额度暂停");
    no(dg.waiting?.detail, sen);
    const cv = card(dg);
    eq([needsAttn(cv), statusLbl(cv)], [true, "等待确认"]);

    const [vault, apiKey] = ["vault-super-secret-xyz987654321", "sk-test-sentinel-abcdef1234567890"];
    const fx = await openMulti({ default: () => fam(ft("ok")) });
    fx.hub.connectionManager.rememberSecrets([vault]);
    const redact = (t: string) => fx.hub.connectionManager.redact(t);
    const rawErr = `429 usage_limit_reached: key=${apiKey} vault=${vault} ${"x".repeat(400)}`;
    const secRe = new RegExp(`${apiKey}|${vault}`);
    const san = sanQuota(rawErr, redact);
    le(san.length, 240);
    expect(san).not.toMatch(secRe);

    const tc = await fx.disp("cmd-sen");
    const now = Date.now();
    eq(await fx.editT(tc.id, (live) => {
      const pause = unansQuota({ ticket: live, unansweredReason: "model_error", unansweredDetail: rawErr, redact, now })!;
      eq(pause.kind, "provider_quota");
      live.quotaPause = pause;
      live.waiting = { reason: "quota", since: now, detail: pause.errorMessage };
      live.runHealthStuck = { kind: "doom_loop", reason: sanQuota(`stuck ${apiKey} ${vault}`, redact), at: now };
    }), undefined);
    const stored = (await fx.tkt(tc.id))!;
    le(stored.quotaPause!.errorMessage.length, 240);
    expect(JSON.stringify(stored)).not.toMatch(secRe);
  });
});

describe("Hub Quota Pause, Override, Cap & Stuck", () => {
  it("429 pause, reconciler guard, HTTP resume dedup & override", async () => {
    let [openAi, anthropic] = [0, 0];
    const fx = await openMulti({
      [O]: () => ((openAi += 1), fam(ft(""), { stopReason: "error", errorMessage: `429 ${SUB_ERR}` })),
      [A]: () => ((anthropic += 1), rt("ok")),
    }, { http: true });
    const { hub } = fx;
    const { harness, envManager, projects, connectionManager, usageCaps } = hub;
    const pDir = tmpDir();
    wf(j(pDir, "app.ts"), "export const v = 1;\n");
    const proj = await projects.create({ commandId: "p-q1", name: "Q", deviceId: envManager.localEnvId, workspaceDir: pDir }, ctx);
    const d = await fx.disp("cmd-q-1", { role: "developer", projectId: proj.id, workspaceMode: "staged" });
    await fx.waitTkt(d.id, (t) => t.status === "waiting" && t.waiting?.reason === "quota");
    expect(openAi).toBeGreaterThanOrEqual(1);

    await fx.editT(d.id, (t) => {
      t.workspaceStaging = { mode: "staged", stagedCwd: j(fx.dir, "staged"), stagedDiff: mkDiff({ modified: ["app.ts"] }) };
    });
    const ps = await fx.snap();
    mo(ps.tickets[d.id]!.quotaPause, { kind: "provider_quota", modelId: G4 });
    eq([ps.tickets[d.id]!.recovery, ps.slots.holders.includes(d.id), ps.slots.writeHolders?.includes(d.id)],
      [undefined, false, true]);

    const before = openAi;
    let steers = 0;
    const noF = () => false;
    const probe = new Reconciler({
      harness, envManager, projects, connectionManager, usageCaps,
      runtimeGates: { isClosed: noF, isRecovering: noF, isHandoverBarrierActive: noF, resumeIfNotRecovering: noop, broadcastTickets: anoop, recordTicketOutwardAction: anoop },
      ports: {
        watchdog: { untrack: noop }, computer: { buildTicketSessionCleanupTasks: () => [] },
        hostActions: { relayRequest: anoop }, connectionsBridge: { resumeConnectionDecision: anoop },
        stagedApply: { discardTicketStagedWorkspace: async () => false }, mediaJobs: () => hub.mediaJobs,
        workerTicketTask: {} as never, notifyInlineWaiters: noop, ensureTopicWatchedByConversation: anoop, broadcastProjects: anoop,
        steerTicket: async () => {
          steers += 1;
          throw new Error("must not auto-wake");
        },
      },
    });
    await fx.editT(d.id, (t) => (t.wakePending = true));
    await probe.queueWaitReconcile();
    await probe.queueEnvReconcile();
    await probe.resumeWaitingTicket(d.id, ctx);
    eq([steers, openAi], [0, before]);
    await fx.editT(d.id, (t) => (t.wakePending = undefined));

    const rPath = `/api/tickets/${encodeURIComponent(d.id)}/resume-override`;
    const postDup = async (body: Record<string, unknown>) => {
      const [a, b] = await Promise.all([fx.api!.post<any>(rPath, body), fx.api!.post<any>(rPath, body)]);
      eq([a.status, b.status, Number(a.data.resumed) + Number(b.data.resumed)], [200, 200, 1]);
    };
    await postDup({ commandId: "res-1", provider: A, modelId: CS4, thinkingLevel: "high" });

    const done = await fx.waitReady(d.id);
    mo(done, { runEpoch: 2, providerOverride: A, modelOverride: CS4, thinkingOverride: "high" });
    eq([done.quotaPause, anthropic >= 1], [undefined, true]);

    const wModel = async () => (await fx.doc(AgentDoc, done.workerConversationId))?.model;
    eq(await wModel(), { provider: A, modelId: CS4 });
    const cur = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", cur.revision, { ...cur.value, defaultModel: G4M }, ctx);
    eq(await wModel(), { provider: A, modelId: CS4 });

    await fx.setQuota(d.id, "provider_quota", "Monthly limit");
    await postDup({ provider: A, modelId: CO4 });
    eq((await fx.waitReady(d.id)).runEpoch, 3);
  });

  it("external ACP quota, usage_cap/project rev & stuck escalation", async () => {
    let strong = 0;
    const fx = await openMulti({
      [L]: () => rt("local ok"),
      [O]: () => repT("blocked", "need strong", { question: "upgrade?" }),
      [A]: () => ((strong += 1), rt("strong ok")),
      default: () => fam(ft("ok")),
    });
    const { hub } = fx;
    const localId = hub.envManager.localEnvId;
    const resOv = (id: string, body: any) => hub.resumeTicketWithOverride(id, body, ctx);
    const resumeOk = async (id: string, body: any) => {
      eq((await resOv(id, body)).resumed, true);
      return fx.waitReady(id);
    };

    const [M1, M2, cId] = ["gpt-5-codex", "gpt-5-codex-mini", `codex:${localId}`];
    const extReqs: ExternalAgentRequest[] = [];
    let [attempt, lastEp] = [0, 1];
    const stagedDiff = mkDiff({ added: ["new.ts"], digest: "sha256:e" });
    const stagedCwd = j(fx.dir, "ext-staged");
    hub.envManager.requestExternalAgent = (async (_e: string, req: ExternalAgentRequest) => {
      extReqs.push(req);
      const now = Date.now();
      const mk = (o: Record<string, unknown>) => ({
        type: "run" as const,
        run: { taskId: "T-0001", kind: "codex" as const, sessionId: "s-1", events: [], permissions: [], startedAt: now, updatedAt: now, nextSequence: 2, text: "", quiescent: true, ...o },
      });
      if (req.operation === "run") {
        attempt += 1;
        lastEp = req.runEpoch;
        return mk({ id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, state: "running", nextSequence: 1, stagedCwd, stagedDiff, quiescent: false });
      }
      if (req.operation === "inspect") {
        const first = attempt === 1;
        return mk({ id: req.runId, runEpoch: lastEp, state: first ? "failed" : "completed", text: first ? "" : "Done", ...(first ? { error: '429 {"error":{"code":"1308","message":"Weekly limit"}}' } : {}), stagedCwd, stagedDiff });
      }
      return mk({ id: "runId" in req ? req.runId : "closed", runEpoch: attempt, state: "cancelled" });
    }) as typeof hub.envManager.requestExternalAgent;

    const now = Date.now();
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(SetDoc);
      doc.externalClients = {
        ...doc.externalClients,
        [cId]: {
          id: cId, kind: "codex", envId: localId, verifiedAt: now, updatedAt: now,
          models: [
            { id: M1, name: "Codex", efforts: ["low", "high"], effortCapability: "supported" },
            { id: M2, name: "Mini", efforts: [], effortCapability: "unsupported" },
          ],
        },
      };
    }, ctx);
    const rv = hub.getSettingsView().blocks.roles;
    await hub.updateSettingsBlock("roles", rv.revision, {
      ...rv.value,
      codex_dev: { id: "codex_dev", label: "Codex", whenToUse: "code", prompt: "code", enabled: true, modelId: M1, externalClientId: cId, external: { kind: "codex", envId: localId, verifiedAt: now } },
    }, ctx);

    const extC = await fx.disp("cmd-ext-q", { role: "codex_dev" });
    const extP = await fx.waitTkt(extC.id, (t) => t.waiting?.reason === "quota");
    eq([extP.quotaPause?.kind, extP.recovery, extP.externalExecution?.stagedDiff?.hasChanges],
      ["external_quota", undefined, true]);

    await rej(resOv(extC.id, { provider: O, modelId: G4 }), { status: 409, code: "cross_engine_resume_denied" });
    const extD = await resumeOk(extC.id, { commandId: "ext-res-1", modelId: M2 });
    eq([extD.modelOverride, extD.externalExecution?.modelId], [M2, M2]);
    eq(extReqs.filter((r) => r.operation === "run")[1]?.modelId, M2);

    const setCap = (dailyTokenLimit: number) => hub.usageCaps.updateConfig(hub.usageCaps.snapshot().revision, {
      enabled: true, dailyTokenLimit, weeklyTokenLimit: null, dailyCostUsdLimit: null, weeklyCostUsdLimit: null, scope: "all_background",
    });
    await setCap(100);
    hub.usageCaps.recordUsage({ baseUrl: U_O, provider: O, id: G4 }, { input: 80, output: 50, totalTokens: 130 });
    eq(hub.usageCaps.snapshot().capped, true);

    const proj = await hub.projects.create({ commandId: "proj-cap", name: "Cap", deviceId: localId, workspaceDir: tmpDir() }, ctx);
    const capC = await fx.disp("cmd-cap", { role: "scout", projectId: proj.id });
    await fx.waitTkt(capC.id, (t) => t.status === "waiting");
    await fx.setQuota(capC.id, "usage_cap", "cap");

    await rej(resOv(capC.id, { provider: A, modelId: CS4 }), { status: 403, code: "usage_cap_bypass_denied" });
    const bump = (d: number) =>
      hub.harness.commit(async (tx) => ((await tx.doc(ProjDoc)).projects[proj.id]!.revision += d), ctx);
    await bump(1);
    await rej(resOv(capC.id, { provider: L, modelId: QW }), { status: 409, code: "project_revision_changed" });
    await bump(-1);

    await resumeOk(capC.id, { commandId: "res-loc", provider: L, modelId: QW });
    await fx.setQuota(capC.id, "usage_cap", "cap");
    await setCap(1_000_000);
    await resumeOk(capC.id, { commandId: "res-rel", provider: A, modelId: CS4 });

    const stuckC = await fx.disp("cmd-stuck", { role: "scout" });
    await fx.waitTkt(stuckC.id, (t) => t.status === "waiting");
    await fx.editT(stuckC.id, (t) => (t.runHealthStuck = { kind: "doom_loop", reason: "stuck", detectedAt: Date.now() }));
    const stuckD = await resumeOk(stuckC.id, { commandId: "esc-1", provider: A, modelId: CO4 });
    mo(stuckD, { providerOverride: A, modelOverride: CO4 });
    eq([stuckD.runHealthStuck, strong >= 1], [undefined, true]);
  });
});

describe("Ticket Control & Topic Delete", () => {
  it("stop tail recovery, parent/child/self-ref & async steer", async () => {
    const fx = await openFx({ orchestrator: "ok", worker: "ok" });
    const { hub } = fx;

    const tail = await fx.disp("tail-1", { executeAt: FUTURE() });
    const opts = [{ id: "go", label: "Go" }, { id: "halt", label: "Stop", action: "stop" as const }];
    const built = buildDec({ title: "Tail", question: "Proceed?", options: opts });
    const pay = { ticketId: tail.id, runEpoch: tail.runEpoch, question: "Proceed?", options: opts };
    const ens = await hub.actionConfirmations.ensurePendingCard({
      conversationId: Number(hub.rootConversation.id), topicId: "root", kind: "ticket_decision",
      fingerprint: decFp(pay), payload: { kind: "ticket_decision", ...pay }, cardInput: built.input, logicalIds: built.logicalIds,
    });
    await fx.editT(tail.id, (t) => {
      t.schedule = undefined;
      t.status = "waiting";
      t.waiting = { reason: "user", since: Date.now(), detail: "Proceed?", cardId: ens.card.cardId, requestId: ens.confirmation.id };
    });
    failOnce(hub.actionConfirmations, "settlePendingForTicket", "Simulated tail fail");
    failOnce(hub.uiCards, "settle", "Simulated UI fail");

    const intent = delIntent({ type: "ticket.stop", ticketId: tail.id, commandId: "cmd-stop-tail", reason: "Tail" });
    const stopTail = () => hub.stopTicket(tail.id, "Tail", ctx, "cmd-stop-tail", undefined, intent);
    await rej(stopTail(), /Simulated/);
    const after1 = (await fx.tkt(tail.id))!;
    const confSt = async () => (await fx.doc(ConfDoc))?.byId?.[ens.confirmation.id]?.status;
    const uiSt = async () => (await fx.doc(UiDoc))?.cards?.[ens.card.cardId]?.status;
    eq([after1.status, (await fx.doc(RcptDoc, intent!.key))?.phase, await confSt(), await uiSt()],
      ["stopped", "complete", "pending", "ready"]);

    const repl = await stopTail();
    eq([repl.status, (await fx.tkt(tail.id))?.runEpoch, await confSt(), await uiSt()],
      ["stopped", after1.runEpoch, "denied", "cancelled"]);

    const [parent, child, selfRef] = await Promise.all(["p-1", "c-1", "s-1"].map((id) => fx.disp(id, { executeAt: FUTURE() })));
    await fx.edit((s) => {
      s.tickets[child!.id]!.parentTicketId = parent!.id;
      s.tickets[selfRef!.id]!.parentTicketId = selfRef!.id;
      for (const c of [parent!, child!, selfRef!]) s.tickets[c.id]!.schedule = undefined;
    });
    for (const st of await Promise.all([parent!, child!, selfRef!].map((c, i) => hub.stopTicket(c.id, "s", ctx, `s${i}`)))) {
      eq([st.status, Boolean(st.cleanupPending)], ["stopped", false]);
    }

    const rec = await fx.disp("rec-1", { executeAt: FUTURE() });
    const origRel = hub.envManager.releaseWorkerExecutionEnv.bind(hub.envManager);
    const [entered, allow] = [gate(), gate()];
    vi.spyOn(hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async (...a) => {
      entered.resolve();
      await allow.promise;
      return origRel(...a);
    });
    const act = (await fx.tkt(rec.id))?.activeTaskId;
    if (act !== undefined) await hub.harness.abortTask(act as never, ctx);
    await fx.editT(rec.id, (t, s) => {
      t.schedule = t.waiting = t.wakePending = t.activeTaskId = undefined;
      t.status = "ready";
      t.cleanupPending = true;
      s.slots.holders = s.slots.holders.filter((id) => id !== rec.id);
    });
    mo(await hub.steerTicket({ ticketId: rec.id, commandId: "steer-rec", text: "Go" }), { status: "waiting", cleanupPending: true });
    await entered.promise;
    allow.resolve();
    await fx.waitTkt(rec.id, (t) => t.cleanupPending === false && t.status !== "waiting", 5_000);
  });

  it("deleteTopic closes settled tickets, keeps guards & stopTasks", async () => {
    const emptyDiff = { hasChanges: false, files: [], added: 0, modified: 0, deleted: 0, binaryCount: 0, truncated: false };
    const stg = (stagedCwd: string, stagedDiff: any = emptyDiff) =>
      ({ mode: "staged" as const, targetDir: "/ws", stagedCwd, stagedDiff });
    const r50 = recMeta("T-0001", 50, { deadlineAt: 500 });
    const st = mkState(
      mkT("T-0001", {
        originTopicId: "topic-del", waiting: { reason: "env", since: 50, summary: "stale" }, activeTaskId: "task-stale",
        resumePrompt: "stale", resumeAttachmentIds: ["att-1"], wakePending: true,
        schedule: { kind: "cron", expr: "0 9 * * *", nextRunAt: 99999 }, recovery: r50, workspaceStaging: stg("/tmp/s1"),
      }),
      mkT("T-0002", { status: "failed", originTopicId: "topic-keep", recovery: { ...r50 } }),
      mkT("T-0003", { status: "stopped", originTopicId: undefined, originConversationId: 42 }),
      mkT("T-0004", { status: "stopped", originTopicId: "topic-del", cleanupPending: true }),
      mkT("T-0005", { originTopicId: "topic-del", workspaceStaging: stg("/tmp/s2", { ...emptyDiff, hasChanges: true, files: [{ path: "a.ts", kind: "modified" }], modified: 1 }) }),
      mkT("T-0006", { originTopicId: "topic-other" }),
    );
    st.slots.writeHolders = ["T-0001", "T-0004"];

    const res = closeDel(st, "topic-del", 500, 42);
    eq([res.closedCount, res.stagedToDiscard.map((t) => t.id)], [2, ["T-0001"]]);
    mo(st.tickets["T-0001"], {
      status: "closed", updatedAt: 500, closure: { kind: "obsolete", reason: DEL_REASON, at: 500 },
      waiting: undefined, activeTaskId: undefined, resumePrompt: undefined, schedule: { nextRunAt: null }, workspaceStaging: { discardedAt: 500 },
    });
    mo(st.tickets["T-0002"], { status: "failed", autoRecoverySuppressed: true, recovery: undefined });
    mo(st.tickets["T-0004"], { status: "stopped", cleanupPending: true });
    eq([st.tickets["T-0003"]?.status, st.tickets["T-0005"]?.status, st.tickets["T-0006"]?.status, st.slots.writeHolders],
      ["closed", "ready", "ready", ["T-0004", "T-0005"]]);

    const fx = await openFx();
    const { hub } = fx;
    const [tDel, tArc, tAct] = await Promise.all(["Del", "Arc", "Act"].map((n) => hub.createTopic(n, ctx)));
    await fx.seed({
      "T-0001": mkT("T-0001", { completedAt: Date.now(), originTopicId: tDel!.id, originConversationId: tDel!.conversationId }),
      "T-0002": mkT("T-0002", { completedAt: Date.now(), originTopicId: tArc!.id, originConversationId: tArc!.conversationId }),
    });
    await hub.patchTopic(tArc!.id, { archived: true }, ctx);
    eq((await fx.tkt("T-0002"))?.status, "ready");

    let broadcast: TicketCardView[] | undefined;
    const visIds = () => visCards(broadcast!, Date.now(), 3).map((t) => t.id);
    cleanup(hub.subscribe({ onTickets: (tickets) => (broadcast = tickets) }));
    await hub.deleteTopic(tDel!.id, ctx);
    mo(await fx.tkt("T-0001"), { status: "closed", closure: { kind: "obsolete", reason: DEL_REASON } });
    eq([(await fx.tkt("T-0002"))?.status, visIds().includes("T-0001"), visIds().includes("T-0002")], ["ready", false, true]);

    const oDesc = hub.envManager.getEnvDescriptor.bind(hub.envManager);
    const off = vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = oDesc(id);
      return v && id === "local" ? { ...v, online: false } : v;
    });
    const actC = await fx.disp("del-stop", { envId: "local", originConversationId: tAct!.conversationId });
    await fx.waitTkt(actC.id, (t) => t.status === "waiting" && t.activeTaskId === undefined, 5_000);
    off.mockRestore();

    await rej(hub.deleteTopic(tAct!.id, ctx), { code: "topic_tasks_running" });
    await hub.deleteTopic(tAct!.id, ctx, { stopTasks: true });
    mo(await fx.tkt(actC.id), { status: "closed", cleanupPending: false, closure: { kind: "obsolete", reason: DEL_REASON } });
    no(visIds(), actC.id);
  });
});

describe("Failure Recovery Lineage & Durable Recovery", () => {
  it("lineage closure, guards, cycles, voice isolation & control task", async () => {
    const rows = [
      [RecE.kind, "user", "hidden", {}],
      [VoiceE.kind, "user", "[KULO_VOICE_CONTEXT: 用户在通话中说]\n新请求", { role: "user" }],
      ["pi.assistant", "assistant", REC_OK, {}],
      ["kulo.voice.delegation", "user", "委派", {}],
      ["pi.assistant", "assistant", "已处理", {}],
    ] as const;
    const entries = rows.map(([kind, , , data], i) => ({ kind, id: i + 1, data }));
    const contributions = rows.map(([, role, content]) => [{ role, content }]);
    eq(voiceHistory({ entries, contributions } as never, (t) => t), [{ role: "user", text: "新请求" }, { role: "assistant", text: "已处理" }]);
    const liveDoc = { "pi.live": { run: {}, generation: { message: { content: [{ type: "text", text: "已处理" }] } } } };
    eq(extLive({ entries, docs: liveDoc } as never).streamingText, "已处理");

    const a = failT("A");
    beginRec(a, 100);
    const b = failT("B", { supersedes: ["A"], recovery: { ...a.recovery! } });
    const c = failT("C", { status: "running", supersedes: ["B"] });
    const s = mkState(a, b, c);
    resSup(s, c, 200);
    eq([a.status, b.status, recLeaf(s, a).id], ["failed", "failed", "C"]);
    c.status = "ready";
    resSup(s, c, 300);
    mo(a, { status: "closed", closure: { replacementTicketId: "C" } });
    eq([a.recovery, b.status], [undefined, "closed"]);

    const gT = failT("A");
    const rec = beginRec(gT, 100);
    rec.attempts = 1;
    const gs = mkState(gT);
    const guard = { ticketId: "A", rootTicketId: "A", startedAt: 100, attempt: 1, runEpoch: 1 };
    okFn(() => recGuard(gs, guard));
    for (const [runEpoch, attempts, status] of [[2, 1, "failed"], [1, 2, "failed"], [1, 1, "closed"]] as const) {
      gT.runEpoch = runEpoch;
      rec.attempts = attempts;
      gT.status = status;
      thr(() => recGuard(gs, guard), "过期");
    }

    const other = failT("A", { originTopicId: "other", supersedes: ["B"] });
    const cyc = failT("B", { status: "ready", supersedes: ["A"] });
    resSup(mkState(other, cyc), cyc, 200);
    eq(other.status, "failed");

    const fx = await openRec({ fallback: "ready" });
    const spoken = vi.spyOn(fx.hub.voiceCalls, "taskUpdated");
    const said = () => spoken.mock.calls.map((x) => x[1]);
    const mkFail = (id: string) => failT(id, {
      originTopicId: "root", latestReport: { state: "failed", summary: id, at: 1 },
      recovery: { state: "exhausted", startedAt: 1, attempts: 2, deadlineAt: 2 },
    });
    await fx.seed({
      old: mkFail("old"), original: mkFail("original"),
      replacement: failT("replacement", { originTopicId: "root", status: "blocked", supersedes: ["original"] }),
    });
    fx.hub.getCurrentTicketBoard();
    has(said(), "old");
    no(said(), "original");
    spoken.mockClear();
    await fx.edit((st) => delete st.tickets.replacement);
    fx.hub.getCurrentTicketBoard();
    eq(said(), ["original"]);

    const errSpy = vi.spyOn(console, "error").mockImplementation(noop);
    const changed = vi.fn(anoop);
    const broken = mkRecTask({ review: async () => { throw new Error("控制失败"); }, onChanged: changed });
    const reg = createRegistry();
    reg.install(defineExtension({ name: "rec-ctrl", tasks: [broken] }));
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, ctx);
    cleanup(() => h.close(ctx));
    const root = await h.root(ctx);
    const now = Date.now();
    const tid = await root.commit(async (tx) => {
      (await tx.doc(StateDoc)).tickets.A = failT("A", { recovery: recMeta("A", now, { deadlineAt: now - 1 }) });
      return tx.createTask(broken, { ticketId: "A", startedAt: now }, { ownership: { kind: "conversation" }, background: true });
    }, ctx);
    h.resume();
    await waitFor(async () => (await h.commit((tx) => tx.task(tid), ctx))?.state.status === "terminal");
    mo((await h.snapshot(StateDoc, ctx))!.tickets.A?.recovery, { state: "exhausted", attempts: 2, lastError: "控制失败" });
    eq([changed.mock.calls.length, errSpy.mock.calls.length], [1, 1]);
  });

  it("silent steer, replacement, old-stop guard & blocked budget", async () => {
    const fail1 = (w2: () => any, w1 = "f") => {
      let r = 0;
      return () => (++r === 1 ? repT("failed", w1) : w2());
    };
    const runRec = (orchTool: () =>
      ReturnType<typeof tt>, w2: () => any, opts: { done?: string; w1?: string } = {}) => {
      let acted = false;
      return openRec({
        orchestrator: () => (!acted ? ((acted = true), orchTool()) : (opts.done ?? REC_OK)),
        worker: fail1(w2, opts.w1),
      });
    };

    let [revIn, autoStop, uStop, uSent] = [false, false, false, false];
    const g1 = gate();
    const fx1 = await openRec({
      orchestrator: async () => {
        if (uStop && !uSent) return ((uSent = true), tt("kulo_stop", { ticket_id: "T-0001", reason: "user" }));
        if (!autoStop) {
          revIn = true;
          await g1.promise;
          autoStop = true;
          return tt("kulo_stop", { ticket_id: "T-0001", reason: "old" });
        }
        return uStop ? "stopped" : REC_OK;
      },
      worker: fail1(() => rt("ok")),
    });
    await fx1.disp("old-stop");
    await waitFor(() => revIn);
    await fx1.hub.retryTicket("T-0001");
    await fx1.wb("T-0001", (t) => t?.status === "ready");
    g1.resolve();
    await fx1.idle();
    eq((await fx1.tkt("T-0001"))?.status, "ready");
    const stopErrs = (await fx1.entries()).filter(ToolResultEntry.is).map((e) => e.model?.[0])
      .filter((m) => m?.role === "toolResult" && m.toolName === "kulo_stop" && m.isError);
    has(JSON.stringify(stopErrs), "自动恢复回合不能自行停止任务");
    uStop = true;
    await sendW(fx1.hub, "停止", { requestId: "explicit-stop" });
    eq((await fx1.tkt("T-0001"))?.status, "stopped");

    const fx2 = await runRec(() => tt("kulo_steer", { command_id: "auto-rec", ticket_id: "T-0001", text: "retry" }), () => rt("ok"), { w1: "first-fail" });
    const sp2 = vi.spyOn(fx2.hub.voiceCalls, "taskUpdated");
    const d2 = await fx2.disp("rec-steer");
    await fx2.wb(d2.id, (t) => t?.status === "ready");
    const t2 = await fx2.tkt(d2.id);
    mo(t2, { status: "ready", runEpoch: 2 });
    const e2 = await fx2.entries();
    eq([t2?.recovery, e2.filter(RecE.is).length, extDisp(e2).some((i) => i.text.includes(REC_OK) || i.text.includes("first-fail"))],
      [undefined, 1, false]);
    eq(extLive({
      entries: [e2.find(RecE.is)!],
      docs: {
        "pi.live": {
          run: {}, runFailure: { reason: "model_error", detail: "e" },
          generation: { message: { content: [{ type: "text", text: "[REC" }] } },
          tools: [{ callId: "rec", name: "kulo_inspect", status: "running" }],
        },
        "pi.inbox": { items: [{ content: "q" }] },
      },
    } as never), { busy: true, activeTools: [], queuedCount: 1 });
    eq([
      voiceHistory(await fx2.hub.rootConversation.context(ctx), (t) => t).some((i) => i.text.includes(REC_OK)),
      sp2.mock.calls.some((c) => c[3] === "failed"),
    ], [false, false]);

    const g3 = gate();
    const altTool = (cmd: string) =>
      () => tt("kulo_dispatch", { command_id: cmd, title: "Alt", goal: "g", scope: "s", env_id: "local", supersedes: [{ ticket_id: "T-0001", reason: "alt" }] });
    const fx3 = await runRec(altTool("rep-3"), async () => (await g3.promise, rt("ok")));
    await fx3.disp("orig-3");
    await fx3.wb("T-0002", (t) => t?.status === "running");
    eq((await fx3.tkt("T-0001"))?.status, "failed");
    g3.resolve();
    await fx3.wb("T-0001", (t) => t?.status === "closed");
    eq((await fx3.tkt("T-0001"))?.closure?.replacementTicketId, "T-0002");

    const fx4 = await runRec(altTool("rep-4"), () => repT("blocked", "auth", { question: "authorize backup?" }), { done: "authorize backup?" });
    const sp4 = vi.spyOn(fx4.hub.voiceCalls, "taskUpdated");
    await fx4.disp("orig-4");
    await fx4.wb("T-0002", (t) => t?.waiting?.reason === "coordinator");
    await waitFor(async () => (await fx4.entries()).filter(RelE.is).some((e) => e.data.state === "blocked"));
    await fx4.idle();
    await fx4.wakeW("T-0001", "terminal");
    eq([(await fx4.tkt("T-0001"))?.recovery?.state, sp4.mock.calls.some((c) => c[3] === "failed")], ["exhausted", false]);
  });

  it("6 waiting states, running past deadline, ancestor retirement & persistence", async () => {
    let [notifs, reply] = [0, "still waiting"];
    const fx = await openRec({ fallback: () => ((notifs += 1), reply) });
    const wSpecs = [
      ["queued", undefined, undefined, "排队"],
      ["waiting", "env", "设备离线", "等待设备"],
      ["waiting", "time", "未到时间", "等待约定时间", Date.now() + 3_600_000],
      ["waiting", "external", "外部未返回", "等待外部结果"],
      ["waiting", "project", "项目不可用", "等待项目可用"],
      ["waiting", "connection", "授权未完成", "等待连接授权"],
    ] as const;
    for (const [i, [status, reason, detail, label, until]] of wSpecs.entries()) {
      const waiting = reason ? { reason, since: 1, detail, ...(until ? { until } : {}) } : undefined;
      const [aid, bid, now] = [`WA${i}`, `WB${i}`, Date.now()];
      const beforeR = (await fx.entries()).filter(RelE.is).length;
      const beforeN = notifs;
      const r = recMeta(aid, now);
      await fx.seed({
        [aid]: failT(aid, { recovery: r }),
        [bid]: failT(bid, { supersedes: [aid], status, ...(waiting ? { waiting: waiting as any } : {}), recovery: { ...r }, envId: "offline-dev" }),
      });
      await fx.wakeW(aid, "sleeping");
      await fx.wake(aid, (t) => (t.recovery!.deadlineAt = Date.now() - 1));
      await fx.wb(aid, (t) => t?.recovery?.state === "exhausted");
      await fx.idle();
      const tb = await fx.tkt(bid);
      mo(tb, { status, recovery: { state: "exhausted" } });
      const added = (await fx.entries()).filter(RelE.is).slice(beforeR);
      eq([tb?.waiting, added.length, notifs - beforeN], [waiting, 1, 1]);
      has(added[0]?.data.summary, label);
      if (detail) has(added[0]?.data.summary, detail);
    }

    reply = REC_OK;
    const now = Date.now();
    for (const act of ["running", "pausing"] as const) {
      const [rid, rep] = [`ACT_${act}`, `REP_${act}`];
      const r = recMeta(rid, now, { deadlineAt: now - 1 });
      await fx.seed({ [rid]: failT(rid, { recovery: r }), [rep]: failT(rep, { status: act, supersedes: [rid], recovery: { ...r } }) });
      await fx.wakeW(rid, "sleeping");
      eq((await fx.tkt(rep))?.status, act);
    }

    await fx.seed({ DELAY: failT("DELAY", { recovery: recMeta("DELAY", now, { attempts: 0 }) }) });
    for (const [mut, pred] of [
      [undefined, (t: any) => t?.recovery?.attempts === 1],
      [(t: TicketRecord) => (t.recovery!.nextAttemptAt = Date.now() - 1), (t: any) => t?.recovery?.attempts === 2],
    ] as const) {
      await fx.wake("DELAY", mut);
      await fx.wb("DELAY", pred);
      await fx.idle();
    }
    eq((await fx.tkt("DELAY"))!.recovery?.notifiedAt, undefined);
    await fx.wake("DELAY", (t) => (t.recovery!.deadlineAt = Date.now() - 1));
    await fx.wb("DELAY", (t) => Boolean(t?.recovery?.notifiedAt));
    await fx.closeT("DELAY", "ign:D");
    await rej(fx.hub.retryTicket("DELAY"), "stopped or closed");

    const [rec, r2] = [recMeta("LA", now), recMeta("R1", now)];
    const rF = (id: string, p?: string, ex: Partial<TicketRecord> = {}) =>
      failT(id, { originTopicId: "root", ...(p ? { supersedes: [p] } : {}), ...ex });
    await fx.seed({
      LA: rF("LA", undefined, { recovery: { ...rec } }), LB: rF("LB", "LA", { recovery: { ...rec } }),
      LC: rF("LC", "LB", { recovery: { ...rec, state: "exhausted" } }),
      OTHER: failT("OTHER", { originTopicId: "other-topic", recovery: recMeta("OTHER", now) }),
      R1: rF("R1", undefined, { recovery: { ...r2 } }), R2: rF("R2", "R1", { recovery: { ...r2 } }),
      R3: rF("R3", "R2", { status: "running", recovery: { ...r2 } }),
      BR: rF("BR"), B1: rF("B1", "BR"), B2: rF("B2", "BR", { status: "running" }),
    });
    eq(card((await fx.tkt("LC"))!).supersedes, ["LB"]);
    await fx.closeT("LC", "ign:LC");
    eq(await fx.sts("LA", "LB", "LC"), ["closed", "closed", "closed"]);
    mo(await fx.tkt("OTHER"), { status: "failed", recovery: { state: "recovering" } });

    await fx.hub.stopTicket("R3", "arc", ctx, "stop:R3");
    eq([(await fx.tkt("R1"))?.autoRecoverySuppressed, (await fx.tkt("R2"))?.recovery], [true, undefined]);
    await fx.closeT("R3", "arc:R3", "arc");
    eq(await fx.sts("R1", "R2", "R3"), ["closed", "closed", "closed"]);
    await fx.closeT("B1", "cls:B1");
    eq(await fx.sts("BR", "B2"), ["failed", "running"]);

    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const fxR = await openRec({ fallback: REC_OK });
    const rNow = Date.now();
    const qRec = recMeta("QA", rNow);
    await fxR.seed({
      QA: failT("QA", { recovery: qRec }), QB: failT("QB", { status: "queued", supersedes: ["QA"], recovery: { ...qRec } }),
      IA: failT("IA"), IB: failT("IB", { supersedes: ["IA"], createdAt: 2, recovery: recMeta("IB", rNow, { attempts: 2 }) }),
      IC: failT("IC"), ID: failT("ID", { supersedes: ["IC"], status: "ready", createdAt: 3 }),
      IE: failT("IE"), IF: failT("IF", { supersedes: ["IE"], createdAt: 4 }),
    });
    await fxR.wakeW("QA", "sleeping");
    await fxR.close();
    offset = 600_001;
    const reo = await openRec({ fallback: REC_OK }, fxR.stateDir);
    await reo.wb("QA", (t) => t?.recovery?.state === "exhausted");
    await reo.wb("IF", (t) => Boolean(t?.recovery?.attempts));
    const rs = (await reo.snap()).tickets;
    eq([rs.QB?.status, rs.IF?.recovery], ["queued", rs.IE?.recovery]);
    mo(rs.IA?.recovery, { rootTicketId: "IB", attempts: 2, startedAt: rNow });
    mo(rs.IC, { status: "closed", closure: { replacementTicketId: "ID" } });
  });
});

describe("Timing, Transcript, Display & Workspace", () => {
  it("timing, transcript projection, display settings & workspaces", async () => {
    const mk = (ex: Partial<TicketRecord> = {}) =>
      failT("T1", { status: "queued", createdAt: 100, updatedAt: 100, queuedAt: 100, accumulatedRunningMs: 0, ...ex });
    const step = (c: TicketRecord, steps: Array<[TicketRecord["status"], number]>) => {
      for (const [st, at] of steps) trans(c, st, at);
      return c;
    };
    const run = (steps: Array<[TicketRecord["status"], number]>, ex?: Partial<TicketRecord>) => step(mk(ex), steps);

    const c = run([["running", 1_000], ["pausing", 1_200]]);
    mo(c, { startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    trans(c, "waiting", 1_400);
    eq([c.accumulatedRunningMs, c.startedRunningAt], [400, undefined]);
    mo(step(c, [["queued", 10_000], ["running", 12_000], ["ready", 12_600]]), { accumulatedRunningMs: 1_000, completedAt: 12_600 });
    eq([
      run([["running", 1_000], ["running", 1_600], ["ready", 2_000]]).accumulatedRunningMs,
      run([["pausing", 1_000], ["waiting", 9_000]]).accumulatedRunningMs,
    ], [1_000, 0]);

    const frz = run([["running", 1_000], ["ready", 2_000], ["ready", 9_000]]);
    eq(card(frz).completedAt, 2_000);
    trans(frz, "queued", 10_000);
    eq(frz.completedAt, undefined);
    eq(step(frz, [["running", 11_000], ["failed", 11_500]]).accumulatedRunningMs, 1_500);
    trans(frz, "closed", 12_000);
    mo(run([["running", 1_000], ["ready", 1_500], ["closed", 9_000]]), { completedAt: 1_500, accumulatedRunningMs: 500 });

    const lr = { state: "ready" as const, summary: "ok", at: 2_000 };
    const leg = mk({ status: "ready", accumulatedRunningMs: undefined, queuedAt: undefined, updatedAt: 9_000, latestReport: lr });
    eq([card(leg).completedAt, card(mk({ queuedAt: undefined })).queuedAt, card(mk({ status: "failed", latestReport: lr })).completedAt],
      [2_000, 100, undefined]);
    const live = run([["running", 1_000]]);
    mo(card(live), { queuedAt: 100, startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    live.cleanupPending = true;
    trans(live, "ready", 2_000);
    mo(card(live), { cleanupPending: true, completedAt: 2_000, accumulatedRunningMs: 1_000 });

    const INC = { includeToolResults: true };
    const ent = (id: number, kind: string, model: unknown, createdAt?: number) =>
      ({ id, kind, conversationId: 1, model: [model], ...(createdAt !== undefined ? { createdAt } : {}) }) as any;
    const call = (id: number, cid: string, name = "bash", args: Record<string, unknown> = { command: "pwd" }) =>
      ent(id, "pi.assistant", { role: "assistant", content: [{ type: "toolCall", id: cid, name, arguments: args }], timestamp: 1000 + id });
    const tres = (id: number, cid: string, text: string, isError = false, name = "bash") =>
      ent(id, "pi.tool-result", { role: "toolResult", toolCallId: cid, toolName: name, content: [{ type: "text", text }], isError, timestamp: 1000 + id });
    const ans = (id: number, text = "ok") =>
      ent(id, "pi.assistant", { role: "assistant", content: [{ type: "text", text }], timestamp: 1000 + id });
    const dispE = (id: number, tid: string) =>
      tres(id, `d-${id}`, JSON.stringify({ ticket: { id: tid, title: tid } }), false, "kulo_dispatch");
    const tc0 = (a: any[], i = 0) => a[i]?.toolCalls?.[0];

    eq(extDisp([dispE(10, "T-1"), dispE(11, "T-2"), ans(12)]).map((i) => [i.id, i.role, i.createdAt]), [[10, "dispatch", 1010], [11, "dispatch", 1011], [12, "assistant", 1012]]);
    const ooo = extDisp([call(1, "a"), call(2, "b"), tres(3, "b", "fail", true), tres(4, "a", "/ws"), ans(5)], INC);
    eq([ooo.map((i) => i.id), tc0(ooo, 0)?.result, tc0(ooo, 1)?.result], [
      [1, 2, 5], { text: "/ws", isError: false, createdAt: 1004 }, { text: "fail", isError: true, createdAt: 1003 },
    ]);
    eq([
      extDisp([call(1, "d"), tres(2, "d", "raw")]).every((i) => i.toolCalls?.every((t) => t.result === undefined)),
      tc0(extDisp([call(1, "same"), tres(2, "same", "other", false, "read")], INC))?.result,
    ], [true, undefined]);

    const bndIn = Array.from({ length: 10 }, (_, i) => [call(i * 2 + 1, String(i)), tres(i * 2 + 2, String(i), "line\n".repeat(1000), i === 9)]).flat();
    const bnd = extDisp(bndIn, INC).flatMap((i) => i.toolCalls ?? []);
    eq([bnd.every((t) => t.result!.text.length <= 4096 && t.result!.truncated), bnd.at(-1)?.result],
      [true, { text: "", isError: true, createdAt: 1020, truncated: true }]);
    le(bnd.reduce((s, t) => s + t.result!.text.length, 0), 32_768);

    const cred = "synthetic-task-inspector-credential-0123456789";
    const red = extDisp([
      call(1, "p", "bash", { token: cred, command: "x".repeat(105) + cred }), tres(2, "p", "x".repeat(4090) + cred),
      call(3, "w", "write", { content: "<html>".repeat(500), path: "/workspace/index.html" }),
      call(4, "pa", "bash", { command: `\n  echo ${cred}\nsecond`, path: "/unused" }),
      call(5, "unk", "custom", { contents: "none" }), call(6, "long", "read", { command: " ", file_path: "a".repeat(200) }),
    ], { ...INC, redactToolText: (t) => redSens(t, [cred]) });
    no(JSON.stringify(red), cred);
    has(tc0(red)!.argsSummary, "[已隐藏]");
    has(tc0(red)!.result?.text, "[已隐藏]");
    eq([red.slice(1, 4).map((i) => i.toolCalls?.[0]?.actionSummary), tc0(red, 4)?.actionSummary?.length],
      [["/workspace/index.html", "echo [已隐藏]", undefined], 140]);

    const img = ent(2, "pi.tool-result", { role: "toolResult", toolCallId: "img", toolName: "read", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false, timestamp: 1002 });
    const nonT = extDisp([call(1, "img", "read"), img], INC);
    eq(tc0(nonT)?.result, { text: "", isError: false, createdAt: 1002 });
    no(JSON.stringify(nonT), "AA==");

    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const HK = "completedTaskDisplayHours" as const;
    const mkDoc = () => {
      const d = SetDoc.definition.initial();
      hydrateSet(d, resCfg({ enableLocalEnv: false }));
      return d;
    };
    const updH = (d: ReturnType<typeof mkDoc>, v: unknown, rev = d.revisions.executor) =>
      updBlock(d, "executor", rev, { ...d.executor, [HK]: v });
    const pubH = (d: ReturnType<typeof mkDoc>) => pubSet(d, "/tmp/id").blocks.executor.value[HK];
    const doc = mkDoc();
    delete doc.executor[HK];
    eq(pubH(doc), 3);
    doc.executor[HK] = null;
    hydrateSet(doc, resCfg({ enableLocalEnv: false }));
    eq(pubH(doc), null);
    for (const val of [1, 3, 6, null] as const) {
      const d = mkDoc();
      updH(d, val);
      const { [HK]: _o, ...older } = d.executor;
      updBlock(d, "executor", d.revisions.executor, { ...older, maxConcurrentWorkers: 4 });
      eq(d.executor[HK], val);
    }
    for (const bad of [0, 2, 24, -1, 1.5, "3", true, {}, []])
      thr(() => updH(mkDoc(), bad), "已完成任务显示时长");
    const cas = mkDoc();
    updH(cas, null);
    thr(() => updH(cas, 6, 1), "已被其他操作更新");
    rbSet(cas, cas.snapshots[0]!.revision, cas.globalRevision);
    eq(cas.executor[HK], 3);

    const fxD = await mkHub({ enableLocalEnv: false });
    const exec = fxD.hub.getSettingsView().blocks.executor;
    await fxD.hub.updateSettingsBlock("executor", exec.revision, { ...exec.value, [HK]: null });
    await fxD.close();
    eq((await mkHub({ enableLocalEnv: false, config: { stateDir: fxD.stateDir } })).hub.getSettingsView().blocks.executor.value[HK], null);

    const mkAsst = (id: number, calls: Array<[string, Record<string, unknown>]>) =>
      ent(id, AssistantEntry.kind, { role: "assistant", content: calls.map(([name, args], i) => ({ type: "toolCall", id: `c-${id}-${i}`, name, arguments: args })) }, id * 1000);
    const rd = (p: string): [string, Record<string, unknown>] => ["read", { path: p }];
    eq(collectEv([
      ent(1, "pi.user", { role: "user", content: "/app/data" }, 1),
      mkAsst(2, [rd("/app/data/a.csv"), ["bash", { command: "cat /app/secret" }]]),
      mkAsst(3, [rd("/app/data/a.csv"), ["edit", { path: "/app/output/note.md" }]]),
      mkAsst(4, [rd("relative/file.txt"), ["write", { path: "/app/output/new.md" }]]),
      mkAsst(5, [rd("C:\\work\\data\\sheet.xlsx")]),
    ]), ["/app/data/a.csv", "/app/output/note.md", "C:\\work\\data\\sheet.xlsx"]);
    const sens = ["/app/.kulo-env/token", "/app/.kulo-state/kulo-state.sqlite", "/app/data/\u0007bell", "/app/keys/sk-live-SECRET.txt", "/app/data/ok.txt"];
    eq(collectEv([mkAsst(2, sens.map(rd))], { redact: (t) => t.replace(/sk-live-[A-Z]+/g, "[REDACTED]") }), ["/app/data/ok.txt"]);
    const cap = collectEv([mkAsst(2, Array.from({ length: 60 }, (_, i) => rd(`/app/data/file-${i}.txt`)))]);
    eq([cap.length, fmtEv(cap).length <= 2_010, fmtEv([])], [MAX_EV, true, ""]);

    for (const [texts, exp, ex] of [
      [["Audit `/app/data/packet/manifest.csv` and /app/data/packet/notes.md."], { kind: "inferred", dir: "/app/data/packet" }],
      [["Compare"], { kind: "inferred", dir: "/app" }, { coordinatorReadPaths: ["/app/mail/a.eml", "/app/data/rates.json"] }],
      [["Read /etc/passwd and /app/../etc/shadow"], { kind: "default" }, { isRemoteDedicatedRoot: false }],
      [["Find packet"], { kind: "env_root_readonly", dir: "/app" }, { isRemoteDedicatedRoot: true }],
      [["Write /app/out.md"], { kind: "default" }, { isReadOnly: false, coordinatorReadPaths: ["/app/in.csv"], isRemoteDedicatedRoot: true }],
      [["C:\\kulo\\work\\data\\a.xlsx C:\\kulo\\work\\data\\b.txt"], { kind: "inferred", dir: "C:\\kulo\\work\\data" }, { envRootDir: "C:\\kulo\\work" }],
    ] as Array<[string[], Record<string, unknown>, Record<string, unknown>?]>) {
      eq(inferWs({ envRootDir: "/app", isReadOnly: true, texts, ...ex } as any), exp);
    }
    eq(extPaths("See https://example.com/docs/page and 1/2 cup; use /srv/app/config.yaml."), ["/srv/app/config.yaml"]);
    eq([isDedRoot({ isLocal: false, rootDir: "/app" }), isDedRoot({ isLocal: true, rootDir: "/app" }), isDedRoot({ isLocal: false, rootDir: "D:\\kulo" })],
      [true, false, true]);
    for (const rootDir of ["/", "/home/dev", "/Users/dev", "/root", "/etc", "/tmp/x", "C:\\Users\\dev", undefined]) {
      eq(isDedRoot({ isLocal: false, rootDir }), false);
    }

    vi.restoreAllMocks();
    const roRoot = tmpDir();
    wf(j(roRoot, "data", "file.txt"), "x");
    okFn(() => assertRo(roRoot, j(roRoot, "data")));
    okFn(() => assertRo(roRoot, j(roRoot, "table", "T-0001-research")));
    thr(() => assertRo(roRoot, j(roRoot, "missing")), /does not exist on target Env/);
    thr(() => assertRo(roRoot, j(roRoot, "data", "file.txt")), /does not exist on target Env/);
  });
});
