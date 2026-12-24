import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage as fam, fauxProvider as fp, fauxText as ft,
  type TranscriptContext } from "@earendil-works/pi-ai";
import { transformMessages as xform } from "@earendil-works/pi-ai/api/transform-messages";
import { AgentDoc, AssistantEntry, Harness, MemoryStorage, ToolResultEntry, createRegistry,
  defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import type { EnvManager } from "@kulo/env";
import { describeKuloError as descErr, redactSensitiveText as redSens,
  type ExternalAgentRequest, type SubagentRecord, type TicketCardView, type TicketRecord,
  type TopicSummary } from "@kulo/protocol";
import { KuloStateDoc as StateDoc, WorkerRecoveryEntry as RecE, WorkerRelayEntry as RelE,
  closeSettledTicketsForDeletedTopic as closeDel, computeSlotSummary, hasActiveSubagents,
  isTicketUnfinished, listSortedTopics, releaseProjectWrite, releaseSlot,
  ticketsShareWriteScope, toTicketCardView, transitionTicketStatus as trans, tryClaimSlot,
  type KuloDurableState } from "../packages/hub/src/state.js";
import { resolveWorkerEffectiveModel as effModel,
  toTicketCardView as cardView } from "../packages/hub/src/ticket-card-view.js";
import { classifyQuotaPauseFromExternalFailure as extQuota,
  classifyQuotaPauseFromUnanswered as unansQuota, downgradeQuotaWaitingToUser as downgradeQ,
  sanitizeTicketQuotaText as sanQuota } from "../packages/hub/src/ticket-quota-pause.js";
import { assertReadOnlyWorkspaceExists as assertRo} from "../packages/env/src/agent-stream-spawn.js";
import { ActionConfirmationsDoc as ConfDoc, buildTicketDecisionCard as buildDec,
  ticketDecisionFingerprint as decFp } from "../packages/hub/src/action-confirmations.js";
import { resolveHubConfig as resCfg } from "../packages/hub/src/config.js";
import { DeliveryReceiptDoc as RcptDoc,
  clientDeliveryIntent as delIntent } from "../packages/hub/src/delivery-receipts.js";
import { MAX_EVIDENCE_PATHS as MAX_EV, collectCoordinatorEvidencePaths as collectEv,
  extractAbsolutePaths as extPaths, formatEvidenceManifest as fmtEv, inferDispatchWorkspace as inferWs,
  isDedicatedRemoteRoot as isDedRoot, scheduleNextRepeatInTx } from "../packages/hub/src/ticket-dispatch.js";
import { extractDisplayMessages as extDisp,
  extractLiveState as extLive } from "../packages/hub/src/hub.js";
import { prepareNativeReplay as prepReplay,
  nativeContentHash as natHash } from "../packages/hub/src/model-native-tools.js";
import { buildExternalAgentPrompt, reconcileConsumedResumeState } from "../packages/hub/src/prompts/external-agent.js";
import { KuloProjectsDoc as ProjDoc } from "../packages/hub/src/projects.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { KuloSettingsDoc as SetDoc, applySettingsBlockUpdate as updBlock,
  hydrateSettingsFromConfig as hydrateSet, rollbackSettingsToSnapshot as rbSet,
  toPublicSettingsView as pubSet } from "../packages/hub/src/settings.js";
import { assertRecoveryGuard as recGuard, beginTicketRecovery as beginRec,
  createFailureRecoveryTask as mkRecTask, recoveryLeaf as recLeaf,
  resolveSupersededTickets as resSup } from "../packages/hub/src/task-recovery.js";
import { TicketReconciler as Reconciler } from "../packages/hub/src/ticket-reconciler.js";
import { UiCardsDoc as UiDoc } from "../packages/hub/src/ui-cards.js";
import type { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import { VoiceTranscriptEntry as VoiceE } from "../packages/hub/src/voice-transcripts.js";
import { taskNeedsAttention as needsAttn, taskStatusLabel as statusLbl,
  visibleTaskCards as visCards } from "../packages/web/src/features/tasks/task-model.js";
import { allUserText, createHubFixture as mkHub, createScriptedModels, reportTurn as rt,
  sendAndWait as sendW, textTurn, toolResultText, toolResults, toolTurn as tt,
  waitForTicketStatus as waitSt, type ScriptedHandler } from "./helpers/hub-harness.js";
import { saveClientMember, saveFixtureMember, fixtureStagedDir } from "./helpers/fixture-member.js";
import { defaultMockRolesAndClients, installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate as gate, registerCleanup as cleanup, stubEnv, useTempDir as tmpDir, waitFor,
  writeFile as wf } from "./helpers/temp-env.js";

const j = path.join;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [O, A, L] = ["openai", "anthropic-cloud", "local-ollama"] as const;
const [G4, G4M, CS4, CO4, QW] = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4", "claude-opus-4",
  "qwen2.5-coder:32b"] as const;
const [U_O, U_A, U_L] = ["https://api.openai.com/v1", "https://api.anthropic.com/v1",
  "http://127.0.0.1:11434/v1"];
const SUB_ERR = '{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit"}}';
const [REC_OK, DEL_REASON] = ["[RECOVERY_OK]", "会话已删除"];
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();
const noop = () => {};
const anoop = async () => {};
const [eq, mo, has, no, le, thr, okFn] = [(a: unknown, b: unknown) => expect(a).toEqual(b),
  (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b),
  (a: unknown, b: string) => expect(a).toContain(b), (a: unknown, b: string) => expect(a).not.toContain(b),
  (a: number, b: number) => expect(a).toBeLessThanOrEqual(b),
  (fn: () => unknown, e: string | RegExp) => expect(fn).toThrow(e),
  (fn: () => unknown) => expect(fn).not.toThrow(),];
const rej = (p: Promise<unknown>, e: string | RegExp | Record<string, unknown>) => typeof e === "string" ||
    e instanceof RegExp ? expect(p).rejects.toThrow(e) : expect(p).rejects.toMatchObject(e);
const card = (t: TicketRecord) => cardView(t, {});
const repT = (state: string, summary: string, ex: Record<string,
  unknown> = {}) => tt("kulo_report", { state, summary, ...ex });
afterEach(() => vi.restoreAllMocks());

const multiCfg = {maxConcurrentWorkers: 2, model: {
    baseUrl: U_O, apiMode: "openai-completions" as const, defaultProvider: O, defaultModel: G4,
      thinkingLevel: "off" as const, customProviders: [
      { id: A, name: "Anthropic", api: "anthropic-messages" as const, baseUrl: U_A,
        models: [{ id: CS4 }, { id: CO4 }] },
      { id: L, name: "Ollama", api: "openai-completions" as const, baseUrl: U_L,
        models: [{ id: QW }] },],},};

function multiModels(h: Record<string, (req: any, m: string) => any>) {
  const models = createModels();
  for (const [pid, mids, url] of [[O, [G4, G4M], U_O], [A, [CS4, CO4], U_A],
    [L, [QW], U_L]] as const) {
    const f = fp({ provider: pid, models: mids.map((id) => ({ id })) });
    f.setResponses(Array.from({ length: 64 },
      () => (r) => (h[pid] ?? h.default!)(r, mids[0]!)));
    models.setProvider(f.provider);
    mids.forEach((id) => {
      const m = models.getModel(pid, id);
      m && ((m as { baseUrl: string }).baseUrl = url);});}
  return models;}

const failT = (id: string, over: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: id, goal: "g", scope: "/ws", role: "coder", status: "failed",
  envId: "local", workspaceDir: "/ws", workerConversationId: 2, runEpoch: 1, createdAt: 1,
    updatedAt: 1, ...over, });
const mkT = (id: string, over: Partial<TicketRecord> = {}) => failT(id, {
  role: "scout", status: "ready", workerConversationId: 10, originConversationId: 2,
    originTopicId: "topic-a", createdAt: 100, updatedAt: 100, ...over,});
const recMeta = (root: string, now: number,
  over: Partial<NonNullable<TicketRecord["recovery"]>> = {}) =>
  ({ state: "recovering" as const, attempts: 1, startedAt: now, deadlineAt: now + 600_000,
    rootTicketId: root, ...over });
const mkState = (...tickets: TicketRecord[]): KuloDurableState => ({ nextTicketNumber: tickets.length + 1,
    tickets: Object.fromEntries(tickets.map((t) => [t.id, t])), commandIndex: {},
    conversationToTicket: {}, slots: { holders: [] } });
const mkDiff = (over: Record<string, unknown> = {}) =>
  ({ hasChanges: true, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", totalFiles: 1, digest: "sha256:t",
    truncated: false, ...over });
const recTask = mkRecTask({ review: async () => {
  throw new Error("Unregistered"); } });

const mkExtAgents = (includeReadOnly = true) => {
  const ext = defaultMockRolesAndClients({ includeReadOnly });
  return {
    roles: Object.fromEntries(
      Object.entries(ext.roles).map(([id, role]) => [id, { ...role, dispatchPolicy: undefined }]),
    ),
    externalClients: ext.externalClients,
  };
};

const scriptedToExtRun = (getHub: () => any, worker: ScriptedHandler = "ok") => async (run: MockExternalRunHelpers) => {
  const out = typeof worker === "function" ? await worker({} as any, { attempt: run.run.runEpoch } as any) : worker;
  if (run.run.state !== "running") return;
  const callRep = async (args: Record<string, unknown>) => {
    if (run.req.taskTools !== false && run.run.state === "running") {
      await run.callHubTool(getHub(), "kulo_task_report", args);
    }
  };
  if (typeof out === "string") {
    await callRep({ state: "ready", summary: out || "ok" });
    if (run.run.state === "running") run.finish("completed");
    return;
  }
  const content = Array.isArray((out as any)?.content) ? (out as any).content : [];
  const rep = content.find((b: any) => b?.type === "toolCall" && b?.name === "kulo_report");
  if (rep?.arguments) {
    await callRep(rep.arguments);
    if (run.run.state === "running") run.finish("completed");
    return;
  }
  const txt = content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n") || "ok";
  await callRep({ state: "ready", summary: txt });
  if (run.run.state === "running") run.finish("completed");
};

async function openFx(
  opts: Parameters<typeof mkHub>[0] & {
    onExternalRun?: (run: MockExternalRunHelpers, hub: any) => void | Promise<void>;
    mockExternal?: boolean;
  } = {},
) {
  const { onExternalRun, mockExternal = true, config: rawCfg, ...hubOpts } = opts;
  const extCfg = mkExtAgents(true);
  const fx = await mkHub({
    enableLocalEnv: true,
    ...hubOpts,
    config: {
      ...extCfg,
      ...rawCfg,
      roles: rawCfg?.roles ?? extCfg.roles,
      externalClients: rawCfg?.externalClients ?? extCfg.externalClients,
    },
  });
  const { hub } = fx;
  if (mockExternal) {
    installMockExternalWorker(hub, {
      confirmSelectedModel: true,
      onRun: (run) => onExternalRun ? onExternalRun(run, hub) : scriptedToExtRun(() => hub, opts.worker ?? "ok")(run),
    });
  }
  const doc = (D: any,
    k?: any) => (k === undefined ? hub.harness.snapshot(D, ctx) : hub.harness.snapshot(D, k, ctx));
  const snap = async () => (await doc(StateDoc))! as KuloDurableState;
  const tkt = async (id: string) => (await snap()).tickets[id];
  const edit = (fn: (s: KuloDurableState) => void) => hub.harness.commit(async (tx) => fn(await tx.doc(StateDoc)),
    ctx);
  const editT = (id: string, fn: (t: TicketRecord,
      s: KuloDurableState) => void) => edit((s) => fn(s.tickets[id]!, s));
  const seed = (ts: Record<string, TicketRecord>) => edit((s) => Object.assign(s.tickets, ts));
  let defaultMember: ReturnType<typeof saveFixtureMember> | undefined;
  const disp = async (commandId: string, ex: Record<string, unknown> = {}) => {
    const memberId = ex.memberId ?? (await (defaultMember ??= saveFixtureMember(hub))).id;
    return hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "s", memberId, ...ex } as never, ctx);
  };
  const closeT = (ticketId: string, commandId: string,
    reason = "ign") => hub.closeTicket({ ticketId, commandId, kind: "obsolete", reason });
  const idle = () => hub.rootConversation.waitForIdle(ctx);
  const entries = async () => (await hub.rootConversation.context(ctx)).entries;
  const waitTkt = (id: string, pred: (t: TicketRecord) => boolean,
    ms = 10_000) => waitFor(async () => {
    const t = await tkt(id);
    return t && pred(t) ? t : undefined;}, ms);
  const waitReady = (id: string) => waitSt(hub, id, "ready", { timeoutMs: 10_000 });
  const setQuota = (id: string, kind: "provider_quota" | "external_quota",
    detail: string) => editT(id, (t) => {
    const now = Date.now();
    Object.assign(t, { status: "waiting", waiting: { reason: "quota", since: now, detail },
      quotaPause: { kind, provider: O, modelId: G4, errorMessage: detail, pausedAt: now } });});
  const wake = async (id: string, change?: (t: TicketRecord) => void) => {
    const tid = await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(StateDoc)).tickets[id]!;
      change?.(t);
      return tx.createTask(recTask, { ticketId: id, startedAt: t.recovery!.startedAt },
        { ownership: { kind: "conversation" }, conversationId: hub.rootConversation.id,
          background: true });
    }, ctx);
    hub.harness.resume();
    return tid;};
  const wakeW = async (id: string, status: "sleeping" | "terminal",
    change?: (t: TicketRecord) => void) => {
    const tid = await wake(id, change);
    await waitFor(async () => (await hub.harness.commit((tx) => tx.task(tid),
      ctx))?.state.status === status);};
  const wb = (id: string, pred: (t: any) => boolean) => waitFor(
      async () => pred((await hub.getBoardSnapshot()).tickets.find((t) => t.id === id)));
  const sts = async (...ids: string[]) => {
    const t = (await snap()).tickets;
    return ids.map((id) => t[id]?.status);};
  return { ...fx, doc, snap, tkt, edit, editT, seed, disp, closeT, idle, entries, waitTkt,
    waitReady, setQuota, wake, wakeW, wb, sts };}

const openMulti = (h: Record<string, (req: any, m: string) => any>,
  ex: Parameters<typeof openFx>[0] = {}) =>
  openFx({ config: multiCfg, models: multiModels(h), ...ex });
const openRec = (h: Parameters<typeof openFx>[0], stateDir?: string) =>
  openFx({ ...(stateDir ? { config: { stateDir } } : {}), ...h });

function failOnce<T extends object, K extends keyof T>(obj: T, key: K, msg: string) {
  const orig = (obj[key] as any).bind(obj);
  let fail = true;
  return vi.spyOn(obj, key as never).mockImplementation((async (...a: unknown[]) => {
    if (!fail)
    return orig(...a);
    fail = false;
    throw new Error(msg);}) as never);}

describe("Quota, Arbiter, Replay & Rollback", () => {
  it("quota/rate_limit, Arbiter precedence & external quota", () => {
    const kindOf = (d: string) => descErr({ reason: "model_error", detail: `429 ${d}` }).kind;
    const ej = (k: string, v: string,
      m = "Limit") => `{"error":{"${k}":"${v}","message":"${m}"}}`;
    [SUB_ERR, ej("type", "usage_limit_reached"), ej("type", "GoUsageLimitError"),
        ej("type", "FreeUsageLimitError"), "Monthly usage limit reached", "Workspace is out of budget",
        "You have reached your specified API usage limits.", ej("code", "1308", "Rate limit reached"),
    ].forEach((d) => eq(kindOf(d), "quota"));
    eq(kindOf(ej("type", "rate_limit_error", "Too many")), "rate_limit");

    const defM = { provider: O, modelId: G4M, thinkingLevel: "low" as const };
    const roleP = { provider: O, modelId: G4, thinkingLevel: "medium" as const };
    const esc = (runEpoch: number, provider: string, modelId: string, tl?: "high" | "xhigh",
      reason = "doom_loop") => ({ runEpoch, activatedAtTurn: 5, reason,
        escalatedModel: { provider, modelId, ...(tl ? { thinkingLevel: tl } : {}) } });
    for (const [ticket, rp, provider, modelId, thinkingLevel, explicitThinking, source] of [
      [{ providerOverride: A, modelOverride: CO4, thinkingOverride: "high", runEpoch: 2,
        modelEscalation: esc(2, O, "o3", "xhigh") }, roleP, A, CO4, "high", true, "user_override"],
      [{ runEpoch: 2, modelEscalation: esc(2, A, CO4, "high") }, roleP, A, CO4, "high", true,
        "escalation"],
      [{ runEpoch: 3, modelEscalation: esc(2, A, CO4, undefined, "old") }, roleP, O, G4,
        "medium", true, "role_preset"],
      [{ runEpoch: 1 }, { thinkingLevel: "auto" }, O, G4M, "low", false,
        "default"],] as const) {
      eq(effModel({ ticket: ticket as any, rolePreset: rp as any, defaultModel: defM }),
        { provider, modelId, thinkingLevel, explicitThinking, source });}
    const extT = { id: "T-0099", role: "client:codex:local",
      externalExecution: { binding: { kind: "codex", envId: "local" },
        modelId: "gpt-5-codex" } } as any;
    mo(extQuota({ ticket: extT, error: "429 You have reached your specified API usage limits",
      now: 12345 }),
      { kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex",
        pausedAt: 12345 });});

  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const baseM = { reasoning: true, input: ["text", "image"], cost: zero, maxTokens: 16_384 };
  const vendors: Record<string, any> = Object.fromEntries([
    ["openai", "gpt-5.4", "GPT", "openai-responses", O, U_O, 200_000],
    ["anthropic", CS4, "Claude", "anthropic-messages", "anthropic", U_A, 200_000],
    ["google", "gemini-2.5-pro", "Gemini", "google-generative-ai", "google",
      "https://generativelanguage.googleapis.com", 1_000_000],
  ].map(([k, id, name, api, provider, baseUrl, contextWindow]) => [k,
    { ...baseM, id, name, api, provider, baseUrl, contextWindow }]));
  const vKeys = ["openai", "anthropic", "google"] as const;

  it.each(vKeys.flatMap((a) => vKeys.filter((b) => b !== a).map((b) => [a,
    b] as const)))("scrubs thinking/signatures %s -> %s", (fromK, toK) => {
    const [fm, tm] = [vendors[fromK], vendors[toK]];
    const longId = `call_${"a".repeat(80)}|item_${"b".repeat(40)}`;
    const content: any[] = [{ type: "thinking", thinking: "PRIVATE_COT",
      thinkingSignature: "c2ln" },
      { type: "text", text: "Check", textSignature: "dGV4dA==" },
      { type: "toolCall", id: longId, name: "read", arguments: { path: "README.md" },
        thoughtSignature: "dGhvdWdodA==" },];
    const nat = fm.api === "anthropic-messages"
      ? { kuloNativeContent: { version: 1, provider: fm.provider, api: fm.api, model: fm.id,
        contentHash: natHash(content), blocks: [{ type: "text", text: "Check" }] } } : {};
    const msgs: any[] = [{ role: "user", content: "Inspect", timestamp: 900 },
      { role: "assistant", content, api: fm.api, provider: fm.provider, model: fm.id,
        usage: { ...zero, input: 10, output: 10, totalTokens: 20,
        cost: { ...zero, total: 0 } }, stopReason: "toolUse", timestamp: 1000, ...nat },
      { role: "toolResult", toolCallId: longId, toolName: "read",
        content: [{ type: "text", text: "# Kulo" }], isError: false, timestamp: 1100 },];
    const replay = prepReplay({ messages: msgs }, tm);
    eq(replay.active, false);
    replay.release();
    const out = xform(msgs, tm, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64));
    const oa = out.find((m) => m.role === "assistant") as any;
    eq(oa.content.some((b: any) => b.type === "thinking"), false);
    expect(JSON.stringify(oa.content)).not.toMatch(/PRIVATE_COT|textSignature|thoughtSignature/);
    const oc = oa.content.find((b: any) => b.type === "toolCall");
    le(oc?.id.length ?? 0, 64);
    eq((out.find((m) => m.role === "toolResult") as any)?.toolCallId, oc?.id);});

  it("downgrades waiting(quota) & redacts secrets before commit", async () => {
    const sen = "sk-test-sentinel-rollback-9876543210";
    const st = mkState(mkT("T-0001",
      {status: "waiting", waiting: { reason: "quota", since: 1000,
        detail: `429 insufficient_quota with ${sen}` },
      quotaPause: { kind: "provider_quota", provider: O, modelId: G4,
        errorMessage: `429 ${sen}`, pausedAt: 1000 },}));
    eq(downgradeQ(st).downgradedTicketIds, ["T-0001"]);
    const dg = st.tickets["T-0001"]!;
    eq([dg.waiting?.reason, dg.quotaPause], ["user", undefined]);
    has(dg.waiting?.detail, "额度暂停");
    no(dg.waiting?.detail, sen);
    eq([needsAttn(card(dg)), statusLbl(card(dg))], [true, "等待确认"]);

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
      const pause = unansQuota({ ticket: live, unansweredReason: "model_error",
        unansweredDetail: rawErr, redact, now })!;
      eq(pause.kind, "provider_quota");
      live.quotaPause = pause;
      live.waiting = { reason: "quota", since: now, detail: pause.errorMessage };
      live.runHealthStuck = { kind: "doom_loop",
        reason: sanQuota(`stuck ${apiKey} ${vault}`, redact), at: now };
    }), undefined);
    const stored = (await fx.tkt(tc.id))!;
    le(stored.quotaPause!.errorMessage.length, 240);
    expect(JSON.stringify(stored)).not.toMatch(secRe);});});

describe("Hub Quota Pause, Override, Cap & Stuck", () => {
  it("resumes a real API quota pause under the pinned member without changing provider or model", async () => {
    const models = [{ id: "kulo-chat" }, { id: "member-model" }];
    const fx = await mkHub({
      enableLocalEnv: true, scripted: { models }, config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
      orchestrator: "收到", worker: [
        fam([], { stopReason: "error", errorMessage: `429 ${SUB_ERR}` }),
        rt("已按原任务完成"),
      ],
    });
    const { hub } = fx;
    const member = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "", assistant: {
      defaultProvider: "openai", defaultModel: "member-model", thinkingLevel: "off",
    } });
    const { id } = await hub.dispatchTicket({ commandId: "quota-member", title: "核对", goal: "核对范围", scope: "文档", memberId: member.id });
    const get = async () => (await hub.harness.snapshot(StateDoc, ctx))!.tickets[id]!;
    await waitFor(async () => (await get()).waiting?.reason === "quota", { timeoutMs: 9000, diagnose: async () => (await get()).latestReport });
    const paused = await get();
    mo(paused.quotaPause, { kind: "provider_quota", provider: "openai", modelId: "member-model" });
    for (const override of [{ modelId: "kulo-chat" }, { provider: "client:other" }, { thinkingLevel: "high" as const }]) {
      await rej(hub.resumeTicketWithOverride(id, override, ctx), { code: "member_binding_conflict" });
    }
    const resume = () => hub.resumeTicketWithOverride(id, { commandId: "quota-continue" }, ctx);
    eq((await resume()).resumed, true);
    eq((await resume()).resumed, false);
    await waitSt(hub, id, "ready");
    const done = await get();
    mo(done, { runEpoch: 2, memberExecution: paused.memberExecution, workerConversationId: paused.workerConversationId });
    eq([done.quotaPause, done.modelOverride, done.providerOverride], [undefined, undefined, undefined]);
    eq(fx.scripted!.calls.filter(c => c.role === "worker").map(c => c.modelId), ["member-model", "member-model"]);
  });

  it("429 pause, reconciler guard and HTTP resume dedup preserve the selected member and model", async () => {
    let [attempt1, cIdx] = [0, 0];
    const [M1, M2, M3] = ["gpt-5-codex", "gpt-5-codex-mini", "gpt-5.1-codex"];
    const resumedModels: string[] = [];
    const fx = await openMulti(
      { default: () => rt("ok") },
      {
        http: true,
        onExternalRun: async (run, hub) => {
          cIdx += 1;
          if (run.run.runEpoch === 1) {
            attempt1 += 1;
            run.setStagedDiff(mkDiff({ modified: ["app.ts"] }), await fixtureStagedDir(hub, run.run.taskId));
            run.finish("failed", `429 ${SUB_ERR}`);
            return;
          }
          resumedModels.push(run.req.modelId ?? "");
          await run.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "ok" });
          run.finish("completed");
        },
      },
    );
    const { hub } = fx;
    const { harness, envManager, projects, connectionManager } = hub;
    const cId = `codex:${envManager.localEnvId}`;
    const member = await saveClientMember(hub, "Coder", {
      ...mockChatClient("codex"), models: [M1, M2, M3].map(id => ({ id, name: id, efforts: ["low", "high"], effortCapability: "supported" })),
    });
    const pDir = tmpDir();
    wf(j(pDir, "app.ts"), "export const v = 1;\n");
    const proj = await projects.create({ commandId: "p-q1", name: "Q",
      deviceId: envManager.localEnvId, workspaceDir: pDir }, ctx);
    const d = await fx.disp("cmd-q-1",
      { memberId: member.id, projectId: proj.id, workspaceMode: "staged" });
    await fx.waitTkt(d.id, (t) => t.status === "waiting" && t.waiting?.reason === "quota");
    expect(attempt1).toBeGreaterThanOrEqual(1);

    const ps = await fx.snap();
    mo(ps.tickets[d.id]!.quotaPause, { kind: "external_quota", modelId: M1, externalClientId: cId });
    eq([ps.tickets[d.id]!.recovery, ps.slots.holders.includes(d.id),
      ps.slots.writeHolders?.includes(d.id)], [undefined, false, true]);

    const before = attempt1;
    let steers = 0;
    const noF = () => false;
    const probe = new Reconciler({harness, envManager, projects, connectionManager,
      runtimeGates: { isClosed: noF, isRecovering: noF, isHandoverBarrierActive: noF,
        resumeIfNotRecovering: noop, broadcastTickets: anoop,
          recordTicketOutwardAction: anoop }, ports: {
        watchdog: { untrack: noop }, computer: { buildTicketSessionCleanupTasks: () => [] },
          hostActions: { relayRequest: anoop },
            connectionsBridge: { resumeConnectionDecision: anoop },
          stagedApply: { discardTicketStagedWorkspace: async () => false },
        mediaJobs: () => hub.mediaJobs, workerTicketTask: {} as never,
          notifyInlineWaiters: noop, ensureTopicWatchedByConversation: anoop, broadcastProjects: anoop,
        steerTicket: async () => { steers += 1;
          throw new Error("must not auto-wake"); },},});
    await fx.editT(d.id, (t) => (t.wakePending = true));
    await probe.queueWaitReconcile();
    await probe.queueEnvReconcile();
    await probe.resumeWaitingTicket(d.id, ctx);
    eq([steers, attempt1, cIdx >= 1], [0, before, true]);
    await fx.editT(d.id, (t) => (t.wakePending = undefined));

    const rPath = `/api/tickets/${encodeURIComponent(d.id)}/resume-override`;
    const postDup = async (body: Record<string, unknown>) => {
      const [a, b] = await Promise.all([fx.api!.post<any>(rPath, body), fx.api!.post<any>(rPath, body)]);
      eq([a.status, b.status, Number(a.data.resumed) + Number(b.data.resumed)], [200, 200, 1]);};
    for (const body of [{ modelId: M2 }, { thinkingLevel: "low" }, { provider: "codex" }]) {
      mo(await fx.api!.post<any>(rPath, body), { status: 409, data: { code: "member_binding_conflict" } });
    }
    eq(attempt1, 1);
    await postDup({ commandId: "res-1", modelId: M1, provider: cId });
    const done = await fx.waitReady(d.id);
    mo(done, { runEpoch: 2, memberExecution: { memberId: member.id } });
    eq([done.quotaPause, done.externalExecution?.modelId, resumedModels], [undefined, M1, [M1]]);
    await fx.setQuota(d.id, "external_quota", "Monthly limit");
    await postDup({ commandId: "res-2" });
    const done3 = await fx.waitReady(d.id);
    eq([done3.runEpoch, resumedModels], [3, [M1, M1]]);});

  it("external ACP quota, project rev & stuck escalation", async () => {
    let strong = 0;
    const [M1, M2] = ["gpt-5-codex", "gpt-5-codex-mini"];
    const extReqs: ExternalAgentRequest[] = [];
    let extAttempt = 0;
    const stagedDiff = mkDiff({ added: ["new.ts"], digest: "sha256:e" });
    const fx = await openMulti(
      { [L]: () => rt("local ok"), [A]: () => rt("strong ok"), default: () => fam(ft("ok")) },
      {
        onExternalRun: async (run, hub) => {
          extReqs.push(run.req);
          if (run.run.taskId === "T-0001" && extAttempt === 0) {
            extAttempt += 1;
            run.setStagedDiff(stagedDiff, await fixtureStagedDir(hub, run.run.taskId));
            run.finish("failed", '429 {"error":{"code":"1308","message":"Weekly limit"}}');
            return;
          }
          if (run.run.taskId === "T-0001") {
            extAttempt += 1;
            run.setStagedDiff(stagedDiff, await fixtureStagedDir(hub, run.run.taskId));
            await run.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "Done" });
            run.finish("completed");
            return;
          }
          if (run.run.runEpoch === 1) {
            await run.callHubTool(hub, "kulo_task_report", { state: "blocked", summary: "need strong", question: "upgrade?" });
            run.finish("completed");
            return;
          }
          strong += 1;
          await run.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "strong ok" });
          run.finish("completed");
        },
      },
    );
    const { hub } = fx;
    const localId = hub.envManager.localEnvId;
    const resOv = (id: string, body: any) => hub.resumeTicketWithOverride(id, body, ctx);
    const resumeOk = async (id: string,
      body: any) => (eq((await resOv(id, body)).resumed, true), fx.waitReady(id));

    const member = await saveClientMember(hub, "Coder", {
      ...mockChatClient("codex"), models: [
        { id: M1, name: "Codex", efforts: ["low", "high"], effortCapability: "supported" },
        { id: M2, name: "Mini", efforts: [], effortCapability: "unsupported" },
      ],
    });
    const stagedProject = await hub.projects.create({ commandId: "proj-ext-q", name: "Quota",
      deviceId: localId, workspaceDir: tmpDir() }, ctx);
    const extC = await fx.disp("cmd-ext-q", { memberId: member.id, projectId: stagedProject.id, workspaceMode: "staged" });
    const extP = await fx.waitTkt(extC.id, (t) => t.waiting?.reason === "quota");
    eq([extP.quotaPause?.kind, extP.recovery,
      extP.externalExecution?.stagedDiff?.hasChanges], ["external_quota", undefined, true]);

    await rej(resOv(extC.id, { provider: O, modelId: G4 }),
      { status: 409, code: "member_binding_conflict" });
    await rej(resOv(extC.id, { modelId: M2 }), { status: 409, code: "member_binding_conflict" });
    const extD = await resumeOk(extC.id, { commandId: "ext-res-1" });
    eq([extD.externalExecution?.modelId, extReqs[1]?.modelId], [M1, M1]);

    const proj = await hub.projects.create({ commandId: "proj-cap", name: "Cap",
      deviceId: localId, workspaceDir: tmpDir() }, ctx);
    const capC = await fx.disp("cmd-cap", { memberId: member.id, projectId: proj.id });
    await fx.waitTkt(capC.id, (t) => t.status === "waiting");
    await fx.setQuota(capC.id, "external_quota", "quota");

    // Project revision conflict on resume-override for built-in and external tickets
    const lpbConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await fx.seed({
      "T-LPB": mkT("T-LPB", {
        role: "coder", envId: localId, autoRecoverySuppressed: true, projectId: proj.id,
        workerConversationId: Number(lpbConv.id), originConversationId: Number(hub.rootConversation.id),
        originTopicId: "root", directoryId: proj.directoryId, grantRevision: proj.grantRevision,
        workspaceDir: proj.workspaceDir, projectRevision: proj.revision,
        status: "waiting", waiting: { reason: "quota", since: 1, detail: "quota" },
        quotaPause: { kind: "provider_quota", provider: O, modelId: G4, errorMessage: "quota", pausedAt: 1 },
      }),
    });
    const bump = (d: number) => hub.harness.commit(
      async (tx) => { (await tx.doc(ProjDoc)).projects[proj.id]!.revision += d; }, ctx);
    await bump(1);
    await rej(resOv("T-LPB", { provider: L, modelId: QW }),
      { status: 409, code: "project_revision_changed" });
    await bump(-1);
    mo(await resOv("T-LPB", { commandId: "res-loc", provider: L, modelId: QW }), { resumed: true });
    await hub.stopTicket("T-LPB", "done", ctx);

    await bump(1);
    await rej(resOv(capC.id, { modelId: M2 }),
      { status: 409, code: "project_revision_changed" });
    await bump(-1);
    await resumeOk(capC.id, { commandId: "res-rel" });

    const stuckC = await fx.disp("cmd-stuck", { memberId: member.id });
    await fx.waitTkt(stuckC.id, (t) => t.status === "waiting");
    await fx.editT(stuckC.id, (t) => (t.runHealthStuck = { kind: "doom_loop", reason: "stuck",
      detectedAt: Date.now() }));
    await rej(resOv(stuckC.id, { modelId: M2 }), { code: "member_binding_conflict" });
    const stuckD = await resumeOk(stuckC.id, { commandId: "esc-1" });
    mo(stuckD, { externalExecution: { modelId: M1 } });
    eq([stuckD.runHealthStuck, strong >= 1], [undefined, true]);});});

describe("Ticket Control & Topic Delete", () => {
  it("stop tail recovery, parent/child/self-ref & async steer", async () => {
    const fx = await openFx({ orchestrator: "ok", worker: "ok" });
    const { hub } = fx;

    const tail = await fx.disp("tail-1", { executeAt: FUTURE() });
    const opts = [{ id: "go", label: "Go" },
      { id: "halt", label: "Stop", action: "stop" as const }];
    const built = buildDec({ title: "Tail", question: "Proceed?", options: opts });
    const pay = { ticketId: tail.id, runEpoch: tail.runEpoch, question: "Proceed?",
      options: opts };
    const ens = await hub.actionConfirmations.ensurePendingCard({
      conversationId: Number(hub.rootConversation.id), topicId: "root", kind: "ticket_decision",
      fingerprint: decFp(pay), payload: { kind: "ticket_decision", ...pay },
        cardInput: built.input, logicalIds: built.logicalIds,});
    await fx.editT(tail.id, (t) => Object.assign(t, { schedule: undefined, status: "waiting",
      waiting: { reason: "user", since: Date.now(), detail: "Proceed?",
      cardId: ens.card.cardId, requestId: ens.confirmation.id } }));
    failOnce(hub.actionConfirmations, "settlePendingForTicket", "Simulated tail fail");
    failOnce(hub.uiCards, "settle", "Simulated UI fail");

    const intent = delIntent({ type: "ticket.stop", ticketId: tail.id,
      commandId: "cmd-stop-tail", reason: "Tail" });
    const stopTail = () => hub.stopTicket(tail.id, "Tail", ctx, "cmd-stop-tail", undefined, intent);
    await rej(stopTail(), /Simulated/);
    const after1 = (await fx.tkt(tail.id))!;
    const confSt = async () => (await fx.doc(ConfDoc))?.byId?.[ens.confirmation.id]?.status;
    const uiSt = async () => (await fx.doc(UiDoc))?.cards?.[ens.card.cardId]?.status;
    eq([after1.status, (await fx.doc(RcptDoc, intent!.key))?.phase, await confSt(),
      await uiSt()], ["stopped", "complete", "pending", "ready"]);
    const repl = await stopTail();
    eq([repl.status, (await fx.tkt(tail.id))?.runEpoch, await confSt(), await uiSt()],
      ["stopped", after1.runEpoch, "denied", "cancelled"]);

    const [parent, child, selfRef] = await Promise.all(["p-1", "c-1", "s-1"].map((id) => fx.disp(id,
      { executeAt: FUTURE() })));
    await fx.edit((s) => {
      s.tickets[child!.id]!.parentTicketId = parent!.id;
      s.tickets[selfRef!.id]!.parentTicketId = selfRef!.id;
      [parent!, child!, selfRef!].forEach((c) => (s.tickets[c.id]!.schedule = undefined));});
    const [pStop, cStop, sStop] = await Promise.all([parent!, child!, selfRef!].map((c,
      i) => hub.stopTicket(c.id, "s", ctx, `s${i}`)));
    [pStop!, cStop!].forEach((st) => eq([st.status, Boolean(st.cleanupPending)], ["stopped", false]));
    eq(sStop!.status, "stopped");

    const rec = await fx.disp("rec-1", { executeAt: FUTURE() });
    const origReq = vi.mocked(hub.envManager.requestExternalAgent).getMockImplementation()!;
    const [entered, allow] = [gate(), gate()];
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (envId, req) => {
      if (req.operation === "close" && req.runId === "r-rec") {
        entered.resolve();
        await allow.promise;
        return { type: "run" as const, run: { id: "r-rec", taskId: rec.id, runEpoch: 1, kind: "codex" as const,
          state: "cancelled" as const, events: [], permissions: [], startedAt: 1, updatedAt: 2, nextSequence: 2, text: "", quiescent: true } };
      }
      return origReq(envId, req);
    });
    const act = (await fx.tkt(rec.id))?.activeTaskId;
    act !== undefined && await hub.harness.abortTask(act as never, ctx);
    await fx.editT(rec.id, (t, s) => {
      Object.assign(t,
        { schedule: undefined, waiting: undefined, wakePending: undefined,
        activeTaskId: undefined, status: "ready", cleanupPending: true });
      t.externalExecution = { ...t.externalExecution!, runId: "r-rec" };
      s.slots.holders = s.slots.holders.filter((id) => id !== rec.id);});
    mo(await hub.steerTicket({ ticketId: rec.id, commandId: "steer-rec", text: "Go" }),
      { status: "waiting", cleanupPending: true });
    await entered.promise;
    allow.resolve();
    await fx.waitTkt(rec.id, (t) => t.cleanupPending === false && t.status !== "waiting", 5_000);});

  it("deleteTopic closes settled tickets, keeps guards & stopTasks", async () => {
    const emptyDiff = { hasChanges: false, files: [], added: 0, modified: 0, deleted: 0,
      binaryCount: 0, truncated: false };
    const stg = (stagedCwd: string,
      stagedDiff: any = emptyDiff) => ({ mode: "staged" as const, targetDir: "/ws",
      stagedCwd, stagedDiff });
    const r50 = recMeta("T-0001", 50, { deadlineAt: 500 });
    const st = mkState(mkT("T-0001", {
        originTopicId: "topic-del", waiting: { reason: "env", since: 50, summary: "stale" },
          activeTaskId: "task-stale", resumePrompt: "stale", resumeAttachmentIds: ["att-1"],
            wakePending: true,
        schedule: { kind: "cron", expr: "0 9 * * *", nextRunAt: 99999 }, recovery: r50,
          workspaceStaging: stg("/tmp/s1"),}), mkT("T-0002",
        { status: "failed", originTopicId: "topic-keep", recovery: { ...r50 } }), mkT("T-0003",
        { status: "stopped", originTopicId: undefined, originConversationId: 42 }),
          mkT("T-0004",
        { status: "stopped", originTopicId: "topic-del", cleanupPending: true }), mkT("T-0005",
        { originTopicId: "topic-del", workspaceStaging: stg("/tmp/s2",
        { ...emptyDiff, hasChanges: true, files: [{ path: "a.ts", kind: "modified" }],
          modified: 1 }) }),
      mkT("T-0006", { originTopicId: "topic-other" }),);
    st.slots.writeHolders = ["T-0001", "T-0004"];

    const res = closeDel(st, "topic-del", 500, 42);
    eq([res.closedCount, res.stagedToDiscard.map((t) => t.id)], [2, ["T-0001"]]);
    mo(st.tickets["T-0001"], {status: "closed", updatedAt: 500,
        closure: { kind: "obsolete", reason: DEL_REASON, at: 500 },
      waiting: undefined, activeTaskId: undefined, resumePrompt: undefined,
        schedule: { nextRunAt: null }, workspaceStaging: { discardedAt: 500 },});
    mo(st.tickets["T-0002"],
      { status: "failed", autoRecoverySuppressed: true, recovery: undefined });
    mo(st.tickets["T-0004"], { status: "stopped", cleanupPending: true });
    eq([st.tickets["T-0003"]?.status, st.tickets["T-0005"]?.status,
      st.tickets["T-0006"]?.status, st.slots.writeHolders],
        ["closed", "ready", "ready", ["T-0004", "T-0005"]]);

    const fx = await openFx();
    const { hub } = fx;
    const [tDel, tArc, tAct] = await Promise.all(["Del", "Arc", "Act"].map((n) => hub.createTopic(n, ctx)));
    await fx.seed({"T-0001": mkT("T-0001", { completedAt: Date.now(), originTopicId: tDel!.id,
        originConversationId: tDel!.conversationId }), "T-0002": mkT("T-0002",
        { completedAt: Date.now(), originTopicId: tArc!.id,
          originConversationId: tArc!.conversationId }),});
    await hub.patchTopic(tArc!.id, { archived: true }, ctx);
    eq((await fx.tkt("T-0002"))?.status, "ready");

    let broadcast: TicketCardView[] | undefined;
    const visIds = () => visCards(broadcast!, Date.now(), 3).map((t) => t.id);
    cleanup(hub.subscribe({ onTickets: (tickets) => (broadcast = tickets) }));
    await hub.deleteTopic(tDel!.id, ctx);
    mo(await fx.tkt("T-0001"),
      { status: "closed", closure: { kind: "obsolete", reason: DEL_REASON } });
    eq([(await fx.tkt("T-0002"))?.status, visIds().includes("T-0001"),
      visIds().includes("T-0002")], ["ready", false, true]);

    const actC = await fx.disp("del-stop", { envId: "local", originConversationId: tAct!.conversationId,
      executeAt: new Date(Date.now() + 700).toISOString() });
    const oDesc = hub.envManager.getEnvDescriptor.bind(hub.envManager);
    const off = vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = oDesc(id);
      return v && id === "local" ? { ...v, online: false } : v;});
    await rej(fx.disp("offline", { envId: "local", originConversationId: tAct!.conversationId }), { code: "agent_device_offline" });
    await fx.waitTkt(actC.id, (t) => t.status === "waiting" && t.activeTaskId === undefined, 5_000);
    off.mockRestore();

    await rej(hub.deleteTopic(tAct!.id, ctx), { code: "topic_tasks_running" });
    await hub.deleteTopic(tAct!.id, ctx, { stopTasks: true });
    mo(await fx.tkt(actC.id), { status: "closed", cleanupPending: false,
      closure: { kind: "obsolete", reason: DEL_REASON } });
    no(visIds(), actC.id);});});

describe("Failure Recovery Lineage & Durable Recovery", () => {
  it("lineage closure, guards, cycles, voice isolation & control task", async () => {
    const rows = [
      [RecE.kind, "user", "hidden", {}],
      [VoiceE.kind, "user", "[KULO_VOICE_CONTEXT: 用户在通话中说]\n新请求", { role: "user" }],
      ["pi.assistant", "assistant", REC_OK, {}], ["kulo.voice.delegation", "user", "委派", {}],
      ["pi.assistant", "assistant", "已处理", {}],] as const;
    const entries = rows.map(([kind, , , data], i) => ({ kind, id: i + 1, data }));
    const contributions = rows.map(([, role, content]) => [{ role, content }]);
    eq(voiceHistory({ entries, contributions } as never, (t) => t),
      [{ role: "user", text: "新请求" }, { role: "assistant", text: "已处理" }]);
    eq(extLive({ entries,
      docs: { "pi.live": { run: {}, generation: { message: { content: [{ type: "text",
      text: "已处理" }] } } } } } as never).streamingText, "已处理");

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
    for (const [runEpoch, attempts, status] of [[2, 1, "failed"], [1, 2, "failed"],
      [1, 1, "closed"]] as const) {
      gT.runEpoch = runEpoch;
      rec.attempts = attempts;
      gT.status = status;
      thr(() => recGuard(gs, guard), "过期");}

    const [other, cyc] = [failT("A", { originTopicId: "other", supersedes: ["B"] }),
      failT("B", { status: "ready", supersedes: ["A"] })];
    resSup(mkState(other, cyc), cyc, 200);
    eq(other.status, "failed");

    const fx = await openRec({ fallback: "ready" });
    const spoken = vi.spyOn(fx.hub.voiceCalls, "taskUpdated");
    const said = () => spoken.mock.calls.map((x) => x[1]);
    const mkFail = (id: string) => failT(id,
      { originTopicId: "root", latestReport: { state: "failed", summary: id, at: 1 },
      recovery: { state: "exhausted", startedAt: 1, attempts: 2, deadlineAt: 2 } });
    await fx.seed({ old: mkFail("old"), original: mkFail("original"),
      replacement: failT("replacement",
      { originTopicId: "root", status: "blocked", supersedes: ["original"] }) });
    fx.hub.getCurrentTicketBoard();
    has(said(), "old");
    no(said(), "original");
    spoken.mockClear();
    await fx.edit((st) => delete st.tickets.replacement);
    fx.hub.getCurrentTicketBoard();
    eq(said(), ["original"]);

    const errSpy = vi.spyOn(console, "error").mockImplementation(noop);
    const changed = vi.fn(anoop);
    const broken = mkRecTask({ review: async () => {
      throw new Error("控制失败"); }, onChanged: changed });
    const reg = createRegistry();
    reg.install(defineExtension({ name: "rec-ctrl", tasks: [broken] }));
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg },
      ctx);
    cleanup(() => h.close(ctx));
    const now = Date.now();
    const tid = await (await h.root(ctx)).commit(async (tx) => {
      (await tx.doc(StateDoc)).tickets.A = failT("A",
        { recovery: recMeta("A", now, { deadlineAt: now - 1 }) });
      return tx.createTask(broken, { ticketId: "A", startedAt: now },
        { ownership: { kind: "conversation" }, background: true });}, ctx);
    h.resume();
    await waitFor(async () => (await h.commit((tx) => tx.task(tid), ctx))?.state.status === "terminal");
    mo((await h.snapshot(StateDoc, ctx))!.tickets.A?.recovery,
      { state: "exhausted", attempts: 2, lastError: "控制失败" });
    eq([changed.mock.calls.length, errSpy.mock.calls.length], [1, 1]);});

  it("silent steer, replacement, old-stop guard & blocked budget", async () => {
    const fail1 = (w2: () => any, w1 = "f") => {
      let r = 0;
      return () => (++r === 1 ? repT("failed", w1) : w2());};
    const runRec = (orchTool: () => ReturnType<typeof tt>, w2: () => any,
      opts: { done?: string; w1?: string } = {}) => {let acted = false;
      return openRec({orchestrator: () => (!acted ? ((acted = true), orchTool()) : (opts.done ??
        REC_OK)), worker: fail1(w2, opts.w1) });};

    let [revIn, autoStop, uStop, uSent] = [false, false, false, false];
    const g1 = gate();
    const fx1 = await openRec({orchestrator: async () => {
      if (uStop &&
          !uSent) return ((uSent = true), tt("kulo_stop",
            { ticket_id: "T-0001", reason: "user" }));
        if (!autoStop) {
          revIn = true;
          await g1.promise;
          autoStop = true;
          return tt("kulo_stop", { ticket_id: "T-0001", reason: "old" });}
        return uStop ? "stopped" : REC_OK;}, worker: fail1(() => rt("ok")),});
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

    const fx2 = await runRec(() => tt("kulo_steer",
      { command_id: "auto-rec", ticket_id: "T-0001", text: "retry" }), () => rt("ok"),
        { w1: "first-fail" });
    const sp2 = vi.spyOn(fx2.hub.voiceCalls, "taskUpdated");
    const d2 = await fx2.disp("rec-steer");
    await fx2.wb(d2.id, (t) => t?.status === "ready");
    const [t2, e2] = [await fx2.tkt(d2.id), await fx2.entries()];
    mo(t2, { status: "ready", runEpoch: 2 });
    eq([t2?.recovery, e2.filter(RecE.is).length,
      extDisp(e2).some((i) => i.text.includes(REC_OK) || i.text.includes("first-fail"))],
        [undefined, 1, false]);
    eq(extLive({entries: [e2.find(RecE.is)!], docs: {
        "pi.live": { run: {}, runFailure: { reason: "model_error", detail: "e" },
          generation: { message: { content: [{ type: "text", text: "[REC" }] } },
          tools: [{ callId: "rec", name: "kulo_inspect", status: "running" }] },
        "pi.inbox": { items: [{ content: "q" }] },},} as never),
          { busy: true, activeTools: [], queuedCount: 1 });
    eq([voiceHistory(await fx2.hub.rootConversation.context(ctx),
      (t) => t).some((i) => i.text.includes(REC_OK)),
      sp2.mock.calls.some((c) => c[3] === "failed")], [false, false]);

    const g3 = gate();
    const altTool = (cmd: string) => () => tt("kulo_dispatch",
      { command_id: cmd, title: "Alt", goal: "g", scope: "s", env_id: "local",
      supersedes: [{ ticket_id: "T-0001", reason: "alt" }] });
    const fx3 = await runRec(altTool("rep-3"), async () => (await g3.promise, rt("ok")));
    await fx3.disp("orig-3");
    await fx3.wb("T-0002", (t) => t?.status === "running");
    eq((await fx3.tkt("T-0001"))?.status, "failed");
    g3.resolve();
    await fx3.wb("T-0001", (t) => t?.status === "closed");
    eq((await fx3.tkt("T-0001"))?.closure?.replacementTicketId, "T-0002");

    const fx4 = await runRec(altTool("rep-4"),
      () => repT("blocked", "auth", { question: "authorize backup?" }),
      { done: "authorize backup?" });
    const sp4 = vi.spyOn(fx4.hub.voiceCalls, "taskUpdated");
    await fx4.disp("orig-4");
    await fx4.wb("T-0002", (t) => t?.waiting?.reason === "coordinator");
    await waitFor(async () => (await fx4.entries()).filter(RelE.is).some((e) => e.data.state === "blocked"));
    await fx4.idle();
    await fx4.wakeW("T-0001", "terminal");
    eq([(await fx4.tkt("T-0001"))?.recovery?.state,
      sp4.mock.calls.some((c) => c[3] === "failed")], ["exhausted", false]);});

  it("6 waiting states, running past deadline, ancestor retirement & persistence", async () => {
    let [notifs, reply] = [0, "still waiting"];
    const fx = await openRec({ fallback: () => ((notifs += 1), reply) });
    for (const [i, [status, reason, detail, label, until]] of ([["queued", undefined, undefined, "排队"],
      ["waiting", "env", "设备离线", "等待设备"], ["waiting", "time", "未到时间", "等待约定时间", Date.now() + 3_600_000],
      ["waiting", "external", "外部未返回", "等待外部结果"], ["waiting", "project", "项目不可用", "等待项目可用"],
      ["waiting", "connection", "授权未完成", "等待连接授权"],] as const).entries()) {
      const waiting = reason ? { reason, since: 1, detail,
        ...(until ? { until } : {}) } : undefined;
      const [aid, bid, now] = [`WA${i}`, `WB${i}`, Date.now()];
      const [beforeR, beforeN, r] = [(await fx.entries()).filter(RelE.is).length, notifs,
        recMeta(aid, now)];
      await fx.seed({[aid]: failT(aid, { recovery: r }), [bid]: failT(bid,
          { supersedes: [aid], status, ...(waiting ? { waiting: waiting as any } : {}),
          recovery: { ...r }, envId: "offline-dev" }),});
      await fx.wakeW(aid, "sleeping");
      await fx.wake(aid, (t) => void (t.recovery!.deadlineAt = Date.now() - 1));
      await fx.wb(aid, (t) => t?.recovery?.state === "exhausted");
      await fx.idle();
      const tb = await fx.tkt(bid);
      mo(tb, { status, recovery: { state: "exhausted" } });
      const added = (await fx.entries()).filter(RelE.is).slice(beforeR);
      eq([tb?.waiting, added.length, notifs - beforeN], [waiting, 1, 1]);
      has(added[0]?.data.summary, label);
      detail && has(added[0]?.data.summary, detail);}

    reply = REC_OK;
    const now = Date.now();
    for (const act of ["running", "pausing"] as const) {
      const [rid, rep, r] = [`ACT_${act}`, `REP_${act}`,
        recMeta(`ACT_${act}`, now, { deadlineAt: now - 1 })];
      await fx.seed({ [rid]: failT(rid, { recovery: r }),
        [rep]: failT(rep, { status: act, supersedes: [rid], recovery: { ...r } }) });
      await fx.wakeW(rid, "sleeping");
      eq((await fx.tkt(rep))?.status, act);}

    await fx.seed({ DELAY: failT("DELAY",
      { recovery: recMeta("DELAY", now, { attempts: 0 }) }) });
    for (const [mut, pred] of [[undefined, (t: any) => t?.recovery?.attempts === 1],
      [(t: TicketRecord) => void (t.recovery!.nextAttemptAt = Date.now() - 1),
        (t: any) => t?.recovery?.attempts === 2],] as const) {await fx.wake("DELAY", mut);
      await fx.wb("DELAY", pred);
      await fx.idle();}
    eq((await fx.tkt("DELAY"))!.recovery?.notifiedAt, undefined);
    await fx.wake("DELAY", (t) => void (t.recovery!.deadlineAt = Date.now() - 1));
    await fx.wb("DELAY", (t) => Boolean(t?.recovery?.notifiedAt));
    await fx.closeT("DELAY", "ign:D");
    await rej(fx.hub.retryTicket("DELAY"), "stopped or closed");

    const [rec, r2] = [recMeta("LA", now), recMeta("R1", now)];
    const rF = (id: string, p?: string, ex: Partial<TicketRecord> = {}) => failT(id,
      { originTopicId: "root", ...(p ? { supersedes: [p] } : {}), ...ex });
    await fx.seed({LA: rF("LA", undefined, { recovery: { ...rec } }),
        LB: rF("LB", "LA", { recovery: { ...rec } }),
        LC: rF("LC", "LB", { recovery: { ...rec, state: "exhausted" } }), OTHER: failT("OTHER",
        { originTopicId: "other-topic", recovery: recMeta("OTHER", now) }),
      R1: rF("R1", undefined, { recovery: { ...r2 } }),
        R2: rF("R2", "R1", { recovery: { ...r2 } }),
        R3: rF("R3", "R2", { status: "running", recovery: { ...r2 } }),
      BR: rF("BR"), B1: rF("B1", "BR"), B2: rF("B2", "BR", { status: "running" }),});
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
    await fxR.seed({QA: failT("QA", { recovery: qRec }),
        QB: failT("QB", { status: "queued", supersedes: ["QA"], recovery: { ...qRec } }),
          IA: failT("IA"), IB: failT("IB",
          { supersedes: ["IA"], createdAt: 2, recovery: recMeta("IB", rNow, { attempts: 2 }) }),
      IC: failT("IC"), ID: failT("ID", { supersedes: ["IC"], status: "ready", createdAt: 3 }),
      IE: failT("IE"), IF: failT("IF", { supersedes: ["IE"], createdAt: 4 }),});
    await fxR.wakeW("QA", "sleeping");
    await fxR.close();
    offset = 600_001;
    const reo = await openRec({ fallback: REC_OK }, fxR.stateDir);
    await reo.wb("QA", (t) => t?.recovery?.state === "exhausted");
    await reo.wb("IF", (t) => Boolean(t?.recovery?.attempts));
    const rs = (await reo.snap()).tickets;
    eq([rs.QB?.status, rs.IF?.recovery], ["queued", rs.IE?.recovery]);
    mo(rs.IA?.recovery, { rootTicketId: "IB", attempts: 2, startedAt: rNow });
    mo(rs.IC, { status: "closed", closure: { replacementTicketId: "ID" } });});});

describe("Timing, Transcript, Display & Workspace", () => {
  it("timing, transcript projection, display settings & workspaces", async () => {
    const [mk, call, tres, ans, dispE] = [(ex: Partial<TicketRecord> = {}) => failT("T1",
        { status: "queued", createdAt: 100, updatedAt: 100, queuedAt: 100,
          accumulatedRunningMs: 0, ...ex }), (id: number, cid: string, name = "bash",
        args: Record<string, unknown> = { command: "pwd" }) =>
        ent(id, "pi.assistant", { role: "assistant",
          content: [{ type: "toolCall", id: cid, name, arguments: args }],
            timestamp: 1000 + id }), (id: number, cid: string, text: string, isError = false,
        name = "bash") => ent(id, "pi.tool-result",
          { role: "toolResult", toolCallId: cid, toolName: name,
          content: [{ type: "text", text }], isError, timestamp: 1000 + id }), (id: number,
        text = "ok") => ent(id, "pi.assistant",
        { role: "assistant", content: [{ type: "text", text }], timestamp: 1000 + id }),
          (id: number,
        tid: string) => tres(id, `d-${id}`,
        JSON.stringify({ ticket: { id: tid, title: tid } }), false, "kulo_dispatch"),];
    function ent(id: number, kind: string, model: unknown, createdAt?: number) {
      return { id, kind, conversationId: 1, model: [model],
        ...(createdAt !== undefined ? { createdAt } : {}) } as any;}
    const step = (c: TicketRecord, steps: Array<[TicketRecord["status"],
      number]>) => (steps.forEach(([st, at]) => trans(c, st, at)), c);
    const run = (steps: Array<[TicketRecord["status"], number]>,
      ex?: Partial<TicketRecord>) => step(mk(ex), steps);

    const c = run([["running", 1_000], ["pausing", 1_200]]);
    mo(c, { startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    trans(c, "waiting", 1_400);
    eq([c.accumulatedRunningMs, c.startedRunningAt], [400, undefined]);
    mo(step(c, [["queued", 10_000], ["running", 12_000], ["ready", 12_600]]),
      { accumulatedRunningMs: 1_000, completedAt: 12_600 });
    eq([run([["running", 1_000], ["running", 1_600], ["ready", 2_000]]).accumulatedRunningMs,
      run([["pausing", 1_000], ["waiting", 9_000]]).accumulatedRunningMs,], [1_000, 0]);

    const frz = run([["running", 1_000], ["ready", 2_000], ["ready", 9_000]]);
    eq(card(frz).completedAt, 2_000);
    trans(frz, "queued", 10_000);
    eq([frz.completedAt, step(frz, [["running", 11_000], ["failed", 11_500]]).accumulatedRunningMs],
      [undefined, 1_500]);
    trans(frz, "closed", 12_000);
    const stp = run([["running", 1_000], ["stopped", 2_500]]);
    mo(stp, { stoppedAt: 2_500, accumulatedRunningMs: 1_500 });
    eq(card(stp).stoppedAt, 2_500);
    trans(stp, "closed", 5_000);
    eq(stp.stoppedAt, 2_500);
    eq(card(mk({ status: "stopped", updatedAt: 4_200, stoppedAt: undefined })).stoppedAt, 4_200);
    mo(run([["running", 1_000], ["ready", 1_500], ["closed", 9_000]]),
      { completedAt: 1_500, accumulatedRunningMs: 500 });

    const lr = { state: "ready" as const, summary: "ok", at: 2_000 };
    const leg = mk({ status: "ready", accumulatedRunningMs: undefined, queuedAt: undefined,
      updatedAt: 9_000, latestReport: lr });
    eq([card(leg).completedAt, card(mk({ queuedAt: undefined })).queuedAt,
      card(mk({ status: "failed", latestReport: lr })).completedAt], [2_000, 100, undefined]);
    const live = run([["running", 1_000]]);
    mo(card(live), { queuedAt: 100, startedRunningAt: 1_000, accumulatedRunningMs: 0 });
    live.cleanupPending = true;
    trans(live, "ready", 2_000);
    eq(unansQuota({
      ticket: mk(), unansweredReason: "model_error",
      unansweredDetail: "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
      now: 1000,
    })?.kind, "provider_quota");
    mo(card(live), { cleanupPending: true, completedAt: 2_000, accumulatedRunningMs: 1_000 });

    const INC = { includeToolResults: true };
    const tc0 = (a: any[], i = 0) => a[i]?.toolCalls?.[0];
    eq(extDisp([dispE(10, "T-1"), dispE(11, "T-2"), ans(12)]).map((i) => [i.id, i.role, i.createdAt]),
      [[10, "dispatch", 1010], [11, "dispatch", 1011], [12, "assistant", 1012]]);
    const ooo = extDisp([call(1, "a"), call(2, "b"), tres(3, "b", "fail", true),
      tres(4, "a", "/ws"), ans(5)], INC);
    eq([ooo.map((i) => i.id), tc0(ooo, 0)?.result, tc0(ooo, 1)?.result],
      [[1, 2, 5], { text: "/ws", isError: false, createdAt: 1004 },
      { text: "fail", isError: true, createdAt: 1003 }]);
    eq([extDisp([call(1, "d"), tres(2, "d",
        "raw")]).every((i) => i.toolCalls?.every((t) => t.result === undefined)),
      tc0(extDisp([call(1, "same"), tres(2, "same", "other", false, "read")], INC))?.result,],
        [true, undefined]);

    const bnd = extDisp(Array.from({ length: 10 }, (_, i) => [call(i * 2 + 1, String(i)),
      tres(i * 2 + 2, String(i), "line\n".repeat(1000), i === 9)]).flat(),
        INC).flatMap((i) => i.toolCalls ?? []);
    eq([bnd.every((t) => t.result!.text.length <= 4096 && t.result!.truncated), bnd.at(-1)?.result],
      [true, { text: "", isError: true, createdAt: 1020, truncated: true }]);
    le(bnd.reduce((s, t) => s + t.result!.text.length, 0), 32_768);

    const cred = "synthetic-task-inspector-credential-0123456789";
    const red = extDisp([call(1, "p", "bash", { token: cred, command: "x".repeat(105) + cred }),
        tres(2, "p", "x".repeat(4090) + cred), call(3, "w", "write",
        { content: "<html>".repeat(500), path: "/workspace/index.html" }),
      call(4, "pa", "bash", { command: `\n  echo ${cred}\nsecond`, path: "/unused" }),
      call(5, "unk", "custom", { contents: "none" }),
        call(6, "long", "read", { command: " ", file_path: "a".repeat(200) }),
    ], { ...INC, redactToolText: (t) => redSens(t, [cred]) });
    no(JSON.stringify(red), cred);
    has(tc0(red)!.argsSummary, "[已隐藏]");
    has(tc0(red)!.result?.text, "[已隐藏]");
    eq([red.slice(1, 4).map((i) => i.toolCalls?.[0]?.actionSummary), tc0(red, 4)?.actionSummary?.length],
      [["/workspace/index.html", "echo [已隐藏]", undefined], 140]);

    const img = ent(2, "pi.tool-result",
      { role: "toolResult", toolCallId: "img", toolName: "read",
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false,
        timestamp: 1002 });
    const nonT = extDisp([call(1, "img", "read"), img], INC);
    eq(tc0(nonT)?.result, { text: "", isError: false, createdAt: 1002 });
    no(JSON.stringify(nonT), "AA==");

    const exists = fs.existsSync;
    vi.spyOn(fs,
      "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
      OPENAI_API_KEY: "" });
    const HK = "completedTaskDisplayHours" as const;
    const mkDoc = () => {
      const d = SetDoc.definition.initial();
      hydrateSet(d, resCfg({ enableLocalEnv: false }));
      return d;};
    const updH = (d: ReturnType<typeof mkDoc>, v: unknown,
      rev = d.revisions.executor) => updBlock(d, "executor", rev, { ...d.executor, [HK]: v });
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
      eq(d.executor[HK], val);}
    [0, 2, 24, -1, 1.5, "3", true, {}, []].forEach((bad) => thr(() => updH(mkDoc(), bad),
      "已完成任务显示时长"));
    const cas = mkDoc();
    updH(cas, null);
    thr(() => updH(cas, 6, 1), "已被其他操作更新");
    rbSet(cas, cas.snapshots[0]!.revision, cas.globalRevision);
    eq(cas.executor[HK], 3);

    const fxD = await mkHub({ enableLocalEnv: false });
    const exec = fxD.hub.getSettingsView().blocks.executor;
    await fxD.hub.updateSettingsBlock("executor", exec.revision, { ...exec.value, [HK]: null });
    await fxD.close();
    eq((await mkHub({ enableLocalEnv: false,
      config: { stateDir: fxD.stateDir } })).hub.getSettingsView().blocks.executor.value[HK],
        null);

    const mkAsst = (id: number,
      calls: Array<[string, Record<string, unknown>]>) => ent(id, AssistantEntry.kind,
        { role: "assistant", content: calls.map(([name, args],
        i) => ({ type: "toolCall", id: `c-${id}-${i}`, name, arguments: args })) }, id * 1000);
    const rd = (p: string): [string, Record<string, unknown>] => ["read", { path: p }];
    eq(collectEv([ent(1, "pi.user", { role: "user", content: "/app/data" }, 1),
      mkAsst(2, [rd("/app/data/a.csv"), ["bash", { command: "cat /app/secret" }]]),
      mkAsst(3, [rd("/app/data/a.csv"), ["edit", { path: "/app/output/note.md" }]]),
      mkAsst(4, [rd("relative/file.txt"), ["write", { path: "/app/output/new.md" }]]),
      mkAsst(5, [rd("C:\\work\\data\\sheet.xlsx")]),
    ]), ["/app/data/a.csv", "/app/output/note.md", "C:\\work\\data\\sheet.xlsx"]);
    const sens = ["/app/.kulo-env/token", "/app/.kulo-state/kulo-state.sqlite",
      "/app/data/\u0007bell", "/app/keys/sk-live-SECRET.txt", "/app/data/ok.txt"];
    eq(collectEv([mkAsst(2, sens.map(rd))],
      { redact: (t) => t.replace(/sk-live-[A-Z]+/g, "[REDACTED]") }), ["/app/data/ok.txt"]);
    const cap = collectEv([mkAsst(2,
      Array.from({ length: 60 }, (_, i) => rd(`/app/data/file-${i}.txt`)))]);
    eq([cap.length, fmtEv(cap).length <= 2_010, fmtEv([])], [MAX_EV, true, ""]);

    ([[["Audit `/app/data/packet/manifest.csv` and /app/data/packet/notes.md."],
        { kind: "inferred", dir: "/app/data/packet" }],
          [["Compare"], { kind: "inferred", dir: "/app" },
        { coordinatorReadPaths: ["/app/mail/a.eml", "/app/data/rates.json"] }],
      [["Read /etc/passwd and /app/../etc/shadow"], { kind: "default" },
        { isRemoteDedicatedRoot: false }],
      [["Find packet"], { kind: "env_root_readonly", dir: "/app" },
        { isRemoteDedicatedRoot: true }],
      [["Write /app/out.md"], { kind: "default" },
        { isReadOnly: false, coordinatorReadPaths: ["/app/in.csv"],
        isRemoteDedicatedRoot: true }], [["C:\\kulo\\work\\data\\a.xlsx C:\\kulo\\work\\data\\b.txt"],
        { kind: "inferred", dir: "C:\\kulo\\work\\data" }, { envRootDir: "C:\\kulo\\work" }],
    ] as Array<[string[], Record<string, unknown>, Record<string, unknown>?]>)
      .forEach(([texts, exp, ex]) => eq(
        inferWs({ envRootDir: "/app", isReadOnly: true, texts, ...ex } as any), exp));
    eq(extPaths("See https://example.com/docs/page and 1/2 cup; use /srv/app/config.yaml."),
      ["/srv/app/config.yaml"]);
    eq([isDedRoot({ isLocal: false, rootDir: "/app" }),
      isDedRoot({ isLocal: true, rootDir: "/app" }),
      isDedRoot({ isLocal: false, rootDir: "D:\\kulo" })], [true, false, true]);
    ["/", "/home/dev", "/Users/dev", "/root", "/etc", "/tmp/x", "C:\\Users\\dev",
      undefined].forEach((rootDir) => eq(isDedRoot({ isLocal: false, rootDir }), false));

    vi.restoreAllMocks();
    const roRoot = tmpDir();
    wf(j(roRoot, "data", "file.txt"), "x");
    okFn(() => assertRo(roRoot, j(roRoot, "data")));
    okFn(() => assertRo(roRoot, j(roRoot, "table", "T-0001-research")));
    thr(() => assertRo(roRoot, j(roRoot, "missing")), /does not exist on target Env/);
    thr(() => assertRo(roRoot, j(roRoot, "data", "file.txt")), /does not exist on target Env/);});});

const model = { provider: "openai", modelId: "gpt-4o" };
const uploads = { buildMultimodalContent: (content: string) => ({ content }), bindAttachments: noop } as unknown as KuloUploadStore;
const SLOTS1 = { holders: ["T1"], writeHolders: ["T1"] };
const ST_API = "/api/scheduled-tasks";

const tkt = (id: string, workspaceDir = `/p/${id}`,
  extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `c:${id}`, title: id, goal: id, scope: workspaceDir, role: "coder",
    status: "queued", envId: "local", workspaceDir, workerConversationId: 2, runEpoch: 1,
    createdAt: Number(id.replace(/\D/g, "")) || 1, updatedAt: 1, ...extra,});
const mkSchedState = (...tickets: TicketRecord[]): KuloDurableState =>
  ({ nextTicketNumber: 1, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
    commandIndex: {}, conversationToTicket: {}, subagents: {}, topics: {},
      slots: { holders: [] } });
const mkSchedEnv = (opts: {
  online: Record<string, boolean>;
  beforeCreate?: () => Promise<void>;
  onExtRun?: (req: Extract<ExternalAgentRequest, { operation: "run" }>) => void | Promise<void>;
  onExtInspect?: (req: Extract<ExternalAgentRequest, { operation: "inspect" }>, info: { ticketId: string; runEpoch: number }) => any;
}): EnvManager => {
  const runsById = new Map<string, { ticketId: string; runEpoch: number }>();
  return {
    localEnvId: "local",
    getEnvDescriptor: (id: string) => ({ id, online: Boolean(opts.online[id]) }),
    createWorkerExecutionEnv: () => ({ createDir: async () => (await opts.beforeCreate?.(), {
      ok: true, value: undefined }) }),
    requestExternalAgent: async (_envId: string, req: ExternalAgentRequest) => {
      if (req.operation === "run") {
        runsById.set(req.requestId, { ticketId: req.taskId, runEpoch: req.runEpoch });
        await opts.onExtRun?.(req);
        return {
          type: "run" as const,
          run: {
            id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
            state: "running" as const, events: [{ sequence: 1, at: 1, type: "state" as const, text: "accepted" }],
            permissions: [], startedAt: 1, updatedAt: 1, nextSequence: 2, text: "", quiescent: false,
          },
        };
      }
      if (req.operation === "inspect") {
        const info = runsById.get(req.runId) ?? { ticketId: "T1", runEpoch: 1 };
        if (opts.onExtInspect) return opts.onExtInspect(req, info);
        return {
          type: "run" as const,
          run: {
            id: req.runId, taskId: info.ticketId, runEpoch: info.runEpoch, kind: "codex" as const,
            state: "completed" as const, events: [], permissions: [], startedAt: 1, updatedAt: 2,
            nextSequence: 2, text: "done", quiescent: true,
          },
        };
      }
      const info = "runId" in req ? (runsById.get(req.runId) ?? { ticketId: "T1", runEpoch: 1 }) : { ticketId: "T1", runEpoch: 1 };
      return {
        type: "run" as const,
        run: {
          id: "runId" in req ? req.runId : "closed", taskId: info.ticketId, runEpoch: info.runEpoch, kind: "codex" as const,
          state: "cancelled" as const, events: [], permissions: [], startedAt: 1, updatedAt: 2, nextSequence: 2, text: "", quiescent: true,
        },
      };
    },
  } as unknown as EnvManager;
};

async function runSched(opts: {
  online?: Record<string, boolean>; beforeCreate?: () => Promise<void>; uploads?: KuloUploadStore; maxWorkers?: number;
  onTicketSettled?: (id: string) => void; resumeWaitingTicket?: (id: string,
    c: typeof ctx) => Promise<void>;
  respond?: Parameters<typeof createScriptedModels>[0]["respond"]; sqliteFile?: string;
  extraExts?: ReturnType<typeof defineExtension>[]; workerExts?: ReturnType<typeof defineExtension>[];
  noWorker?: boolean; workerCount?: number;
  onExtRun?: (req: Extract<ExternalAgentRequest, { operation: "run" }>) => void | Promise<void>;
  onExtInspect?: (req: Extract<ExternalAgentRequest, { operation: "inspect" }>, info: { ticketId: string; runEpoch: number }) => any;
  consumeExternalPendingReports?: Parameters<typeof createWorkerTicketTask>[0]["consumeExternalPendingReports"];
  materializeExternalAttachments?: Parameters<typeof createWorkerTicketTask>[0]["materializeExternalAttachments"];
  seed: (s: KuloDurableState, rId: number,
    wIds: number[]) => Array<{ t: TicketRecord; input?: Record<string, unknown> }>;}) {
  const workerTask = createWorkerTicketTask({
    envManager: mkSchedEnv({
      online: opts.online ?? { local: true },
      beforeCreate: opts.beforeCreate,
      onExtRun: opts.onExtRun,
      onExtInspect: opts.onExtInspect,
    }),
    uploads: opts.uploads ?? uploads, getMaxConcurrentWorkers: () => opts.maxWorkers ?? 1,
    ...(opts.onTicketSettled ? { onTicketSettled: opts.onTicketSettled } : {}),
    ...(opts.resumeWaitingTicket ? { resumeWaitingTicket: opts.resumeWaitingTicket } : {}),
    ...(opts.consumeExternalPendingReports ? { consumeExternalPendingReports: opts.consumeExternalPendingReports } : {}),
    ...(opts.materializeExternalAttachments ? { materializeExternalAttachments: opts.materializeExternalAttachments } : {}),
  });
  const reg = createRegistry();
  (opts.extraExts ?? []).forEach((ext) => reg.install(ext));
  reg.install(defineExtension({ name: "test-sched", tasks: [workerTask] }));
  const models = createScriptedModels({ modelId: "gpt-4o",
    ...(opts.respond ? { respond: opts.respond } : { fallback: textTurn("done") }) }).models;
  const openH = async () => Harness.open(
    opts.sqliteFile ? await openNodeSqliteStorage(opts.sqliteFile) : new MemoryStorage(),
    { models, registry: reg }, ctx);
  let h = await openH();
  cleanup(() => h.close(ctx));
  const root = await h.root(ctx,
    { agent: { model, ...(opts.workerExts ? { extensions: [] } : {}) } });
  const workers = opts.noWorker ? [] : await Promise.all(Array.from({ length: opts.workerCount ??
    1 }, () =>
    h.createConversation({ ownership: { kind: "ownerless" },
      agent: { model, ...(opts.workerExts ? { extensions: opts.workerExts } : {}) } }, ctx),));
  const tids: number[] = [];
  await root.commit(async (tx) => {
    const s = await tx.doc(StateDoc);
    for (const itm of opts.seed(s, Number(root.id), workers.map((w) => Number(w.id)))) {
      if (!itm.t.externalExecution && itm.t.status === "queued") {
        itm.t.externalExecution = { binding: { kind: "codex", envId: itm.t.envId }, status: "starting", startedAt: 1 };
      }
      const tid = Number(await tx.createTask(workerTask,
        { ticketId: itm.t.id, runEpoch: 1, promptOverride: null, ...itm.input },
        { ownership: { kind: "conversation" }, background: true }));
      itm.t.activeTaskId = tid;
      s.tickets[itm.t.id] = itm.t;
      tids.push(tid);}}, ctx);
  h.resume();
  const waitDone = (idx = 0) => waitFor(async () => (await h.commit(
    (tx) => tx.task(tids[idx] as never), ctx))?.state.status === "terminal");
  const snap = async () => (await h.snapshot(StateDoc, ctx))!;
  const reopen = async () => {
    await h.close(ctx);
    h = await openH();
    h.resume();
    return h; };
  return { get h() {
    return h; }, root, workers, tids, waitDone, snap, reopen };}

async function openSchedHub(
  worker: ScriptedHandler = () => rt("完成"),
  orchestrator: ScriptedHandler = "收到",
  http = false,
  onExternalRun?: (run: MockExternalRunHelpers, hub: any) => void | Promise<void>,
) {
  const requests: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
  const extCfg = mkExtAgents(true);
  let fx = await mkHub({
    http, enableLocalEnv: true,
    config: { maxConcurrentWorkers: 2, roles: extCfg.roles, externalClients: extCfg.externalClients },
    orchestrator,
  });
  const coder = await saveFixtureMember(fx.hub);
  const attach = () => installMockExternalWorker(fx.hub, {
    onRun: async (run) => {
      requests.push(run.req);
      if (onExternalRun) await onExternalRun(run, fx.hub);
      else await scriptedToExtRun(() => fx.hub, worker)(run);
    },
  });
  attach();
  const dispatch = (commandId: string, at: number, repeatEverySeconds?: number) =>
    fx.hub.dispatchTicket({ commandId, title: commandId, goal: `G_${commandId}`,
      scope: "目录", memberId: coder.id, executeAt: new Date(at).toISOString(),
      ...(repeatEverySeconds === undefined ? {} : { repeatEverySeconds }) });
  const snap = async () => (await fx.hub.harness.snapshot(StateDoc, ctx))!;
  const tasks = () => fx.hub.listScheduledTasks();
  const waitTask = (fn: (list: Awaited<ReturnType<typeof tasks>>) => unknown) => waitFor(async () => fn(await tasks()), {
    diagnose: async () => Object.values((await snap()).tickets).map(t => [t.id, t.runEpoch, t.status, t.waiting, t.schedule, t.latestReport?.summary]),
  });
  const up = (name: string,
    ownerId = "local") => fx.hub.uploads.saveUpload({ name, mimeType: "text/plain",
    bytes: Buffer.from("in"), ownerId });
  const restart = async () => {
    await fx.close();
    fx = await mkHub({ enableLocalEnv: true, models: fx.models,
      config: { stateDir: fx.stateDir, identityDir: fx.identityDir,
      localEnvRoot: fx.localEnvRoot, maxConcurrentWorkers: 2, roles: extCfg.roles, externalClients: extCfg.externalClients } });
    attach();
    return fx.hub;};
  return { get hub() {
    return fx.hub; }, get api() {
    return fx.api; }, requests, dispatch, snap, tasks, waitTask, up, restart, coder };}

describe("Project Scheduler State Invariants", () => {
  it("serializes writers, enforces FIFO, isolates offline/subagent/cleanupPending & paths",
    () => {
    const [claim, rel] = [tryClaimSlot, releaseSlot];
    const [a, b, rd, oth] = [tkt("T1", "/p/shop"), tkt("T2", "/p/shop"),
      tkt("T3", "/p/shop", { readOnly: true }), tkt("T4", "/p/notes")];
    const s = mkSchedState(a, b, rd, oth);
    eq(claim(s, a.id, 3), true);
    a.status = "running";
    eq([claim(s, b.id, 3), claim(s, rd.id, 3)], [false, true]);
    rd.status = "running";
    eq([claim(s, oth.id, 3), computeSlotSummary(s, 3).used, s.slots.writeHolders],
      [true, 3, [a.id, oth.id]]);
    rel(s, a.id);
    a.status = "ready";
    eq(claim(s, b.id, 3), true);

    const [par, nest] = [tkt("T1", "/p/shop"), tkt("T2", "/p/shop/web")];
    const s2 = mkSchedState(par, nest);
    eq([claim(s2, nest.id, 4), claim(s2, par.id, 4)], [false, true]);
    par.status = "running";
    eq(claim(s2, nest.id, 4), false);
    rel(s2, par.id);
    par.status = "ready";
    eq(claim(s2, nest.id, 4), true);

    const occ = tkt("T1", "/p/shop", { status: "running" });
    const s3 = mkSchedState(occ, tkt("T2", "/p/shop"),
      tkt("T3", "/p/off", { envId: "offline" }), tkt("T4", "/p/notes"));
    s3.slots.holders.push(occ.id);
    eq([claim(s3, "T4", 2, { isRunnable: (c) => c.envId !== "offline" }), s3.slots.holders],
      [true, ["T1", "T4"]]);

    const p = tkt("T1", "/p/shop", { status: "pausing" });
    const s4 = mkSchedState(p, tkt("T2", "/p/notes"));
    s4.slots.holders = [p.id];
    const child: SubagentRecord = { id: "T1:S-01", name: "c", role: "checker",
      roleLabel: "c", ticketId: "T1", parentConversationId: 2, conversationId: 3,
      readOnly: true, runs: 1, createdAt: 1, updatedAt: 1, state: "running" };
    s4.subagents![child.id] = child;
    eq([hasActiveSubagents(s4, p.id), rel(s4, p.id), claim(s4, "T2", 1)], [true, false, false]);
    child.state = "waiting";
    Object.assign(p, { status: "waiting", waiting: { reason: "user", since: 1 } });
    eq([rel(s4, p.id), claim(s4, "T2", 1)], [true, true]);

    const old = tkt("T1", "/p/shop", { status: "waiting", cleanupPending: true });
    const s5 = mkSchedState(old, tkt("T2", "/p/shop"), tkt("T3", "/p/notes"));
    s5.slots.holders = [old.id];
    eq(rel(s5, old.id), true);
    mo(s5.slots, { holders: [], writeHolders: ["T1"] });
    eq([claim(s5, "T2", 1), claim(s5, "T3", 1)], [false, true]);
    old.cleanupPending = false;
    eq(releaseProjectWrite(s5, old.id), true);
    rel(s5, "T3");
    s5.tickets.T3!.status = "ready";
    eq(claim(s5, "T2", 1), true);

    ([[tkt("T1", "C:\\Work\\Shop"), tkt("T2", "c:/work/shop/web"), true],
        [tkt("T1", "/p/shop"), tkt("T2", "/p/shopping"), false],
          [tkt("T1", "/link", { directoryId: "inode:42" }),
        tkt("T2", "/act", { directoryId: "inode:42" }), true],
        [tkt("T1", "/p/shop"), tkt("T2", "/p/shop", { envId: "remote" }), false],
    ] as const).forEach(([t1, t2, exp]) => eq(ticketsShareWriteScope(t1, t2), exp));

    const w = tkt("T1", "/p/shop",
      { status: "waiting", projectId: "P1", waiting: { reason: "env", since: 1 } });
    const s6 = mkSchedState(w);
    const topic: TopicSummary = { id: "t", conversationId: 2, title: "w", projectId: "P1",
      createdAt: 1, updatedAt: 1 };
    s6.topics = { t: topic, del: { ...topic, id: "del", deletedAt: 2 } };
    eq([listSortedTopics(s6), isTicketUnfinished(w)], [[topic], true]);
    mo(toTicketCardView(w, []), { projectId: "P1", waiting: { reason: "env" } });
    w.status = "stopped";
    eq(isTicketUnfinished(w), false);});});

describe("Durable Project Worker Scheduling", () => {
  it("pauses unbound old schedules before starting work, parks kulo_report blockers & preserves preexisting waits",
    async () => {
    let legacyRuns = 0;
    const m1 = await runSched({ onExtRun: () => { legacyRuns++; },
      seed: (s, rId, [wId]) => {
        s.topics = { origin: { id: "origin", title: "o", conversationId: rId, createdAt: 1,
          updatedAt: 1 } };
        return [{ t: tkt("T1", "/s",
          { workerConversationId: wId, originTopicId: "origin", originConversationId: rId,
          schedule: { executeAt: Date.now() - 1000, repeatEverySeconds: 60,
            nextRunAt: null } }) }];},});
    await m1.waitDone();
    const s1 = await m1.snap();
    mo(s1.tickets.T1, { status: "waiting", waiting: { reason: "time" }, schedule: {
      nextRunAt: null, plan: { pauseReason: expect.stringContaining("旧计划尚未绑定成员") },
    } });
    eq([legacyRuns, s1.tickets.T1?.activeTaskId, s1.tickets.T1?.wakePending], [0, undefined, undefined]);

    const q = "8080 还是 9090？";
    let wReqs = 0;
    let acked = false;
    const relays: string[] = [];
    let m2!: Awaited<ReturnType<typeof runSched>>;
    m2 = await runSched({
      onExtRun: () => { wReqs += 1; },
      onExtInspect: (req, info) => ({
        type: "run" as const,
        run: {
          id: req.runId, taskId: info.ticketId, runEpoch: info.runEpoch, kind: "codex" as const,
          state: acked ? "completed" as const : "running" as const,
          events: [], permissions: [], startedAt: 1, updatedAt: 2, nextSequence: 2,
          text: "", quiescent: acked,
          ...(!acked ? { pendingReports: [{ id: "pr-1", kind: "report" as const, args: { state: "blocked", summary: "确认", question: q } }] } : {}),
        },
      }),
      consumeExternalPendingReports: async (t, reps, c) => {
        const rep = reps[0]!;
        await m2.h.commit(async (tx) => {
          const live = (await tx.doc(StateDoc)).tickets[t.id]!;
          live.latestReport = { state: "blocked", summary: String(rep.args.summary ?? "确认"), question: q, at: Date.now() };
        }, c);
        acked = true;
        return reps.map((r) => r.id);
      },
      respond: (req) => {
        const txt = allUserText(req);
        if (txt.includes("[KULO_WORKER_RELAY]"))
          return (relays.push(txt), textTurn(q));
        return textTurn("done");
      },
      seed: (s, rId,
        [wId]) => ((s.conversationToTicket[String(wId)] = "T1"), [{ t: tkt("T1", "/s",
        { workerConversationId: wId, originConversationId: rId, originTopicId: "root" }) }]),});
    await m2.waitDone();
    await m2.root.waitForIdle(ctx);
    const s2 = await m2.snap();
    mo(s2.tickets.T1, { status: "waiting", waiting: { reason: "coordinator", detail: q },
      latestReport: { state: "blocked", question: q } });
    eq([s2.slots.holders, wReqs], [[], 1]);
    has(relays[0], `Blocking Question: ${q}`);
    mo((await m2.root.entries({}, 20, undefined, ctx)).items.find(RelE.is)?.data,
      { state: "blocked", question: q });

    const m3 = await runSched({maxWorkers: 0, noWorker: true,
      seed: (s) => (Object.assign(s.slots,
        SLOTS1), [{ t: tkt("T1", "/s",
          { status: "blocked", waiting: { reason: "user", since: 1, detail: "确认" },
        latestReport: { state: "blocked", summary: "等", question: "确认", at: 1 } }) }]),});
    await m3.waitDone();
    const s3 = await m3.snap();
    mo(s3.tickets.T1, { status: "waiting", waiting: { reason: "user", detail: "确认" } });
    mo(s3.slots, { holders: [], writeHolders: [] });});

  it.each([false, true])("admits queued instructions once without clearing newer (replace=%s)",
    async (replace) => {let h!: Harness;
    let repP: Promise<unknown> | undefined;
    const adm: Array<{ text?: string; attachments: string[] }> = [];
    const extReqs: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    const m = await runSched({
      onExtRun: (req) => { extReqs.push(req); },
      materializeExternalAttachments: async (t, attachments) => {
        adm.push({ text: t.resumePrompt, attachments: [...attachments] });
        if (replace) {
          repP = h.commit(async (tx) => void Object.assign((await tx.doc(StateDoc)).tickets.T1!,
            { resumePrompt: "newer", resumeAttachmentIds: ["new-att"] }), ctx);
        }
        return attachments.map((id) => ({ id, name: `${id}.txt`, mimeType: "text/plain", path: `/tmp/${id}.txt`, size: 4 }));
      },
      seed: (_s, _r, [wId]) => [{
        t: tkt("T1", "/s", { workerConversationId: wId, inputAttachmentIds: ["o-att"], resumePrompt: "queued", resumeAttachmentIds: ["q-att"] }),
        input: { promptOverride: null },
      }],
    });
    h = m.h;
    await waitFor(async () => (await m.snap()).tickets.T1?.status === "ready");
    await repP;
    eq(adm, [{ text: "queued", attachments: ["o-att", "q-att"] }]);
    has(extReqs[0]?.prompt, "queued");
    has(extReqs[0]?.prompt, "o-att.txt");
    has(extReqs[0]?.prompt, "q-att.txt");
    const cur = (await m.snap()).tickets.T1!;
    expect(cur.completedAt).toBeGreaterThan(cur.createdAt);
    eq([cur.startedRunningAt, cur.resumePrompt, cur.resumeAttachmentIds],
      [undefined, replace ? "newer" : undefined, replace ? ["new-att"] : undefined]);});

  it("parks offline tickets, fences stale/aborted epochs & persists timed waits", async () => {
    let reqs = 0;
    const mOff = await runSched({online: { local: true, offline: false }, workerCount: 2,
        onExtRun: () => { reqs += 1; }, seed: (_s, _r, [w1, w2]) => [
        { t: tkt("T1", "/o", { envId: "offline", workerConversationId: w1 }) },
        { t: tkt("T2", "/n", { workerConversationId: w2 }) }],});
    await waitFor(async () => (await mOff.snap()).tickets.T2?.status === "ready");
    mo((await mOff.snap()).tickets.T1, { status: "waiting", waiting: { reason: "env" } });
    eq([(await mOff.workers[0]!.entries({}, 20, undefined, ctx)).items.length, reqs > 0],
      [0, true]);

    let stale = 0;
    const [entered, gt] = [gate(), gate()];
    const settled: string[] = [];
    const mEp = await runSched({
        materializeExternalAttachments: async () => (entered.resolve(), await gt.promise, []),
        onTicketSettled: (id) => settled.push(id), onExtRun: () => { stale += 1; },
        seed: (_s, _r, [wId]) => [{ t: tkt("T1", "/s", { workerConversationId: wId, inputAttachmentIds: ["a1"] }) }],});
    await entered.promise;
    await mEp.h.commit(async (tx) => void Object.assign((await tx.doc(StateDoc)).tickets.T1!,
      { runEpoch: 2, activeTaskId: mEp.tids[0]! + 100 }), ctx);
    gt.resolve();
    await sleep(80);
    mo((await mEp.snap()).slots, SLOTS1);
    eq([stale, settled], [0, []]);

    const mAb = await runSched({ maxWorkers: 0, noWorker: true,
      onTicketSettled: (id) => settled.push(id), seed: () => [{ t: tkt("T1", "/s") }] });
    await sleep(30);
    await mAb.h.commit(async (tx) => {
      const s = await tx.doc(StateDoc);
      Object.assign(s.tickets.T1!, { runEpoch: 2, status: "running" });
      Object.assign(s.slots, SLOTS1);}, ctx);
    await mAb.h.abortTask(mAb.tids[0] as never, ctx);
    mo((await mAb.snap()).slots, SLOTS1);
    eq(settled, []);

    let wakes = 0;
    let mTm!: Awaited<ReturnType<typeof runSched>>;
    mTm = await runSched({sqliteFile: j(tmpDir("kulo-tm-"), "s.sqlite"),
      onExtInspect: async (req, info) => {
        await mTm.h.commit(async (tx) => {
          (await tx.doc(StateDoc)).tickets.T1!.waiting = { reason: "time", since: Date.now(), until: Date.now() + 900 };
        }, ctx);
        return {
          type: "run" as const,
          run: {
            id: req.runId, taskId: info.ticketId, runEpoch: info.runEpoch, kind: "codex" as const,
            state: "completed" as const, events: [], permissions: [], startedAt: 1, updatedAt: 2,
            nextSequence: 2, text: "parked", quiescent: true,
          },
        };
      },
      resumeWaitingTicket: async (id, c) => mTm.h.commit(async (tx) => {
        const cand = (await tx.doc(StateDoc)).tickets[id]!;
        if (cand.waiting?.reason !== "time")
          return;
        wakes += 1;
        Object.assign(cand, { runEpoch: cand.runEpoch + 1, status: "queued", waiting: undefined,
          activeTaskId: undefined });}, c),
      seed: (_s, _r, [wId]) => [{ t: tkt("T1", "/s", { workerConversationId: wId }) }],});
    await waitFor(async () => (await mTm.snap()).tickets.T1?.status === "waiting");
    eq((await mTm.snap()).slots.holders, []);
    await mTm.reopen();
    await waitFor(() => wakes === 1);
    const after = await mTm.snap();
    mo(after.tickets.T1, { status: "queued", runEpoch: 2 });
    eq(after.slots.holders, []);});});

describe("Scheduled Worker Tickets (Native Durable Waits & HTTP)", () => {
  it("does not re-arm a completed member task when its originating topic was deleted", async () => {
    const f = await openSchedHub();
    const topic = await f.hub.createTopic("定时巡检来源");
    const { id } = await f.hub.dispatchTicket({ commandId: "repeat-before-delete", title: "巡检",
      goal: "执行巡检", scope: "目录", memberId: f.coder.id, originConversationId: topic.conversationId });
    await waitSt(f.hub, id, "ready");
    const next = await f.hub.harness.commit(async tx => {
      const state = await tx.doc(StateDoc), t = state.tickets[id]!;
      state.topics![topic.id]!.deletedAt = Date.now();
      t.schedule = { executeAt: Date.now(), nextRunAt: null, repeatEverySeconds: 60 };
      return scheduleNextRepeatInTx(tx, state, t, Date.now(), {});
    }, ctx);
    eq(next, { scheduled: false, waiting: false });
    const ticket = (await f.snap()).tickets[id]!;
    mo(ticket, { status: "ready", schedule: { nextRunAt: null } });
    expect(ticket.schedule?.plan?.pauseReason).toBeUndefined();
  });

  it("atomically assigns conversations, rejects bad admission & repairs attachment scopes",
    async () => {
    const f = await openSchedHub();
    const convIds = async () => (await f.hub.harness.commit(
      (tx) => tx.scanConversations({}, 100), ctx)).items.map((r) => Number(r.id));
    const orig = new Set(await convIds());
    const fut = new Date(Date.now() + 86_400_000).toISOString();
    await rej(f.hub.dispatchTicket({ commandId: "__proto__", title: "b", goal: "g",
      scope: "s" }),
      { code: "invalid_command_id" });
    await rej(f.hub.dispatchTicket({ commandId: "bad-r", title: "r", goal: "g", scope: "s", memberId: f.coder.id,
      executeAt: fut, supersedes: [{ ticketId: "missing", reason: "r" }] }), /替代/);
    eq((await f.snap()).tickets, {});

    const submit = (commandId: string) => f.hub.dispatchTicket({ commandId, title: "t",
      goal: "g", scope: "ws", memberId: f.coder.id, executeAt: fut });
    const [first, replay, indep] = await Promise.all([submit("first"), submit("first"), submit("indep")]);
    eq([replay.id === first.id, indep.id !== first.id], [true, true]);
    const recs = Object.values((await f.snap()).tickets);
    eq((await convIds()).filter((id) => !orig.has(id)).sort(),
      recs.map((t) => t.workerConversationId).sort());
    for (const rec of recs) {
      eq([rec.externalExecution?.binding.kind, rec.scratchDir?.endsWith(`/scratch/${rec.id}`)], ["opencode", true]);
      eq(rec.memberExecution?.memberId, f.coder.id);
      const mand = buildExternalAgentPrompt({ ticket: rec, instructions: "code", workspaceMode: "staged", materialized: [] }).developerInstructions;
      has(mand, rec.workspaceDir);
      has(mand, "scratch notes");}

    const [inp, oth] = [f.up("o.txt"), f.up("x.txt", "other")];
    const attP = { commandId: "att-r", title: "a", goal: "g", scope: "s", memberId: f.coder.id, executeAt: fut,
      attachmentIds: [inp.id] };
    const origBind = f.hub.uploads.bindAttachments.bind(f.hub.uploads);
    vi.spyOn(f.hub.uploads, "bindAttachments").mockImplementation((refs, scope, ...rest) => {
      if (scope.startsWith("ticket:"))
        throw new Error("meta fail");
      origBind(refs, scope, ...rest);});
    await rej(f.hub.dispatchTicket(attP), "meta fail");
    vi.restoreAllMocks();
    await f.restart();
    const otherT = await f.hub.createTopic("other");
    await rej(f.hub.dispatchTicket({ ...attP, originConversationId: otherT.conversationId }),
      { code: "dispatch_command_conflict" });
    await rej(f.hub.dispatchTicket({ ...attP, attachmentIds: [oth.id] }), { code: "dispatch_command_conflict" });
    const attC = await f.hub.dispatchTicket(attP);
    const attW = (await f.snap()).tickets[attC.id]!.workerConversationId;
    eq(f.hub.uploads.getUpload(inp.id)?.record.referenceScopes,
      expect.arrayContaining([`conversation:${attW}`, `ticket:${attC.id}`]));
    eq(f.hub.uploads.getUpload(oth.id)?.record.referenceScopes, []);

    const eb = f.hub.getSettingsView().blocks.executor;
    await f.hub.updateSettingsBlock("executor", eb.revision, { ...eb.value, paused: true });
    eq((await submit("first")).id, first.id);
    await rej(submit("new-p"), /派发当前已暂停/);

    const seenSc: string[][] = [];
    let aId = "";
    const f2 = await openSchedHub(() => (seenSc.push(f2.hub.uploads.getUpload(aId)?.record.referenceScopes ??
      []), rt("完成")));
    aId = f2.up("w.txt").id;
    vi.spyOn(f2.hub.uploads, "bindAttachments").mockImplementationOnce(() => {
      throw new Error("interrupted"); });
    await rej(f2.hub.dispatchTicket({ commandId: "s-att", title: "s", goal: "g", scope: "s", memberId: f2.coder.id,
      executeAt: new Date(Date.now() + 900).toISOString(), attachmentIds: [aId] }), "interrupted");
    const [adm] = Object.values((await f2.snap()).tickets);
    await f2.restart();
    await f2.waitTask((l) => l.some((e) => e.id === adm!.id && e.status === "ready"));
    eq(seenSc[0],
      expect.arrayContaining([`conversation:${adm!.workerConversationId}`,
      `ticket:${adm!.id}`]));});

  it("creates from chat, defers follow-ups, repeats serially & fences delete/offline/HTTP",
    async () => {
    let [stage, execAt] = [0, 0];
    const fChat = await openSchedHub(() => rt("完成"), (req) => {
      if (stage++ === 0)
      return tt("kulo_status", {});
      if (stage > 2)
        return "收到";
      const snap = JSON.parse(toolResultText(toolResults(req, "kulo_status")[0]) || "{}");
      eq(snap.time_zone, Intl.DateTimeFormat().resolvedOptions().timeZone);
      execAt = Date.parse(snap.current_time) + 900;
      return tt("kulo_dispatch", { command_id: "c-s", title: "整理", goal: "G_c", scope: "目录", member_id: fChat.coder.id,
        execute_at: new Date(execAt).toISOString() });});
    await sendW(fChat.hub, "整理资料", { requestId: "c-ch" });
    const created = (await fChat.tasks())[0]!;
    mo(created, { status: "waiting", schedule: { executeAt: execAt, nextRunAt: execAt },
      waiting: { reason: "time", until: execAt } });
    await fChat.hub.steerTicket({ commandId: "add-r", ticketId: created.id,
      text: "ALSO_CHECK_REFERENCES" });
    eq(fChat.requests, []);
    const before = (await fChat.snap()).tickets[created.id]!;
    await waitFor(async () => (await fChat.hub.harness.commit(
      (tx) => tx.task(before.activeTaskId as never), ctx))?.state.status === "sleeping");
    await fChat.restart();
    await fChat.waitTask((l) => l[0]?.status === "ready");
    eq(fChat.requests.length, 1);
    has(fChat.requests[0]?.prompt, "ALSO_CHECK_REFERENCES");

    const gt = gate();
    let runs = 0;
    const fRep = await openSchedHub(async () => (++runs === 1 && await gt.promise, rt("done")));
    const anchor = Date.now() + 100;
    const repC = await fRep.dispatch("rep", anchor, 1);
    await waitFor(() => runs === 1);
    eq((await fRep.tasks())[0]?.schedule?.nextRunAt, null);
    await sleep(2150);
    eq(runs, 1);
    const fin = Date.now();
    gt.resolve();
    await fRep.waitTask((l) => l[0]?.schedule?.nextRunAt != null);
    const nextRun = (await fRep.tasks())[0]!.schedule!.nextRunAt!;
    eq([nextRun > fin, (nextRun - anchor) % 1000], [true, 0]);
    await waitFor(() => runs === 2);
    await fRep.hub.stopScheduledTask(repC.id);
    mo((await fRep.tasks())[0], { status: "stopped", schedule: { nextRunAt: null } });

    const fM = await openSchedHub(undefined, undefined, true);
    const base = { commandId: "inv", title: "i", goal: "g", scope: "s" };
    const nowIso = new Date().toISOString();
    for (const bad of [{ executeAt: "not-a-date" }, { executeAt: "2026-11-16T09:00:00" },
        { executeAt: "2026-99-99T00:00:00Z" },
      { repeatEverySeconds: 60 }, { executeAt: nowIso, repeatEverySeconds: 0 },
        { executeAt: nowIso, repeatEverySeconds: -1 },
          { executeAt: nowIso, repeatEverySeconds: 0.5 },
        { executeAt: nowIso, repeatEverySeconds: Number.MAX_SAFE_INTEGER },
    ]) await rej(fM.hub.dispatchTicket({ ...base, ...bad }),
      { status: 400, code: "invalid_schedule" });

    const ht = await fM.dispatch("http", Date.now() + 60_000, 60);
    const api = fM.api!;
    for (const [m, p] of [["GET", ST_API], ["POST", `${ST_API}/${ht.id}/stop`],
      ["DELETE",
        `${ST_API}/${ht.id}`]] as const) {eq((await api.request(m, p, { token: null })).status,
        401);}
    eq((await api.get<any>(ST_API)).data.tasks, [expect.objectContaining({ id: ht.id })]);
    for (let i = 0; i < 2; i++)
      eq((await api.post<any>(`${ST_API}/${ht.id}/stop`)).data.task.status, "stopped");
    for (let i = 0; i < 2; i++)
      eq((await api.del(`${ST_API}/${ht.id}`)).status, 200);
    eq((await api.get<any>(ST_API)).data, { tasks: [] });
    for (const [m, p, b] of [["POST", `${ST_API}/${ht.id}/stop`, undefined],
      ["DELETE", `${ST_API}/missing`, undefined], ["POST", ST_API, {}]] as const) {
      eq((await api.request(m, p, { body: b })).status, 404);}

    const due = Date.now() + 900;
    const [stopped, deleted] = [await fM.dispatch("sk", due, 1), await fM.dispatch("dh", due, 1)];
    await fM.hub.stopScheduledTask(stopped.id);
    const ep = (await fM.snap()).tickets[stopped.id]!.runEpoch;
    await fM.hub.stopScheduledTask(stopped.id);
    eq((await fM.snap()).tickets[stopped.id]!.runEpoch, ep);
    await fM.hub.deleteScheduledTask(deleted.id);
    eq((await fM.tasks()).map((i) => i.id), [stopped.id]);
    await fM.restart();
    await sleep(Math.max(0, due - Date.now()) + 150);
    eq(fM.requests, []);
    mo((await fM.snap()).tickets[deleted.id],
      { status: "stopped", schedule: { nextRunAt: null, deletedAt: expect.any(Number) } });

    const doneO = await fM.dispatch("do", Date.now() + 50);
    await fM.waitTask((l) => l.find((t) => t.id === doneO.id)?.status === "ready");
    await fM.hub.deleteScheduledTask(doneO.id);
    mo((await fM.snap()).tickets[doneO.id],
      { status: "ready", latestReport: { state: "ready", summary: "完成" },
      schedule: { deletedAt: expect.any(Number) } });

    const fOff = await openSchedHub();
    const offC = await fOff.dispatch("off", Date.now() + 180);
    const origD = fOff.hub.envManager.getEnvDescriptor.bind(fOff.hub.envManager);
    const offSpy = vi.spyOn(fOff.hub.envManager,
      "getEnvDescriptor").mockImplementation((id) => {
      const v = origD(id);
      return v ? { ...v, online: false } : v;});
    await fOff.waitTask((l) => l[0]?.waiting?.reason === "env");
    eq(fOff.requests, []);
    offSpy.mockRestore();
    await fOff.restart();
    await fOff.waitTask((l) => l[0]?.status === "ready");
    eq((await fOff.tasks())[0]?.envId, offC.envId);});

  it.each(["report",
    "failed"] as const)("relays scheduled question once after external_%s & fences repeat deletion",
    async (mode) => {const q = "是否授权？";
    const f = await openSchedHub(
      () => tt("kulo_report", { state: "blocked", summary: "授权", question: q }),
      [() => tt("kulo_status", {}), () => tt("kulo_dispatch", { command_id: `q-${mode}`, member_id: f.coder.id,
        title: "定时检查", goal: "检查状态", scope: "指定文件", execute_at: new Date(Date.now() + 600).toISOString(), repeat_every_seconds: 1 }),
      "收到"],
      false,
      mode === "report" ? undefined : async (run, hub) => {
        if (mode === "failed") { run.finish("failed", q); return; }
        await scriptedToExtRun(() => hub, () => tt("kulo_report", { state: "blocked", summary: "授权", question: q }))(run);
      },
    );
    await sendW(f.hub, "让 Coder 每秒执行一次定时巡检", { requestId: "scheduled-check" });
    const [card] = await f.tasks();
    expect(card).toBeDefined();
    expect((await f.snap()).tickets[card!.id]?.agentAssignment?.source).toBe("explicit");
    const expR = mode === "report" ? "coordinator" : "user";
    await f.waitTask((l) => l[0]?.waiting?.reason === expR);
    await waitFor(async () => (await f.hub.rootConversation.context(ctx)).entries.filter(RelE.is).length === 1);
    await f.hub.rootConversation.waitForIdle(ctx);
    mo((await f.hub.rootConversation.context(ctx)).entries.filter(RelE.is)[0]?.data,
      { ticketId: card!.id, state: "blocked", question: mode === "report" ? q : expect.stringContaining(q) });
    mo((await f.tasks())[0], { status: "waiting", waiting: { reason: expR, detail: mode === "report" ? q : expect.stringContaining(q) },
      schedule: { nextRunAt: null } });
    if (mode === "report") {
      const gt = gate();
      let ent = false;
      const fD = await openSchedHub(async () => ((ent = true), await gt.promise, rt("done")));
      const dc = await fD.dispatch("dr", Date.now() + 50, 1);
      await waitFor(() => ent);
      const rm = fD.hub.deleteScheduledTask(dc.id);
      await waitFor(async () => (await fD.hub.getBoardSnapshot()).tickets[0]?.status === "stopped");
      gt.resolve();
      await rm;
      eq([await fD.tasks(), (await fD.snap()).tickets[dc.id]?.schedule?.nextRunAt], [[], null]);
      await fD.restart();
      eq(fD.requests.length, 1);}});});
