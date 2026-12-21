import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { LocalConnectionVault } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { compact } from "../core/validation.js";
import { cloneDurable } from "../ticket-card-view.js";
import type { KuloUploadStore } from "../uploads.js";
import { a2aDriver } from "./drivers/a2a.js";
import { claudeManagedDriver } from "./drivers/claude-managed.js";
import { cursorCloudDriver, devinDriver } from "./drivers/cursor-devin.js";
import { geminiDeepResearchDriver } from "./drivers/gemini-deep-research.js";
import { googleJulesDriver } from "./drivers/google-jules.js";
import { manusDriver } from "./drivers/manus.js";
import { perplexityDriver } from "./drivers/perplexity.js";
import {
  RemoteBridgeIngressClient,
  type SyntheticBridgeRequest,
  type SyntheticBridgeResponse,
} from "./ingress-client.js";
import { PersonalBridgeManager } from "./personal-bridge.js";
import {
  connectPersonalBotFlow,
  PERSONAL_BOT_CHAT_MCP_TOOLS,
  PersonalBotChatStore,
  sendPersonalBotMessageFlow,
  updatePersonalBotFlow,
  type PersonalBotsBridgePorts,
} from "./personal-bridge-chat.js";
import { PersonalBridgeOAuthManager } from "./personal-bridge-oauth.js";
import {
  assertRemotePrivacyGuard,
  DEFAULT_REMOTE_CAPABILITIES,
  DEFAULT_REMOTE_POLL_MS,
  remoteRunToExternalRun,
  type RemoteAgentArtifactInput,
  type RemoteAgentAttention,
  type RemoteAgentDriver,
  type RemoteAgentProbeResult,
  type RemoteAgentRunRecord,
  type RemoteAgentSecretResolver,
} from "./types.js";

const MAX_STORED_RUNS = 256;
const MAX_POLL_FAILURES = 8;

interface RemoteAgentRunsState {
  runs: Record<string, RemoteAgentRunRecord>;
}

export const RemoteAgentRunsDoc = defineDoc<RemoteAgentRunsState & JsonObject>({
  kind: "kulo.remote-agent-runs",
  version: 1,
  scope: "session",
  initial: () => ({ runs: {} }) as RemoteAgentRunsState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface ParkedRemoteSettlementInput {
  runId: string;
  taskId: string;
  runEpoch: number;
  state: "ready" | "failed" | "blocked";
  summary: string;
  deliverable?: string;
  attachments?: P.ChatAttachment[];
  attention?: RemoteAgentAttention;
  at: number;
}

export interface RemoteAgentServiceOptions {
  harness: Harness;
  vault?: LocalConnectionVault;
  uploads: KuloUploadStore;
  secrets: RemoteAgentSecretResolver;
  hubId: () => string;
  rememberSecrets?: (values: readonly string[]) => void;
  dispatchBridgeRequest?: (
    req: SyntheticBridgeRequest,
    bridge: PersonalBridgeManager,
    oauth?: PersonalBridgeOAuthManager,
    publicBaseUrl?: string,
  ) => Promise<SyntheticBridgeResponse>;
  onPersonalBotsChanged?: (accountId?: string) => void;
  onInboundBotMessage?: (event: { accountId: string; botName: string; title?: string; text: string; at: number }) => void;
  onParkedSettlement?: (input: ParkedRemoteSettlementInput) => Promise<void> | void;
  onArtifactsMaterialized?: (taskId: string, assets: readonly P.ChatAttachment[]) => Promise<void> | void;
  getTicketSummaryMeta?: (taskId: string) => Promise<{ title: string; goal: string; scope: string; acceptance?: string; contextSummary?: string; workerConversationId?: number; originConversationId?: number } | undefined>;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  now?: () => number;
  extraDrivers?: readonly RemoteAgentDriver[];
}

function createPersonalBridgeDriver(
  kind: P.PersonalExternalAgentKind,
  bridge: PersonalBridgeManager,
  ingress: RemoteBridgeIngressClient,
): RemoteAgentDriver {
  return {
    kind,
    plane: "hub",
    requiresPublicIngress: true,
    async probe(ctx): Promise<RemoteAgentProbeResult> {
      const status = ingress.getStatus();
      const snap = await bridge.getSnapshotView();
      const accountId = ctx.binding.bridgeAccountId?.trim() || `${kind}:default`;
      const acc = snap.accounts.find((a) => a.accountId === accountId && a.agentKind === kind);
      if (!acc || !acc.enabled || !acc.hasToken) {
        return {
          ok: false,
          authenticated: false,
          models: [],
          capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
          error: `尚未在 Personal Bridge 中配置或启用账号「${accountId}」。`,
        };
      }
      if (!status.publicMcpUrl) {
        return {
          ok: false,
          authenticated: true,
          models: [],
          capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
          error: "Personal Bridge 尚未配置公网 HTTPS 入口（Cloudflare Tunnel / 自有 VPS / Official Relay）。",
        };
      }
      return {
        ok: true,
        version: `personal-bridge-${status.mode}`,
        authenticated: true,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
      };
    },
    async start(ctx) {
      const accountId = ctx.binding.bridgeAccountId?.trim() || `${kind}:default`;
      const snap = await bridge.getSnapshotView();
      const acc = snap.accounts.find((a) => a.accountId === accountId && a.enabled);
      if (!acc) {
        throw new KuloHttpError(409, "bridge_account_unavailable", `Personal Bridge 账号「${accountId}」不存在或已停用。`);
      }
      const viaOfficialRelay = ingress.isOfficialRelayActive();
      const effectiveTier: P.RemoteAgentPrivacyTier = viaOfficialRelay ? "public_safe" : ctx.privacyTier;
      await bridge.enqueueTask({
        runId: ctx.runId,
        taskId: ctx.taskId,
        runEpoch: ctx.runEpoch,
        accountId,
        agentKind: kind,
        title: ctx.title,
        goal: ctx.goal,
        scope: ctx.scope,
        acceptance: ctx.acceptance,
        contextSummary: ctx.contextSummary,
        followUp: ctx.sessionId ? ctx.prompt : undefined,
        privacyTier: effectiveTier,
        viaOfficialRelay,
        webhookRef: ctx.binding.webhookRef,
        attachments: ctx.attachments,
      });
      return {
        externalTaskId: ctx.runId,
        sessionId: ctx.runId,
        state: "running",
        progressSummary: kind === "muse"
          ? "任务已入队 Personal Bridge，等待 Meta Muse 定时拉单…"
          : `已通过 Personal Bridge 唤醒 ${P.EXTERNAL_CLIENT_KIND_LABELS[kind]}，等待认领执行…`,
        pollAfterMs: 60_000,
        metadata: { accountId, bridgeMode: true },
      };
    },
    async poll() {
      // Personal Bridge runs advance primarily via MCP tool callbacks & webhooks.
      return { state: "running", pollAfterMs: 60_000 };
    },
    async reply(ctx) {
      await bridge.notifyFollowUp(ctx.runId, ctx.message, ctx.binding.webhookRef);
      return { state: "running", progressSummary: "已通过 Personal Bridge 发送补充指令。", pollAfterMs: 60_000 };
    },
    async cancel(ctx) {
      await bridge.cancelTask(ctx.runId, ctx.binding.webhookRef);
    },
  };
}

export class RemoteAgentService {
  readonly #o: RemoteAgentServiceOptions;
  readonly #drivers = new Map<P.ExternalAgentKind, RemoteAgentDriver>();
  readonly #deltaListeners = new Set<(delta: P.ExternalAgentStreamDelta) => void>();
  readonly #inFlightPolls = new Map<string, Promise<RemoteAgentRunRecord>>();
  readonly bridge: PersonalBridgeManager;
  readonly oauth: PersonalBridgeOAuthManager;
  readonly chat: PersonalBotChatStore;
  readonly ingress: RemoteBridgeIngressClient;

  constructor(options: RemoteAgentServiceOptions) {
    this.#o = options;
    this.chat = new PersonalBotChatStore({
      harness: options.harness,
      redact: (t) => options.secrets.redact(t),
      onChanged: (accountId) => options.onPersonalBotsChanged?.(accountId),
      waitForInbox: (accountId, timeoutMs) => this.bridge.inboxWaiter.wait(accountId, timeoutMs),
      onInboundBotMessage: options.onInboundBotMessage,
      now: options.now,
    });
    this.bridge = new PersonalBridgeManager({
      harness: options.harness,
      vault: options.vault,
      uploads: options.uploads,
      redact: (t) => options.secrets.redact(t),
      isKnownSecret: options.secrets.isKnownSecret,
      rememberSecrets: options.rememberSecrets,
      getIngressStatus: () => this.ingress.getStatus(),
      baseFetch: options.baseFetch,
      allowPrivateNetwork: options.allowPrivateNetwork,
      now: options.now,
      chatHooks: {
        extraTools: PERSONAL_BOT_CHAT_MCP_TOOLS,
        onInitialize: (acc, clientName, ctx) => this.chat.recordHandshake(acc.accountId, clientName, ctx),
        onSubscriptionsChanged: (accountId) => options.onPersonalBotsChanged?.(accountId),
        onExtraTool: (acc, name, args, ctx) => this.chat.handleChatMcpTool(acc, name, args, ctx),
        onTaskEvent: async (ev) => {
          if (ev.status === "claimed" || ev.status === "working") {
            await this.chat.updateMessageStatusByTask(ev.accountId, ev.taskId, ev.status);
          } else if (ev.text) {
            await this.chat.appendBotMessage(ev.accountId, ev.botLabel, {
              text: ev.text, status: ev.status, taskId: ev.taskId,
              actionUrl: ev.actionUrl, options: ev.options, artifacts: ev.artifacts,
            });
          }
        },
      },
    });
    this.oauth = new PersonalBridgeOAuthManager({
      harness: options.harness,
      listAccounts: async (ctx) => {
        const snap = await this.bridge.getSnapshotView(ctx);
        const enriched = await this.chat.enrichAccounts(snap.accounts, this.ingress.getStatus().publicBaseUrl, ctx);
        return enriched.map((a) => ({ accountId: a.accountId, agentKind: a.agentKind, label: a.displayName || a.label, enabled: a.enabled }));
      },
      onAuthorized: ({ accountId, clientName }) => this.chat.recordHandshake(accountId, clientName),
      now: options.now,
    });
    this.ingress = new RemoteBridgeIngressClient({
      hubId: options.hubId,
      vault: options.vault,
      loadConfig: () => this.bridge.getIngressConfig(),
      saveConfig: (cfg) => this.bridge.saveIngressConfig(cfg),
      dispatchBridgeRequest: async (req) => {
        if (!options.dispatchBridgeRequest) {
          return { status: 503, headers: { "content-type": "application/json" }, body: Buffer.from('{"error":"Bridge dispatcher unavailable"}') };
        }
        return options.dispatchBridgeRequest(req, this.bridge, this.oauth, this.ingress.getBridgeEndpointBase());
      },
      redact: (t) => options.secrets.redact(t),
      baseFetch: options.baseFetch,
      allowPrivateNetwork: options.allowPrivateNetwork,
      now: options.now,
    });
    this.bridge.setCallbacks({
      onTaskProgress: (ev) => this.#onBridgeProgress(ev),
      onTaskAttention: (ev) => this.#onBridgeAttention(ev),
      onTaskResult: (ev) => this.#onBridgeResult(ev),
      onProviderWebhook: (ev) => this.#onProviderWebhook(ev),
    });
    const builtIn: RemoteAgentDriver[] = [
      geminiDeepResearchDriver,
      googleJulesDriver,
      manusDriver,
      perplexityDriver,
      a2aDriver,
      claudeManagedDriver,
      cursorCloudDriver,
      devinDriver,
      createPersonalBridgeDriver("dots", this.bridge, this.ingress),
      createPersonalBridgeDriver("grok-bot", this.bridge, this.ingress),
      createPersonalBridgeDriver("muse", this.bridge, this.ingress),
      createPersonalBridgeDriver("gemini-agent", this.bridge, this.ingress),
      ...(options.extraDrivers ?? []),
    ];
    for (const drv of builtIn) this.#drivers.set(drv.kind, drv);
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }

  registerDriver(driver: RemoteAgentDriver): void {
    this.#drivers.set(driver.kind, driver);
  }

  listRegisteredKinds(): P.ExternalAgentKind[] {
    return [...this.#drivers.keys()].sort();
  }

  isRemoteTicket(ticket: Readonly<Pick<P.TicketRecord, "envId" | "externalExecution">>): boolean {
    return ticket.envId === P.HUB_REMOTE_ENV_ID || P.isHubRemoteAgentBinding(ticket.externalExecution?.binding);
  }

  async start(): Promise<void> {
    await this.ingress.start();
  }

  async close(): Promise<void> {
    this.#deltaListeners.clear();
    this.bridge.inboxWaiter.close();
    await this.ingress.close();
  }

  onStreamDelta(listener: (delta: P.ExternalAgentStreamDelta) => void): () => void {
    this.#deltaListeners.add(listener);
    return () => { this.#deltaListeners.delete(listener); };
  }

  #emitDelta(record: Readonly<RemoteAgentRunRecord>, event?: P.ExternalAgentRuntimeEvent): void {
    const delta: P.ExternalAgentStreamDelta = compact({
      envId: P.HUB_REMOTE_ENV_ID,
      runId: record.runId,
      taskId: record.taskId,
      runEpoch: record.runEpoch,
      sequence: record.nextSequence,
      event,
      state: record.state,
      sessionId: record.sessionId ?? record.externalTaskId,
      error: record.error,
    });
    for (const listener of this.#deltaListeners) {
      try { listener(delta); } catch { /* listener error */ }
    }
  }

  getBridgeSnapshot(ctx: Context = BG): Promise<P.RemoteBridgeSnapshotView> {
    return this.bridge.getSnapshotView(ctx);
  }

  configureIngress(config: P.RemoteBridgeIngressConfig): Promise<P.RemoteBridgeIngressStatus> {
    return this.ingress.configure(config);
  }

  upsertBridgeAccount(input: Parameters<PersonalBridgeManager["upsertAccount"]>[0], ctx: Context = BG) {
    return this.bridge.upsertAccount(input, ctx);
  }

  async deleteBridgeAccount(accountId: string, ctx: Context = BG) {
    await this.bridge.deleteAccount(accountId, ctx);
    await this.oauth.revokeAccountTokens(accountId, ctx);
    await this.chat.deleteAccount(accountId, ctx);
  }

  #botPorts(): PersonalBotsBridgePorts {
    return {
      getSnapshotView: (c) => this.bridge.getSnapshotView(c),
      getStoredAccount: (id, c) => this.bridge.getStoredAccount(id, c),
      upsertAccount: (i, c) => this.bridge.upsertAccount(i, c),
      enqueueTask: (i, c) => this.bridge.enqueueTask(i, c),
      getIngressStatus: () => this.ingress.getStatus(),
      configureIngress: (cfg) => this.ingress.configure(cfg),
      isOfficialRelayActive: () => this.ingress.isOfficialRelayActive(),
      isKnownSecret: this.#o.secrets.isKnownSecret,
      bindAvatarUpload: (uploadId, accountId, ownerId) => {
        const loaded = this.#o.uploads.getUpload(uploadId);
        if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "image" || loaded.record.sourceProjectId) {
          throw new KuloHttpError(400, "invalid_bot_avatar", "头像必须是已上传的图片文件。");
        }
        this.#o.uploads.bindAttachments(
          [uploadId],
          `personal-bot:${accountId}`,
          ownerId,
          (sc) => sc.startsWith("personal-bot:"),
        );
      },
    };
  }

  async getPersonalBotsSnapshot(ctx: Context = BG): Promise<P.PersonalBotsWorkspaceSnapshot> {
    const snap = await this.bridge.getSnapshotView(ctx);
    return { ingress: snap.ingress, bots: await this.chat.enrichAccounts(snap.accounts, this.ingress.getBridgeEndpointBase(), ctx) };
  }

  connectPersonalBot(input: Parameters<typeof connectPersonalBotFlow>[2], ctx: Context = BG) {
    return connectPersonalBotFlow(this.chat, this.#botPorts(), input, ctx);
  }

  updatePersonalBot(accountId: string, patch: Parameters<typeof updatePersonalBotFlow>[3], ctx: Context = BG) {
    return updatePersonalBotFlow(this.chat, this.#botPorts(), accountId, patch, ctx);
  }

  sendPersonalBotMessage(accountId: string, text: string, ctx: Context = BG) {
    return sendPersonalBotMessageFlow(this.chat, this.#botPorts(), accountId, text, ctx);
  }

  async saveVaultCredential(ref: string, fields: Record<string, string>): Promise<void> {
    if (!this.#o.vault) throw new KuloHttpError(503, "vault_unavailable", "本地凭据库不可用。");
    const nonSecretKeys = new Set(["origin", "url", "baseUrl", "endpointUrl"]);
    const secretValues = Object.entries(fields)
      .filter(([k, v]) => !nonSecretKeys.has(k) && Boolean(v.trim()))
      .map(([, v]) => v);
    if (secretValues.length) this.#o.rememberSecrets?.(secretValues);
    await this.#o.vault.set(ref, fields);
  }

  async deleteVaultCredential(ref: string): Promise<void> {
    if (!this.#o.vault) throw new KuloHttpError(503, "vault_unavailable", "本地凭据库不可用。");
    await this.#o.vault.delete(ref);
  }

  async probeBinding(binding: P.ExternalAgentBinding, modelId?: string): Promise<RemoteAgentProbeResult> {
    const driver = this.#drivers.get(binding.kind);
    if (!driver) {
      return {
        ok: false,
        authenticated: null,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: `未找到云端驱动：${binding.kind}`,
      };
    }
    return driver.probe({
      binding,
      modelId,
      secrets: this.#o.secrets,
      baseFetch: this.#o.baseFetch,
      allowPrivateNetwork: this.#o.allowPrivateNetwork,
      now: this.#o.now,
    });
  }

  async #materializeResultArtifacts(
    record: Readonly<RemoteAgentRunRecord>,
    artifacts: readonly RemoteAgentArtifactInput[] | undefined,
  ): Promise<P.ChatAttachment[]> {
    if (!artifacts?.length) return [];
    const saved: P.ChatAttachment[] = [];
    const meta = await this.#o.getTicketSummaryMeta?.(record.taskId);
    for (const [idx, item] of artifacts.entries()) {
      let bytes: Buffer | undefined;
      let mimeType = item.mimeType || "text/plain";
      if (item.contentBase64) {
        bytes = Buffer.from(item.contentBase64, "base64");
      } else if (item.text !== undefined) {
        bytes = Buffer.from(item.text, "utf8");
      } else if (item.url) {
        bytes = Buffer.from(`Artifact URL: ${item.url}\n`, "utf8");
        mimeType = "text/plain";
      }
      if (!bytes || !bytes.byteLength) continue;
      const asset = this.#o.uploads.saveUpload({
        name: item.name || `remote-artifact-${idx + 1}.txt`,
        mimeType,
        bytes,
        ownerId: `remote-agent:${record.kind}`,
        idempotencyKey: `remote-art:${record.runId}:${idx}:${item.name}`,
      });
      this.#o.uploads.bindAttachments([asset], `ticket:${record.taskId}`, `remote-agent:${record.kind}`);
      if (meta?.workerConversationId !== undefined) {
        this.#o.uploads.bindAttachments([asset], `conversation:${meta.workerConversationId}`, `remote-agent:${record.kind}`);
      }
      if (meta?.originConversationId !== undefined) {
        this.#o.uploads.bindAttachments([asset], `conversation:${meta.originConversationId}`, `remote-agent:${record.kind}`);
      }
      saved.push(asset);
    }
    if (saved.length && this.#o.onArtifactsMaterialized) {
      await this.#o.onArtifactsMaterialized(record.taskId, saved);
    }
    return saved;
  }

  async #appendRunUpdate(
    runId: string,
    mutate: (run: RemoteAgentRunRecord, now: number) => P.ExternalAgentRuntimeEvent | undefined,
    ctx: Context = BG,
  ): Promise<{ run?: RemoteAgentRunRecord; event?: P.ExternalAgentRuntimeEvent }> {
    let snapshot: RemoteAgentRunRecord | undefined;
    let emitted: P.ExternalAgentRuntimeEvent | undefined;
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(RemoteAgentRunsDoc);
      const run = doc.runs[runId];
      if (!run) return;
      const now = this.#now();
      emitted = mutate(run, now);
      if (emitted) {
        run.events = [...run.events, emitted].slice(-40);
        run.nextSequence = Math.max(run.nextSequence, emitted.sequence + 1);
      }
      run.updatedAt = now;
      snapshot = cloneDurable(run);
    }, ctx);
    if (snapshot) this.#emitDelta(snapshot, emitted);
    return { run: snapshot, event: emitted };
  }

  async #onBridgeProgress(ev: { runId: string; taskId: string; summary: string; at: number }): Promise<void> {
    await this.#appendRunUpdate(ev.runId, (run, now) => {
      if (run.state === "completed" || run.state === "failed" || run.state === "cancelled") return undefined;
      run.state = "running";
      run.progressSummary = ev.summary;
      return { sequence: run.nextSequence, at: now, type: "state", text: ev.summary };
    });
  }

  async #onBridgeAttention(ev: { runId: string; taskId: string; attention: RemoteAgentAttention; at: number }): Promise<void> {
    const { run } = await this.#appendRunUpdate(ev.runId, (r, now) => {
      if (r.state === "cancelled" || r.state === "completed") return undefined;
      r.state = "waiting";
      r.attention = ev.attention;
      r.progressSummary = ev.attention.detail;
      return { sequence: r.nextSequence, at: now, type: "state", text: ev.attention.detail };
    });
    if (run) {
      await this.#o.onParkedSettlement?.({
        runId: run.runId,
        taskId: run.taskId,
        runEpoch: run.runEpoch,
        state: "blocked",
        summary: ev.attention.detail,
        attention: ev.attention,
        at: ev.at,
      });
    }
  }

  async #onBridgeResult(ev: {
    runId: string;
    taskId: string;
    state: "ready" | "failed";
    summary: string;
    deliverable?: string;
    artifacts?: RemoteAgentArtifactInput[];
    at: number;
  }): Promise<void> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, BG);
    const existing = doc?.runs?.[ev.runId];
    if (!existing) return;
    const savedAttachments = await this.#materializeResultArtifacts(existing, ev.artifacts);
    const { run } = await this.#appendRunUpdate(ev.runId, (r, now) => {
      r.state = ev.state === "ready" ? "completed" : "failed";
      r.text = ev.deliverable || ev.summary;
      r.progressSummary = ev.summary;
      r.error = ev.state === "failed" ? ev.summary : undefined;
      r.attention = undefined;
      r.artifacts = ev.artifacts;
      r.quiescent = true;
      return { sequence: r.nextSequence, at: now, type: "state", text: ev.summary };
    });
    if (run) {
      await this.#o.onParkedSettlement?.(compact({
        runId: run.runId,
        taskId: run.taskId,
        runEpoch: run.runEpoch,
        state: ev.state,
        summary: ev.summary,
        deliverable: ev.deliverable ?? ev.summary,
        attachments: savedAttachments.length ? savedAttachments : undefined,
        at: ev.at,
      }));
    }
  }

  async #onProviderWebhook(ev: {
    provider: string;
    externalTaskId?: string;
    taskId?: string;
    state: "running" | "waiting" | "completed" | "failed";
    summary?: string;
    deliverable?: string;
    artifacts?: RemoteAgentArtifactInput[];
    attention?: RemoteAgentAttention;
    at: number;
  }): Promise<void> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, BG);
    const target = Object.values(doc?.runs ?? {}).find((r) =>
      (ev.externalTaskId && r.externalTaskId === ev.externalTaskId)
      || (ev.taskId && r.taskId === ev.taskId),
    );
    if (!target) return;
    if (ev.state === "completed" || ev.state === "failed") {
      await this.#onBridgeResult({
        runId: target.runId,
        taskId: target.taskId,
        state: ev.state === "completed" ? "ready" : "failed",
        summary: ev.summary || (ev.state === "completed" ? `${ev.provider} 任务已完成。` : `${ev.provider} 任务失败。`),
        deliverable: ev.deliverable,
        artifacts: ev.artifacts,
        at: ev.at,
      });
    } else if (ev.state === "waiting" && ev.attention) {
      await this.#onBridgeAttention({ runId: target.runId, taskId: target.taskId, attention: ev.attention, at: ev.at });
    } else if (ev.summary) {
      await this.#onBridgeProgress({ runId: target.runId, taskId: target.taskId, summary: ev.summary, at: ev.at });
    }
  }

  async request(req: P.ExternalAgentRequest, ctx: Context = BG): Promise<P.ExternalAgentResponse> {
    if (req.operation === "detect") {
      const binding: P.ExternalAgentBinding = { kind: req.kind, envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub" };
      const res = await this.probeBinding(binding);
      return {
        type: "detection",
        detection: compact({
          kind: req.kind, installed: res.ok, authenticated: res.authenticated,
          version: res.version, models: res.models, capabilities: res.capabilities, error: res.error,
        }),
      };
    }
    if (req.operation === "probe") {
      const res = await this.probeBinding(req.binding, req.modelId);
      return {
        type: "detection",
        detection: compact({
          kind: req.binding.kind, installed: res.ok, authenticated: res.authenticated,
          version: res.version, models: res.models, capabilities: res.capabilities, error: res.error,
        }),
      };
    }
    if (req.operation === "run") return { type: "run", run: await this.#startRun(req, ctx) };
    if (req.operation === "inspect") return { type: "run", run: await this.#inspectRun(req, ctx) };
    if (req.operation === "steer") return { type: "run", run: await this.#steerRun(req, ctx) };
    if (req.operation === "cancel") return { type: "run", run: await this.#cancelRun(req.runId, ctx) };
    if (req.operation === "close") return { type: "run", run: await this.#closeRun(req.runId, ctx) };
    throw new KuloHttpError(400, "remote_agent_unsupported_op", `Hub Remote Plane 不支持操作：${req.operation}`);
  }

  async #startRun(req: Extract<P.ExternalAgentRequest, { operation: "run" }>, ctx: Context): Promise<P.ExternalAgentRun> {
    const driver = this.#drivers.get(req.binding.kind);
    if (!driver) {
      throw new KuloHttpError(400, "unsupported_remote_agent", `Unsupported external agent: ${req.binding.kind}`);
    }
    const viaOfficialRelay = Boolean(driver.requiresPublicIngress && this.ingress.isOfficialRelayActive());
    const privacyTier: P.RemoteAgentPrivacyTier = viaOfficialRelay ? "public_safe" : (req.binding.privacyTier ?? "public_safe");
    assertRemotePrivacyGuard({
      privacyTier,
      viaOfficialRelay,
      texts: [req.prompt, req.developerInstructions],
      attachments: req.attachments,
      isKnownSecret: this.#o.secrets.isKnownSecret,
    });
    const meta = await this.#o.getTicketSummaryMeta?.(req.taskId);
    const status = this.ingress.getStatus();
    const started = await driver.start({
      runId: req.requestId,
      taskId: req.taskId,
      runEpoch: req.runEpoch,
      title: meta?.title || req.taskId,
      goal: meta?.goal || req.prompt.slice(0, 1000),
      scope: meta?.scope || "",
      acceptance: meta?.acceptance,
      contextSummary: meta?.contextSummary,
      prompt: req.prompt,
      developerInstructions: req.developerInstructions,
      modelId: req.modelId,
      sessionId: req.sessionId,
      privacyTier,
      attachments: req.attachments ?? [],
      publicWebhookBaseUrl: status.publicWebhookBaseUrl,
      binding: req.binding,
      secrets: this.#o.secrets,
      baseFetch: this.#o.baseFetch,
      allowPrivateNetwork: this.#o.allowPrivateNetwork,
      now: this.#o.now,
    });
    const now = this.#now();
    const firstEv: P.ExternalAgentRuntimeEvent = {
      sequence: 1,
      at: now,
      type: "state",
      text: started.progressSummary || `${P.EXTERNAL_CLIENT_KIND_LABELS[req.binding.kind]} 已接单执行。`,
    };
    const record: RemoteAgentRunRecord = compact({
      runId: req.requestId,
      taskId: req.taskId,
      runEpoch: req.runEpoch,
      kind: req.binding.kind,
      binding: cloneDurable(req.binding),
      externalTaskId: started.externalTaskId,
      sessionId: started.sessionId ?? started.externalTaskId,
      state: started.state,
      text: started.text ?? "",
      progressSummary: started.progressSummary,
      events: [firstEv],
      nextSequence: 2,
      attention: started.attention,
      artifacts: started.artifacts,
      metadata: started.metadata,
      privacyTier,
      viaOfficialRelay: viaOfficialRelay || undefined,
      startedAt: now,
      updatedAt: now,
      nextPollAt: now + (started.pollAfterMs ?? DEFAULT_REMOTE_POLL_MS),
      pollFailures: 0,
      quiescent: started.state === "completed" || started.state === "failed" || started.state === "cancelled" ? true : undefined,
    });
    if (started.artifacts?.length) await this.#materializeResultArtifacts(record, started.artifacts);
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(RemoteAgentRunsDoc);
      doc.runs[record.runId] = cloneDurable(record);
      const keys = Object.keys(doc.runs);
      if (keys.length > MAX_STORED_RUNS) {
        const sorted = keys.sort((a, b) => (doc.runs[a]!.updatedAt - doc.runs[b]!.updatedAt));
        for (const oldKey of sorted.slice(0, keys.length - MAX_STORED_RUNS)) {
          const r = doc.runs[oldKey];
          if (r && (r.quiescent || r.state === "completed" || r.state === "failed" || r.state === "cancelled")) {
            delete doc.runs[oldKey];
          }
        }
      }
    }, ctx);
    this.#emitDelta(record, firstEv);
    return this.#formatRunWithAttention(record);
  }

  #formatRunWithAttention(record: Readonly<RemoteAgentRunRecord>, afterSequence?: number): P.ExternalAgentRun {
    const base = remoteRunToExternalRun(record, afterSequence);
    if (record.state === "waiting" && record.attention) {
      const att = record.attention;
      const detail = att.actionUrl ? `${att.detail}\n\n操作链接：${att.actionUrl}` : att.detail;
      return {
        ...base,
        state: "waiting",
        error: detail,
        text: record.text || detail,
      };
    }
    return base;
  }

  async #inspectRun(req: Extract<P.ExternalAgentRequest, { operation: "inspect" }>, ctx: Context): Promise<P.ExternalAgentRun> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, ctx);
    let record = doc?.runs?.[req.runId];
    if (!record) {
      throw new KuloHttpError(404, "remote_run_not_found", `远端执行记录 ${req.runId} 不存在。`);
    }
    const driver = this.#drivers.get(record.kind);
    const shouldPoll = Boolean(
      driver
      && !driver.requiresPublicIngress
      && (record.state === "running" || record.state === "starting")
      && record.externalTaskId
      && this.#now() >= record.nextPollAt,
    );
    if (shouldPoll) {
      const existingPoll = this.#inFlightPolls.get(req.runId);
      if (existingPoll) {
        record = await existingPoll;
      } else {
        const pollPromise = this.#pollOnce(driver!, record, ctx).finally(() => {
          if (this.#inFlightPolls.get(req.runId) === pollPromise) this.#inFlightPolls.delete(req.runId);
        });
        this.#inFlightPolls.set(req.runId, pollPromise);
        record = await pollPromise;
      }
    }
    return this.#formatRunWithAttention(record, req.afterSequence);
  }

  async #pollOnce(driver: RemoteAgentDriver, record: RemoteAgentRunRecord, ctx: Context): Promise<RemoteAgentRunRecord> {
    try {
      const polled = await driver.poll({
        runId: record.runId,
        taskId: record.taskId,
        runEpoch: record.runEpoch,
        externalTaskId: record.externalTaskId!,
        sessionId: record.sessionId,
        metadata: record.metadata,
        binding: record.binding,
        secrets: this.#o.secrets,
        baseFetch: this.#o.baseFetch,
        allowPrivateNetwork: this.#o.allowPrivateNetwork,
        now: this.#o.now,
      });
      if (polled.artifacts?.length) await this.#materializeResultArtifacts(record, polled.artifacts);
      const { run } = await this.#appendRunUpdate(record.runId, (r, now) => {
        if (r.state === "cancelled" || r.state === "completed") return undefined;
        r.state = polled.state;
        if (polled.text !== undefined) r.text = polled.text;
        if (polled.progressSummary !== undefined) r.progressSummary = polled.progressSummary;
        if (polled.error !== undefined) r.error = polled.error;
        if (polled.attention !== undefined) r.attention = polled.attention;
        if (polled.artifacts !== undefined) r.artifacts = polled.artifacts;
        if (polled.metadata) r.metadata = { ...r.metadata, ...polled.metadata };
        r.pollFailures = 0;
        r.nextPollAt = now + (polled.pollAfterMs ?? DEFAULT_REMOTE_POLL_MS);
        if (polled.state === "completed" || polled.state === "failed" || polled.state === "cancelled") {
          r.quiescent = true;
        }
        const evText = polled.progressSummary || polled.attention?.detail || polled.error;
        return evText ? { sequence: r.nextSequence, at: now, type: polled.state === "failed" ? "error" : "state", text: evText } : undefined;
      }, ctx);
      return run ?? record;
    } catch (err) {
      const msg = this.#o.secrets.redact(err instanceof Error ? err.message : String(err));
      const { run } = await this.#appendRunUpdate(record.runId, (r, now) => {
        r.pollFailures += 1;
        const backoff = Math.min(30_000, DEFAULT_REMOTE_POLL_MS * 2 ** Math.min(r.pollFailures, 4));
        r.nextPollAt = now + backoff;
        if (r.pollFailures >= MAX_POLL_FAILURES) {
          r.state = "uncertain";
          r.error = `远端状态轮询连续失败：${msg}`;
          r.quiescent = true;
        }
        return { sequence: r.nextSequence, at: now, type: "error", text: msg };
      }, ctx);
      return run ?? record;
    }
  }

  async #steerRun(req: Extract<P.ExternalAgentRequest, { operation: "steer" }>, ctx: Context): Promise<P.ExternalAgentRun> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, ctx);
    const record = doc?.runs?.[req.runId];
    if (!record) throw new KuloHttpError(404, "remote_run_not_found", `远端执行记录 ${req.runId} 不存在。`);
    const driver = this.#drivers.get(record.kind);
    assertRemotePrivacyGuard({
      privacyTier: record.privacyTier,
      viaOfficialRelay: record.viaOfficialRelay,
      texts: [req.prompt],
      isKnownSecret: this.#o.secrets.isKnownSecret,
    });
    if (driver?.reply && record.externalTaskId) {
      const res = await driver.reply({
        runId: record.runId,
        taskId: record.taskId,
        runEpoch: record.runEpoch,
        externalTaskId: record.externalTaskId,
        sessionId: record.sessionId,
        metadata: record.metadata,
        message: req.prompt,
        binding: record.binding,
        secrets: this.#o.secrets,
        baseFetch: this.#o.baseFetch,
        allowPrivateNetwork: this.#o.allowPrivateNetwork,
        now: this.#o.now,
      });
      const { run } = await this.#appendRunUpdate(record.runId, (r, now) => {
        r.state = res?.state ?? "running";
        r.attention = undefined;
        if (res?.text) r.text = res.text;
        r.nextPollAt = now + (res?.pollAfterMs ?? DEFAULT_REMOTE_POLL_MS);
        return { sequence: r.nextSequence, at: now, type: "state", text: res?.progressSummary || "已向远端智能体发送补充要求。" };
      }, ctx);
      return remoteRunToExternalRun(run ?? record);
    }
    return remoteRunToExternalRun(record);
  }

  async #cancelRun(runId: string, ctx: Context): Promise<P.ExternalAgentRun> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, ctx);
    const record = doc?.runs?.[runId];
    if (!record) {
      return {
        id: runId, taskId: "", runEpoch: 0, kind: "a2a", state: "cancelled",
        text: "", events: [], permissions: [], nextSequence: 1, quiescent: true,
      };
    }
    const driver = this.#drivers.get(record.kind);
    if (driver?.cancel && record.externalTaskId && record.state !== "completed" && record.state !== "cancelled") {
      await driver.cancel({
        runId: record.runId,
        taskId: record.taskId,
        runEpoch: record.runEpoch,
        externalTaskId: record.externalTaskId,
        sessionId: record.sessionId,
        metadata: record.metadata,
        binding: record.binding,
        secrets: this.#o.secrets,
        baseFetch: this.#o.baseFetch,
        allowPrivateNetwork: this.#o.allowPrivateNetwork,
        now: this.#o.now,
      }).catch(() => undefined);
    }
    const { run } = await this.#appendRunUpdate(runId, (r, now) => {
      if (r.state !== "completed") r.state = "cancelled";
      r.quiescent = true;
      return { sequence: r.nextSequence, at: now, type: "state", text: "任务已取消。" };
    }, ctx);
    return remoteRunToExternalRun(run ?? record);
  }

  async #closeRun(runId: string, ctx: Context): Promise<P.ExternalAgentRun> {
    const doc = await this.#o.harness.snapshot(RemoteAgentRunsDoc, ctx);
    const record = doc?.runs?.[runId];
    if (!record) {
      return {
        id: runId, taskId: "", runEpoch: 0, kind: "a2a", state: "cancelled",
        text: "", events: [], permissions: [], nextSequence: 1, quiescent: true,
      };
    }
    const { run } = await this.#appendRunUpdate(runId, (r) => {
      r.quiescent = true;
      return undefined;
    }, ctx);
    return remoteRunToExternalRun(run ?? { ...record, quiescent: true });
  }
}
