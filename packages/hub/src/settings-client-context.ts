import { BACKGROUND_CONTEXT, withCancel, type Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry, ToolResultEntry, UserEntry,
  type Conversation, type ConversationId, type ConversationView, type ConversationWindow,
  type EntryRecord, type Harness, type JsonObject, type Observation, type ToolRegistration, type defineExtension,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { ChatMessageSource } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import type { LocalModelRegisterRequest, LocalModelRegisterResult } from "./model-configuration.js";
import { SETTINGS_TITLE_INSTRUCTIONS } from "./prompts.js";
import { clonePlain as cp } from "./provider-connections.js";
import {
  SettingsAssistantDoc, type SettingsAssistantState, type SettingsTitleJob,
  type StoredSettingsAction, type StoredSettingsConversation, type WorkspaceOperation,
} from "./settings-doc.js";
import type { KuloDurableSettings } from "./settings.js";
import { isLegacyInternalUserEntry, type TopicTitleJob } from "./state.js";
import type { DeviceJoinStaging, HubDeviceController } from "./tools-devices.js";
import { completedTopicTitle, createTopicTitleJob, parseTopicTitle, retryFailedTopicTitle, titleGenerationFailure } from "./topic-titles.js";
import { KuloUserEntry } from "./ui-cards.js";

type Ext = ReturnType<typeof defineExtension>;
type ExtList = Ext[];
export interface SettingsAssistantHost {
  harness: Harness; extension: Ext; globalExtension?: Ext; settingsTierExtension?: Ext; cwd?: string;
  agent: () => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  tools?: (context?: P.SettingsAssistantContext, extensions?: readonly Ext[]) => readonly ToolRegistration[] | null;
  preloadedToolNames?: (context?: P.SettingsAssistantContext) => readonly string[];
  settings: () => P.KuloSettingsView; providers: () => Promise<P.ProviderCatalogItem[]>; envs: () => P.EnvNodeDescriptor[];
  display: (view: ConversationView, conversationId?: number) => Pick<P.SettingsAssistantSnapshot, "messages" | "live">;
  hydrateConversation?: (conversationId: number) => Promise<void>;
  applied: (settings: KuloDurableSettings) => Promise<void>; removeProviderAuth: (providerId: string) => Promise<void>;
  emit: (snapshot: P.SettingsAssistantSnapshot) => void;
  orchestratorExtensions?: ExtList; capabilityExtensions?: ExtList; memoryExtensions?: ExtList;
  appearanceExtensions?: ExtList; modelExtensions?: ExtList; agentConfigurationExtensions?: ExtList;
  deviceExtensions?: ExtList; securityExtensions?: ExtList; customizationExtensions?: ExtList;
  processText?: (content: string, requestId?: string) => Promise<{ text: string }>;
  prepareInput: (content: string, attachments: P.ChatAttachment[], principalId: string) => { content: UserMessage["content"]; attachments: P.ChatAttachment[] };
  bindAttachments: (attachments: P.ChatAttachment[], conversationId: number, principalId: string) => void;
  connections?: KuloConnections; workspaceRead?: (clientId: string) => Promise<unknown>;
  extensionsRead?: (clientId?: string) => Promise<unknown>; scheduledTasks?: () => Promise<P.TicketCardView[]>;
  applyWorkspaceOperation?: (operation: WorkspaceOperation) => Promise<unknown>;
  deviceController?: () => HubDeviceController | undefined; joinStaging?: DeviceJoinStaging;
  hasRunningLocalTasks?: () => Promise<boolean>;
  resolveModelMetadata?: (req: P.ResolveModelMetadataRequest) => Promise<P.ResolveModelMetadataResponse>;
  refreshModelMetadata?: (force?: boolean) => Promise<{ updated: boolean; fromCache: boolean; source: string; fetchedAt?: number; error?: string }>;
  isOfficialNativeSearchAllowed?: (providerId: string) => boolean;
  registerLocalModel?: (input: LocalModelRegisterRequest, signal?: AbortSignal) => Promise<LocalModelRegisterResult>;
}

const MODULES = new Set(["appearance", "models", "workers", "identity", "machines", "capabilities", "connections", "permissions", "schedules", "archives"]);
const TARGET_KINDS = new Set(["capability", "skill", "connection", "extension", "external-agent"]);
const HISTORIC_KINDS = new Set(["settings", "appearance", "appearance-customization", "navigate"]);
const HISTORIC_STATUSES = new Set(["pending", "submitted", "applied", "rejected", "undone", "failed"]);

export interface SettingsConversationObservation { readonly view: ConversationView; activate(): void; detach(): void; }

export async function attachSettingsConversationObservation(
  harness: Harness, conversationId: ConversationId, window: ConversationWindow,
  onChange: (view: ConversationView, obs: SettingsConversationObservation) => void,
): Promise<SettingsConversationObservation> {
  let active = false; let detached = false;
  let cur: ConversationView | null = null;
  let attached: Observation<ConversationView> | null = null;
  const handle: SettingsConversationObservation = {
    get view() { return cur ?? attached!.value; },
    activate() { if (!detached) active = true; },
    detach() { if (!detached) { detached = true; active = false; attached?.detach(); } },
  };
  attached = await harness.observeConversation(conversationId, {
    advance(call) {
      if (call.kind !== "value" || detached) return;
      cur = call.value;
      if (active) { const next = call.value; queueMicrotask(() => { if (active && !detached) onChange(next, handle); }); }
    },
    end() {},
  }, BACKGROUND_CONTEXT, window);
  if (detached) attached.detach();
  return handle;
}

export function validateSettingsContextInput(raw: P.SettingsAssistantContext): P.SettingsAssistantContext {
  if (!raw || !MODULES.has(raw.module) || typeof raw.hasUnsavedChanges !== "boolean"
    || !["system", "light", "dark"].includes(raw.appearance) || typeof raw.clientId !== "string"
    || !raw.clientId.trim() || raw.clientId.length > 120) throw new Error("无效的设置助手页面上下文。");
  if ((raw.active !== undefined && typeof raw.active !== "boolean")
    || (raw.pageGeneration !== undefined && (!Number.isSafeInteger(raw.pageGeneration) || raw.pageGeneration < 1))) {
    throw new Error("无效的设置页面状态。");
  }
  if (raw.target && (!TARGET_KINDS.has(raw.target.kind) || typeof raw.target.id !== "string" || !raw.target.id.trim() || raw.target.id.length > 200)) {
    throw new Error("无效的配置目标。");
  }
  return compact({
    module: raw.module, hasUnsavedChanges: raw.hasUnsavedChanges, appearance: raw.appearance, clientId: raw.clientId,
    active: raw.active, pageGeneration: raw.pageGeneration, target: raw.target ? { ...raw.target } : undefined,
    appearanceCustomization: raw.appearanceCustomization !== undefined
      ? (raw.appearanceCustomization === null ? null : P.validateAppearanceCustomization(raw.appearanceCustomization)) : undefined,
  });
}

export function resolveSettingsDeviceContext(input: { principalId?: string; deviceView?: P.DeviceInterconnectionView; envs: readonly P.EnvNodeDescriptor[] }) {
  const { principalId, deviceView, envs } = input;
  const localEnv = envs.find((e) => e.kind === "local");
  const hubId = deviceView?.primaryNodeId ?? localEnv?.id ?? "local";
  const hubName = deviceView?.hubName ?? localEnv?.name ?? "主脑";
  const hubHost = { id: hubId, name: hubName };
  const resolvedId = principalId?.trim() || deviceView?.currentDeviceId;
  if (!resolvedId) return { hubHost };
  const isHubClient = deviceView
    ? deviceView.role === "hub" && (resolvedId === "local" || resolvedId === deviceView.currentDeviceId || resolvedId === hubId)
    : resolvedId === "local" || resolvedId === hubId;
  const dev = deviceView?.devices.find((d) => d.id === resolvedId);
  const env = envs.find((e) => e.id === resolvedId) ?? (isHubClient ? localEnv : undefined);
  const kind: P.DeviceClientKind = env?.executionKind === "native-device" ? P.resolveMobileDeviceKind(env.platform) : (dev?.deviceKind ?? "computer");
  return {
    sourceDevice: { deviceId: isHubClient ? hubId : resolvedId, name: dev?.name ?? env?.name ?? (isHubClient ? hubName : resolvedId), kind } as ChatMessageSource,
    hubHost, isHubClient,
  };
}

export const buildSettingsUserEntry = (input: {
  text: string; attachments: readonly P.ChatAttachment[]; source?: ChatMessageSource; requestId?: string; createdAt?: number;
}) => ({
  kind: KuloUserEntry.kind,
  data: compact({
    kuloContentVersion: 1, text: input.text, attachments: cp(input.attachments) as P.ChatAttachment[],
    source: input.source, requestId: input.requestId, createdAt: input.createdAt ?? Date.now(),
  }) as unknown as JsonObject,
});

export function formatSettingsPromptContext(input: {
  context: P.SettingsAssistantContext; appearance: P.SettingsAssistantContext["appearance"];
  deviceView?: P.DeviceInterconnectionView; envs: readonly P.EnvNodeDescriptor[];
}): string {
  const { sourceDevice, hubHost, isHubClient } = resolveSettingsDeviceContext(input);
  const clientDevice = sourceDevice ? { id: sourceDevice.deviceId, name: sourceDevice.name, kind: sourceDevice.kind, isHub: isHubClient } : undefined;
  return JSON.stringify(compact({ module: input.context.module, target: input.context.target, appearance: input.appearance, clientDevice, hubHost }));
}

export const readNestedField = (obj: unknown, key: string): unknown =>
  key.split(".").reduce<unknown>((cur, part) => (isRecord(cur) ? cur[part] : undefined), obj);

export function assignNestedField(obj: Record<string, unknown>, key: string, value: unknown) {
  const parts = key.split(".");
  let target = obj;
  for (const part of parts.slice(0, -1)) {
    const next = asRecord(target[part]);
    if (!next) throw new Error("设置字段不存在。");
    target = next;
  }
  if (value === undefined) delete target[parts.at(-1)!];
  else target[parts.at(-1)!] = cp(value);
}

export const saveSettingsConversation = (s: SettingsAssistantState, view: P.SettingsAssistantConversation): StoredSettingsConversation => compact({
  view: cp(view), actions: cp(s.actions), turnContext: cp(s.turnContext),
  observedRevisions: cp(s.observedRevisions), observedWorkspace: s.observedWorkspace ? cp(s.observedWorkspace) : undefined,
});

const cleanTitle = (text: string, limit: number, redact: (t: string) => string) => {
  const safe = redact(text)
    .replace(/\n\[(?:连接|信息)已安全保存：[^\r\n]*\]$/u, "")
    .replace(/\n\[(?:设备接入配对已安全暂存：|Device join staged:)[^\r\n]*\]$/u, "");
  return redact(Array.from(safe).slice(0, limit).join(""));
};

export const settingsTitleFallback = (text: string, redact: (t: string) => string) =>
  redact(Array.from(redact((redact(text).trim().split(/\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").slice(0, 80))).slice(0, 24).join(""));

export function createSettingsTitleJob(text: string, attachmentNames: string[], fallbackTitle: string, redact: (t: string) => string): SettingsTitleJob {
  const userText = cleanTitle(text, 4000, redact);
  const names = attachmentNames.slice(0, 20).map((n) => cleanTitle(n, 240, redact));
  const job = createTopicTitleJob(userText, names, fallbackTitle);
  return job
    ? { ...job, userText: cleanTitle(job.userText, 4000, redact), attachmentNames: job.attachmentNames.map((n) => cleanTitle(n, 240, redact)) }
    : { status: "skipped", fallbackTitle, userText, attachmentNames: names };
}

async function readAllEntries(conv: Conversation, context: Context): Promise<EntryRecord[]> {
  const items: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conv.entries({ order: "ascending" }, 200, cursor, context);
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return items;
}

const isRealUser = (e: EntryRecord) => (UserEntry.is(e) && !isLegacyInternalUserEntry(e)) || KuloUserEntry.is(e);
const msgText = (content: string | readonly { type: string; text?: string }[], sep: string) =>
  typeof content === "string" ? content : content.flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).join(sep);

export async function restoreSettingsHistory(harness: Harness, redact: (t: string) => string) {
  const state = await harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT);
  const ids = [...new Set([...(state?.archivedConversationIds ?? []), ...(state?.conversationId == null ? [] : [state.conversationId])])]
    .filter((id) => !state?.conversations?.[String(id)] && !state?.deletedConversationIds?.includes(id));
  if (!ids.length) return;
  const restored = new Map<number, StoredSettingsConversation>();
  for (const id of ids) {
    const conv = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) throw new Error("历史设置对话不存在。");
    const entries = await readAllEntries(conv, BACKGROUND_CONTEXT);
    const user = entries.find(isRealUser)?.model?.find((m) => m.role === "user");
    const times = entries.flatMap((e) => e.model?.map((m) => m.timestamp).filter((t) => Number.isFinite(t) && t > 0) ?? []);
    const view: P.SettingsAssistantConversation = compact({
      topicId: `settings-${id}`, title: settingsTitleFallback(user?.role === "user" ? msgText(user.content, " ") : "", redact),
      createdAt: times.length ? Math.min(...times) : 0, updatedAt: times.length ? Math.max(...times) : 0,
      module: state?.conversationId === id && state.turnContext ? state.turnContext.module : undefined,
    });
    if (state?.conversationId === id) { restored.set(id, saveSettingsConversation(state as SettingsAssistantState, view)); continue; }
    const actions = new Map<string, StoredSettingsAction>();
    for (const entry of entries.filter(ToolResultEntry.is)) {
      const msg = entry.model?.[0];
      if (msg?.role !== "toolResult" || msg.isError) continue;
      for (const part of msg.content) {
        if (part.type !== "text") continue;
        let value: unknown;
        try { value = JSON.parse(part.text); } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
        const rec = asRecord(isRecord(value) && "action" in value ? value.action : value);
        if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string" || !HISTORIC_KINDS.has(String(rec.kind))
          || !HISTORIC_STATUSES.has(String(rec.status)) || !Array.isArray(rec.changes) || rec.changes.some((c) => typeof c !== "string")) continue;
        actions.set(rec.id, {
          view: compact({
            id: rec.id, title: redact(rec.title), kind: rec.kind as P.SettingsAssistantAction["kind"],
            status: rec.status as P.SettingsAssistantAction["status"], changes: (rec.changes as string[]).map(redact),
            canUndo: false, requiresConfirmation: false, historical: true,
            description: typeof rec.description === "string" ? redact(rec.description) : undefined,
            customization: rec.kind === "appearance-customization" && rec.customization ? P.validateAppearanceCustomization(rec.customization) : undefined,
          }),
        });
      }
    }
    restored.set(id, { view, actions: [...actions.values()], turnContext: null, observedRevisions: {} });
  }
  await harness.commit(async (tx) => {
    const cur = await tx.doc(SettingsAssistantDoc);
    cur.conversations ??= {};
    for (const [id, stored] of restored) if (!cur.deletedConversationIds?.includes(id)) cur.conversations[String(id)] ??= stored;
  }, BACKGROUND_CONTEXT);
}

export class SettingsTitleRunner {
  readonly #h: SettingsAssistantHost;
  readonly #redact: (t: string) => string;
  readonly #emit: () => Promise<void>;
  readonly #tasks = new Map<number, { cancel: () => void; done: Promise<void> }>();
  readonly #stops = new Map<number, Promise<void>>();
  readonly #finished = new Set<number>();
  readonly #life = withCancel(BACKGROUND_CONTEXT);
  #started = false;
  #closed = false;

  constructor(host: SettingsAssistantHost, redact: (t: string) => string, emit: () => Promise<void>) {
    this.#h = host; this.#redact = redact; this.#emit = emit;
  }
  #snap(ctx: Context = BACKGROUND_CONTEXT) { return this.#h.harness.snapshot(SettingsAssistantDoc, ctx); }
  #commit<T>(ctx: Context, fn: (s: SettingsAssistantState) => T | Promise<T>) {
    return this.#h.harness.commit(async (tx) => fn(await tx.doc(SettingsAssistantDoc)), ctx);
  }
  #eligible(s: Readonly<SettingsAssistantState> | undefined, id: number) {
    const conv = s?.conversations?.[String(id)];
    const job = s?.titleJobs?.[String(id)];
    return Boolean(conv && !s?.deletedConversationIds?.includes(id) && job?.status === "pending" && conv.view.title === job.fallbackTitle);
  }

  async start(): Promise<boolean> {
    this.#started = true;
    await this.#commit(BACKGROUND_CONTEXT, (state) => {
      for (const [id, job] of Object.entries(state.titleJobs ?? {})) {
        const s = state.conversations?.[id];
        if (s && !state.deletedConversationIds?.includes(Number(id)) && s.view.title === job.fallbackTitle) retryFailedTopicTitle(job);
      }
    });
    const state = await this.#snap();
    for (const [id, job] of Object.entries(state?.titleJobs ?? {})) {
      if (job.status !== "pending") this.#finished.add(Number(id));
      else this.queue(Number(id));
    }
    return Boolean(state?.conversationId != null && state.titleJobs?.[String(state.conversationId)]?.status === "pending");
  }

  observe(snap: P.SettingsAssistantSnapshot) {
    if (!this.#started || this.#closed || snap.topicId === null || snap.live.busy || snap.live.runFailure) return;
    if (snap.messages.some((m) => m.role === "assistant" && m.text.trim())) this.queue(Number(snap.topicId.slice(9)));
  }

  cancel(id: number, titleConvId?: number) {
    this.#finished.add(id);
    this.#tasks.get(id)?.cancel();
    if (titleConvId === undefined || this.#stops.has(titleConvId) || this.#closed) return;
    const ctx = this.#life.context;
    const stop = this.#h.harness.conversation(titleConvId as ConversationId, ctx)
      .then((c) => c?.abort(ctx, { background: true }))
      .catch((e: unknown) => {
        if (!this.#closed && !ctx.abortSignal?.aborted) {
          console.error("[KuloSettingsTitle] Could not stop deleted title", titleConvId, e instanceof Error ? e.name : "error");
        }
      })
      .finally(() => this.#stops.delete(titleConvId));
    this.#stops.set(titleConvId, stop);
  }

  queue(id: number) {
    if (!this.#started || this.#closed || this.#finished.has(id) || this.#tasks.has(id)) return;
    const life = withCancel(this.#life.context);
    const done = this.#generate(id, life.context).catch(async (err: unknown) => {
      if (this.#closed || life.context.abortSignal?.aborted) return;
      const failure = titleGenerationFailure(err);
      await this.#finish(id, "failed", undefined, failure);
      console.warn("[KuloSettingsTitle]", id, failure.code, failure.message);
    }).catch((err: unknown) => {
      if (!this.#closed) console.error("[KuloSettingsTitle] Could not persist generation outcome", id, err instanceof Error ? err.name : "error");
    }).finally(() => this.#tasks.delete(id));
    this.#tasks.set(id, { cancel: () => life.cancel(), done });
  }

  async close() {
    this.#closed = true;
    this.#life.cancel();
    await Promise.allSettled([...[...this.#tasks.values()].map((t) => t.done), ...this.#stops.values()]);
  }

  async #firstExchange(id: number, ctx: Context) {
    const conv = await this.#h.harness.conversation(id as ConversationId, ctx);
    if (!conv) throw new Error("设置历史对话不存在。");
    let userText = ""; let attachmentNames: string[] = []; let foundUser = false;
    const replies: string[] = [];
    for (const e of await readAllEntries(conv, ctx)) {
      if (!foundUser && e.kind === "kulo.user" && isRecord(e.data) && Array.isArray(e.data.attachments)) {
        attachmentNames = e.data.attachments.flatMap((i) => (isRecord(i) && typeof i.name === "string" ? [i.name] : []));
      }
      if (isRealUser(e)) {
        if (foundUser) return { userText, attachmentNames, complete: true };
        const m = e.model?.[0];
        if (m?.role === "user") { foundUser = true; userText = msgText(m.content, "\n"); }
      } else if (foundUser && AssistantEntry.is(e)) {
        const m = e.model?.[0];
        if (m?.role !== "assistant") continue;
        if (m.stopReason === "error" || m.stopReason === "aborted") return { userText, attachmentNames, complete: true };
        const t = msgText(m.content, "");
        if (t.trim()) replies.push(t);
        if (m.stopReason === "stop") return { userText, attachmentNames, assistantText: replies.join("\n"), complete: true };
      }
    }
    return { userText, attachmentNames, complete: false };
  }

  async #generate(id: number, ctx: Context) {
    const state = await this.#snap(ctx);
    if (!state?.conversations?.[String(id)] || state.deletedConversationIds?.includes(id)) { this.#finished.add(id); return; }
    let job = state.titleJobs?.[String(id)] ? cp(state.titleJobs[String(id)]!) : undefined;
    if (job && job.status !== "pending") { this.#finished.add(id); return; }
    const r = this.#redact;
    if (!job || job.assistantText === undefined) {
      const ex = await this.#firstExchange(id, ctx);
      if (!ex.complete) return;
      let fbChanged = false;
      job = await this.#commit(ctx, (cur) => {
        const sess = cur.conversations?.[String(id)];
        if (!sess || cur.deletedConversationIds?.includes(id)) return undefined;
        cur.titleJobs ??= {};
        if (!cur.titleJobs[String(id)]) {
          const fb = settingsTitleFallback(ex.userText || ex.attachmentNames.join("、"), r);
          cur.titleJobs[String(id)] = createSettingsTitleJob(ex.userText, ex.attachmentNames, fb, r);
          fbChanged = sess.view.title !== fb;
          sess.view.title = fb;
        }
        const pending = cur.titleJobs[String(id)]!;
        if (pending.status === "pending" && pending.assistantText === undefined) {
          if (!ex.assistantText?.trim()) pending.status = "skipped";
          else pending.assistantText = cleanTitle(ex.assistantText, 4000, r);
        }
        return cp(pending);
      });
      if (fbChanged) await this.#emit();
    }
    if (!job || job.status !== "pending") { this.#finished.add(id); return; }
    if (!this.#eligible(await this.#snap(ctx), id)) { await this.#finish(id, "cancelled"); return; }
    let conv = job.conversationId === undefined ? undefined : await this.#h.harness.conversation(job.conversationId as ConversationId, ctx);
    if (!conv) {
      const sel = this.#h.agent();
      if (!sel.model.modelId.trim()) { await this.#finish(id, "failed"); return; }
      conv = await this.#h.harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model: sel.model, thinkingLevel: sel.thinkingLevel, extensions: [...(this.#h.securityExtensions ?? [])],
          tools: [], modelTools: [], maxTurns: 1, instructions: SETTINGS_TITLE_INSTRUCTIONS,
        },
      }, ctx);
      const tConvId = Number(conv.id);
      const claimed = await this.#commit(ctx, (cur) => {
        const p = cur.titleJobs?.[String(id)];
        if (p && p.conversationId === undefined) p.conversationId = tConvId;
        return this.#eligible(cur, id);
      });
      if (!claimed) return;
    }
    const sub = await conv.submit({
      type: "input", whenBusy: "reject", requestId: `kulo:settings-title:${id}`,
      content: JSON.stringify({
        user: cleanTitle(job.userText, 4000, r),
        attachments: job.attachmentNames.map((n) => cleanTitle(n, 240, r)),
        assistant: cleanTitle(job.assistantText ?? "", 4000, r),
      }),
    }, ctx);
    const settled = await sub.wait(ctx);
    const msg = (await conv.entries({}, 8, undefined, ctx)).items.find(AssistantEntry.is)?.model?.[0];
    const parsed = completedTopicTitle(settled.status, msg?.role === "assistant" ? msg : undefined);
    await this.#finish(id, "done", parsed === null ? null : parseTopicTitle(JSON.stringify({ title: r(parsed) })));
  }

  async #finish(id: number, status: SettingsTitleJob["status"], title?: string | null, failure?: TopicTitleJob["failure"]) {
    const changed = await this.#commit(this.#life.context, (state) => {
      const job = state.titleJobs?.[String(id)];
      if (!job || job.status !== "pending") return false;
      if (!this.#eligible(state, id)) { job.status = "cancelled"; return false; }
      job.status = status;
      if (failure) job.failure = failure;
      if (!title) return false;
      state.conversations![String(id)]!.view.title = title;
      return true;
    });
    this.#finished.add(id);
    if (changed) await this.#emit();
  }
}
