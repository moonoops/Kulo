import { BACKGROUND_CONTEXT as BG, withCancel, type Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry, ToolResultEntry, UserEntry, type Conversation, type ConversationId, type ConversationView,
  type ConversationWindow, type EntryRecord, type Harness, type JsonObject, type ModelRef, type Observation, type ToolRegistration, type defineExtension,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { ChatMessageSource } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import type { LocalModelRegisterRequest, LocalModelRegisterResult } from "./model-configuration.js";
import { SETTINGS_TITLE_INSTRUCTIONS } from "./prompts/events-and-jobs.js";
import { clonePlain as cp } from "./provider-connections.js";
import {
  SettingsAssistantDoc, type SettingsAssistantState, type SettingsTitleJob, type StoredSettingsAction,
  type StoredSettingsConversation, type WorkspaceOperation,
} from "./settings-doc.js";
import type { KuloDurableSettings } from "./settings.js";
import { isLegacyInternalUserEntry, type TopicTitleJob } from "./state.js";
import type { DeviceJoinStaging, HubDeviceController } from "./tools-devices.js";
import { completedTopicTitle, createTopicTitleJob, parseTopicTitle, retryFailedTopicTitle, titleGenerationFailure } from "./hub-topic-manager.js";
import { KuloUserEntry } from "./ui-cards.js";

type Ext = ReturnType<typeof defineExtension>;
export type SettingsTx = Parameters<Parameters<Harness["commit"]>[0]>[0];
export interface SettingsAssistantHost {
  harness: Harness; extension: Ext; globalExtension?: Ext; settingsTierExtension?: Ext; cwd?: string;
  agent: () => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  isOnDeviceModel(model: ModelRef): boolean;
  tools?: (context?: P.SettingsAssistantContext, extensions?: readonly Ext[]) => readonly ToolRegistration[] | null;
  preloadedToolNames?: (context?: P.SettingsAssistantContext) => readonly string[];
  settings: () => P.KuloSettingsView; providers: () => Promise<P.ProviderCatalogItem[]>; envs: () => P.EnvNodeDescriptor[];
  display: (view: ConversationView, conversationId?: number) => Pick<P.SettingsAssistantSnapshot, "messages" | "live">;
  hydrateConversation?: (conversationId: number) => Promise<void>;
  applied: (settings: KuloDurableSettings) => Promise<void>; removeProviderAuth: (providerId: string) => Promise<void>;
  emit: (snapshot: P.SettingsAssistantSnapshot) => void;
  orchestratorExtensions?: Ext[]; capabilityExtensions?: Ext[]; memoryExtensions?: Ext[];
  appearanceExtensions?: Ext[]; modelExtensions?: Ext[]; agentConfigurationExtensions?: Ext[];
  deviceExtensions?: Ext[]; securityExtensions?: Ext[]; customizationExtensions?: Ext[];
  processText?: (content: string, requestId?: string) => Promise<{ text: string }>;
  prepareInput: (content: string, attachments: P.ChatAttachment[], principalId: string, tx: SettingsTx) =>
    Promise<{ content: UserMessage["content"]; attachments: P.ChatAttachment[] }>;
  bindAttachments: (attachments: P.ChatAttachment[], conversationId: number, principalId: string) => void;
  connections?: KuloConnections; workspaceRead?: (clientId: string) => Promise<unknown>;
  scheduledTasks?: () => Promise<P.TicketCardView[]>;
  applyWorkspaceOperation?: (operation: WorkspaceOperation) => Promise<unknown>;
  deviceController?: () => HubDeviceController | undefined; joinStaging?: DeviceJoinStaging;
  hasRunningLocalTasks?: () => Promise<boolean>;
  resolveModelMetadata?: (req: P.ResolveModelMetadataRequest) => Promise<P.ResolveModelMetadataResponse>;
  refreshModelMetadata?: (force?: boolean) => Promise<{ updated: boolean; fromCache: boolean; source: string; fetchedAt?: number; error?: string }>;
  isOfficialNativeSearchAllowed?: (providerId: string) => boolean;
  registerLocalModel?: (input: LocalModelRegisterRequest, signal?: AbortSignal) => Promise<LocalModelRegisterResult>;
}

const MODULES = new Set<string>(P.SETTINGS_ASSISTANT_MODULES);
const TARGET_KINDS = new Set(["capability", "skill", "connection", "external-agent"]);
const HISTORIC_KINDS = new Set(["settings", "appearance", "appearance-customization", "navigate"]);
const HISTORIC_STATUSES = new Set(["pending", "submitted", "applied", "rejected", "undone", "failed"]);
export interface SettingsConversationObservation { readonly view: ConversationView; activate(): void; detach(): void }

export const snapSettingsDoc = (h: Harness, ctx: Context = BG) => h.snapshot(SettingsAssistantDoc, ctx);
export const commitSettingsDoc = <T>(h: Harness, fn: (s: SettingsAssistantState, tx: SettingsTx) => T | Promise<T>, ctx: Context = BG) =>
  h.commit(async (tx) => fn(await tx.doc(SettingsAssistantDoc), tx), ctx);
export async function mutateSettingsAction(h: Harness, emit: () => Promise<void>, id: string, fn: (item: StoredSettingsAction) => void) {
  await commitSettingsDoc(h, (s) => {
    const item = s.actions.find((e) => e.view.id === id);
    if (item) fn(item);
  });
  await emit();
}

export async function attachSettingsConversationObservation(
  harness: Harness, conversationId: ConversationId, window: ConversationWindow,
  onChange: (view: ConversationView, obs: SettingsConversationObservation) => void,
): Promise<SettingsConversationObservation> {
  let active = false, detached = false, cur: ConversationView | null = null, attached: Observation<ConversationView> | null = null;
  const handle: SettingsConversationObservation = {
    get view() {
      return cur ?? attached!.value;
    },
    activate: () => void (!detached && (active = true)),
    detach: () => {
      if (detached) return;
      detached = true;
      active = false;
      attached?.detach();
    },
  };
  attached = await harness.observeConversation(conversationId, {
    advance(call) {
      if (call.kind !== "value" || detached) return;
      cur = call.value;
      if (active) queueMicrotask(() => (active && !detached ? onChange(call.value, handle) : undefined));
    },
    end() {},
  }, BG, window);
  if (detached) attached.detach();
  return handle;
}

export function validateSettingsContextInput(raw: P.SettingsAssistantContext): P.SettingsAssistantContext {
  if (!raw || !MODULES.has(raw.module) || typeof raw.hasUnsavedChanges !== "boolean"
    || !["system", "light", "dark"].includes(raw.appearance) || !readNonEmptyString(raw.clientId, 120))
    throw new Error("无效的设置助手页面上下文。");
  if ((raw.active !== undefined && typeof raw.active !== "boolean")
    || (raw.pageGeneration !== undefined && (!Number.isSafeInteger(raw.pageGeneration) || raw.pageGeneration < 1)))
    throw new Error("无效的设置页面状态。");
  if (raw.target && (!TARGET_KINDS.has(raw.target.kind) || !readNonEmptyString(raw.target.id, 200))) throw new Error("无效的配置目标。");
  const cust = raw.appearanceCustomization;
  return compact({
    module: raw.module, hasUnsavedChanges: raw.hasUnsavedChanges, appearance: raw.appearance, clientId: raw.clientId,
    active: raw.active, pageGeneration: raw.pageGeneration, target: raw.target ? { ...raw.target } : undefined,
    appearanceCustomization: cust === undefined ? undefined : cust === null ? null : P.validateAppearanceCustomization(cust),
  });
}

export function resolveSettingsDeviceContext(input: { principalId?: string; deviceView?: P.DeviceInterconnectionView; envs: readonly P.EnvNodeDescriptor[] }) {
  const { principalId, deviceView: dv, envs } = input;
  const localEnv = envs.find((e) => e.kind === "local");
  const hubId = dv?.primaryNodeId ?? localEnv?.id ?? "local", hubName = dv?.hubName ?? localEnv?.name ?? "主脑", hubHost = { id: hubId, name: hubName };
  const rid = principalId?.trim() || dv?.currentDeviceId;
  if (!rid) return { hubHost };
  const isHubClient = dv ? dv.role === "hub" && (rid === "local" || rid === dv.currentDeviceId || rid === hubId) : rid === "local" || rid === hubId;
  const dev = dv?.devices.find((d) => d.id === rid), env = envs.find((e) => e.id === rid) ?? (isHubClient ? localEnv : undefined);
  const kind: P.DeviceClientKind = env?.executionKind === "native-device" ? P.resolveMobileDeviceKind(env.platform) : (dev?.deviceKind ?? "computer");
  return { sourceDevice: { deviceId: isHubClient ? hubId : rid, name: dev?.name ?? env?.name ?? (isHubClient ? hubName : rid), kind } as ChatMessageSource, hubHost, isHubClient };
}

export const buildSettingsUserEntry = (i: {
  text: string; attachments: readonly P.ChatAttachment[]; source?: ChatMessageSource; requestId?: string; createdAt?: number;
}) => ({
  kind: KuloUserEntry.kind,
  data: compact({
    kuloContentVersion: 1, text: i.text, attachments: cp(i.attachments) as P.ChatAttachment[],
    source: i.source, requestId: i.requestId, createdAt: i.createdAt ?? Date.now(),
  }) as unknown as JsonObject,
});

export function formatSettingsPromptContext(input: {
  context: P.SettingsAssistantContext; appearance: P.SettingsAssistantContext["appearance"];
  deviceView?: P.DeviceInterconnectionView; envs: readonly P.EnvNodeDescriptor[];
}): string {
  const { sourceDevice: sd, hubHost, isHubClient } = resolveSettingsDeviceContext(input);
  return JSON.stringify(compact({
    module: input.context.module, target: input.context.target, appearance: input.appearance,
    clientDevice: sd ? { id: sd.deviceId, name: sd.name, kind: sd.kind, isHub: isHubClient } : undefined, hubHost,
  }));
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
  const leaf = parts.at(-1)!;
  if (value === undefined) delete target[leaf];
  else target[leaf] = cp(value);
}

export const saveSettingsConversation = (s: SettingsAssistantState, view: P.SettingsAssistantConversation): StoredSettingsConversation => compact({
  view: cp(view), actions: cp(s.actions), turnContext: cp(s.turnContext),
  observedRevisions: cp(s.observedRevisions), observedWorkspace: s.observedWorkspace ? cp(s.observedWorkspace) : undefined,
});

export const makeSettingsActionView = (
  id: string, title: string, changes: readonly string[], extra: Partial<Omit<P.SettingsAssistantAction, "id" | "title" | "changes">> = {},
): P.SettingsAssistantAction => compact({
  id, kind: "settings" as const, title: title.slice(0, 100), changes: changes.map((c) => c.slice(0, 300)),
  status: "pending" as const, requiresConfirmation: false, canUndo: false, ...extra, description: extra.description?.slice(0, 300),
});

const cleanTitle = (text: string, limit: number, redact: (t: string) => string) =>
  redact(Array.from(redact(text)
    .replace(/\n\[(?:连接|信息)已安全保存：[^\r\n]*\]$/u, "")
    .replace(/\n\[(?:设备接入配对已安全暂存：|Device join staged:)[^\r\n]*\]$/u, "")).slice(0, limit).join(""));

export const settingsTitleFallback = (text: string, redact: (t: string) => string) =>
  redact(Array.from(redact((redact(text).trim().split(/\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").slice(0, 80))).slice(0, 24).join(""));

export function createSettingsTitleJob(text: string, atts: string[], fallbackTitle: string, redact: (t: string) => string): SettingsTitleJob {
  const ct = (s: string, n = 4000) => cleanTitle(s, n, redact), [userText, names] = [ct(text), atts.slice(0, 20).map((n) => ct(n, 240))];
  const job = createTopicTitleJob(userText, names, fallbackTitle);
  return job ? { ...job, userText: ct(job.userText), attachmentNames: job.attachmentNames.map((n) => ct(n, 240)) }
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

function parseHistoricAction(raw: string, redact: (t: string) => string): StoredSettingsAction | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
  const rec = asRecord(isRecord(value) && "action" in value ? value.action : value);
  if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string" || !HISTORIC_KINDS.has(String(rec.kind))
    || !HISTORIC_STATUSES.has(String(rec.status)) || !Array.isArray(rec.changes) || rec.changes.some((c) => typeof c !== "string")) return null;
  return {
    view: compact({
      id: rec.id, title: redact(rec.title), kind: rec.kind as P.SettingsAssistantAction["kind"],
      status: rec.status as P.SettingsAssistantAction["status"], changes: (rec.changes as string[]).map(redact),
      canUndo: false, requiresConfirmation: false, historical: true,
      description: typeof rec.description === "string" ? redact(rec.description) : undefined,
      customization: rec.kind === "appearance-customization" && rec.customization ? P.validateAppearanceCustomization(rec.customization) : undefined,
    }),
  };
}

export async function restoreSettingsHistory(harness: Harness, redact: (t: string) => string) {
  const state = await snapSettingsDoc(harness);
  const ids = [...new Set([...(state?.archivedConversationIds ?? []), ...(state?.conversationId == null ? [] : [state.conversationId])])]
    .filter((id) => !state?.conversations?.[String(id)] && !state?.deletedConversationIds?.includes(id));
  if (!ids.length) return;
  const restored = new Map<number, StoredSettingsConversation>();
  for (const id of ids) {
    const conv = await harness.conversation(id as ConversationId, BG);
    if (!conv) throw new Error("历史设置对话不存在。");
    const entries = await readAllEntries(conv, BG);
    const user = entries.find(isRealUser)?.model?.find((m) => m.role === "user");
    const times = entries.flatMap((e) => e.model?.map((m) => m.timestamp).filter((t) => Number.isFinite(t) && t > 0) ?? []);
    const view: P.SettingsAssistantConversation = compact({
      topicId: `settings-${id}`, title: settingsTitleFallback(user?.role === "user" ? msgText(user.content, " ") : "", redact),
      createdAt: times.length ? Math.min(...times) : 0, updatedAt: times.length ? Math.max(...times) : 0,
      module: state?.conversationId === id && state.turnContext ? state.turnContext.module : undefined,
    });
    if (state?.conversationId === id) {
      restored.set(id, saveSettingsConversation(state as SettingsAssistantState, view));
      continue;
    }
    const actions = new Map<string, StoredSettingsAction>();
    for (const entry of entries.filter(ToolResultEntry.is)) {
      const msg = entry.model?.[0];
      if (msg?.role !== "toolResult" || msg.isError) continue;
      for (const part of msg.content) {
        const parsed = part.type === "text" ? parseHistoricAction(part.text, redact) : null;
        if (parsed) actions.set(parsed.view.id, parsed);
      }
    }
    restored.set(id, { view, actions: [...actions.values()], turnContext: null, observedRevisions: {} });
  }
  await commitSettingsDoc(harness, (cur) => {
    cur.conversations ??= {};
    for (const [id, stored] of restored) if (!cur.deletedConversationIds?.includes(id)) cur.conversations[String(id)] ??= stored;
  });
}

const titleEligible = (s: Readonly<SettingsAssistantState> | undefined, id: number) => {
  const conv = s?.conversations?.[String(id)], job = s?.titleJobs?.[String(id)];
  return Boolean(conv && !s?.deletedConversationIds?.includes(id) && job?.status === "pending" && conv.view.title === job.fallbackTitle);
};

export class SettingsTitleRunner {
  readonly #h: SettingsAssistantHost; readonly #redact: (t: string) => string; readonly #emit: () => Promise<void>;
  readonly #tasks = new Map<number, { cancel: () => void; done: Promise<void> }>();
  readonly #stops = new Map<number, Promise<void>>(); readonly #finished = new Set<number>();
  readonly #life = withCancel(BG); #started = false; #closed = false;
  constructor(host: SettingsAssistantHost, redact: (t: string) => string, emit: () => Promise<void>) {
    this.#h = host;
    this.#redact = redact;
    this.#emit = emit;
  }
  async start(): Promise<boolean> {
    this.#started = true;
    const { pending, done, activePending } = await commitSettingsDoc(this.#h.harness, (s) => {
      const pending: number[] = [], done: number[] = [];
      for (const [id, job] of Object.entries(s.titleJobs ?? {})) {
        const num = Number(id);
        if (s.conversations?.[id]?.view.title === job.fallbackTitle && !s.deletedConversationIds?.includes(num)) retryFailedTopicTitle(job);
        (job.status === "pending" ? pending : done).push(num);
      }
      return { pending, done, activePending: Boolean(s.conversationId != null && s.titleJobs?.[String(s.conversationId)]?.status === "pending") };
    });
    done.forEach((id) => this.#finished.add(id));
    pending.forEach((id) => this.queue(id));
    return activePending;
  }
  observe(snap: P.SettingsAssistantSnapshot) {
    if (this.#started && !this.#closed && snap.topicId !== null && !snap.live.busy && !snap.live.runFailure
      && snap.messages.some((m) => m.role === "assistant" && m.text.trim())) this.queue(Number(snap.topicId.slice(9)));
  }
  cancel(id: number, titleConvId?: number) {
    this.#finished.add(id);
    this.#tasks.get(id)?.cancel();
    if (titleConvId === undefined || this.#stops.has(titleConvId) || this.#closed) return;
    const ctx = this.#life.context;
    const stop = this.#h.harness.conversation(titleConvId as ConversationId, ctx).then((c) => c?.abort(ctx, { background: true }))
      .catch((e: unknown) => void (!this.#closed && !ctx.abortSignal?.aborted && console.error("[KuloSettingsTitle] Could not stop deleted title", titleConvId, e instanceof Error ? e.name : "error")))
      .finally(() => this.#stops.delete(titleConvId));
    this.#stops.set(titleConvId, stop);
  }
  queue(id: number) {
    if (!this.#started || this.#closed || this.#finished.has(id) || this.#tasks.has(id)) return;
    const life = withCancel(this.#life.context);
    const done = this.#generate(id, life.context).catch(async (err: unknown) => {
      if (this.#closed || life.context.abortSignal?.aborted) return;
      const f = titleGenerationFailure(err);
      await this.#finish(id, "failed", undefined, f);
      console.warn("[KuloSettingsTitle]", id, f.code, f.message);
    }).catch((err: unknown) => void (!this.#closed && console.error("[KuloSettingsTitle] Could not persist generation outcome", id, err instanceof Error ? err.name : "error")))
      .finally(() => this.#tasks.delete(id));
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
    let [userText, attachmentNames, found]: [string, string[], boolean] = ["", [], false];
    const replies: string[] = [];
    for (const e of await readAllEntries(conv, ctx)) {
      if (!found && e.kind === "kulo.user" && isRecord(e.data) && Array.isArray(e.data.attachments))
        attachmentNames = e.data.attachments.flatMap((i) => (isRecord(i) && typeof i.name === "string" ? [i.name] : []));
      const m = e.model?.[0];
      if (isRealUser(e)) {
        if (found) return { userText, attachmentNames, complete: true };
        if (m?.role === "user") [found, userText] = [true, msgText(m.content, "\n")];
      } else if (found && AssistantEntry.is(e) && m?.role === "assistant") {
        if (m.stopReason === "error" || m.stopReason === "aborted") return { userText, attachmentNames, complete: true };
        const t = msgText(m.content, "");
        if (t.trim()) replies.push(t);
        if (m.stopReason === "stop") return { userText, attachmentNames, assistantText: replies.join("\n"), complete: true };
      }
    }
    return { userText, attachmentNames, complete: false };
  }
  async #generate(id: number, ctx: Context) {
    const state = await snapSettingsDoc(this.#h.harness, ctx);
    const hasConv = Boolean(state?.conversations?.[String(id)] && !state.deletedConversationIds?.includes(id));
    let job = hasConv ? (state!.titleJobs?.[String(id)] ? cp(state!.titleJobs[String(id)]!) : null) : undefined;
    if (job === undefined || (job && job.status !== "pending")) return void this.#finished.add(id);
    const r = this.#redact, ct = (s: string, n = 4000) => cleanTitle(s, n, r);
    if (!job || job.assistantText === undefined) {
      const ex = await this.#firstExchange(id, ctx);
      if (!ex.complete) return;
      let fbChanged = false;
      job = await commitSettingsDoc(this.#h.harness, (cur) => {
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
          else pending.assistantText = ct(ex.assistantText);
        }
        return cp(pending);
      }, ctx);
      if (fbChanged) await this.#emit();
    }
    if (!job || job.status !== "pending") return void this.#finished.add(id);
    if (!titleEligible(await snapSettingsDoc(this.#h.harness, ctx), id)) return this.#finish(id, "cancelled");
    let conv = job.conversationId === undefined ? undefined : await this.#h.harness.conversation(job.conversationId as ConversationId, ctx);
    if (!conv) {
      const sel = this.#h.agent();
      if (!sel.model.modelId.trim()) return this.#finish(id, "failed");
      if (!this.#h.isOnDeviceModel(sel.model)) return this.#finish(id, "skipped");
      conv = await this.#h.harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: { ...sel, extensions: [...(this.#h.securityExtensions ?? [])], tools: [], modelTools: [], maxTurns: 1, instructions: SETTINGS_TITLE_INSTRUCTIONS },
      }, ctx);
      const tConvId = Number(conv.id);
      if (!(await commitSettingsDoc(this.#h.harness, (cur) => {
        const p = cur.titleJobs?.[String(id)];
        if (p && p.conversationId === undefined) p.conversationId = tConvId;
        return titleEligible(cur, id);
      }, ctx))) return;
    }
    const actual = (await conv.agent(ctx)).model;
    if (!actual || !this.#h.isOnDeviceModel(actual)) return this.#finish(id, "skipped");
    const sub = await conv.submit({
      type: "input", whenBusy: "reject", requestId: `kulo:settings-title:${id}`,
      content: JSON.stringify({ user: ct(job.userText), attachments: job.attachmentNames.map((n) => ct(n, 240)), assistant: ct(job.assistantText ?? "") }),
    }, ctx);
    const settled = await sub.wait(ctx), msg = (await conv.entries({}, 8, undefined, ctx)).items.find(AssistantEntry.is)?.model?.[0];
    const parsed = completedTopicTitle(settled.status, msg?.role === "assistant" ? msg : undefined);
    await this.#finish(id, "done", parsed === null ? null : parseTopicTitle(JSON.stringify({ title: r(parsed) })));
  }
  async #finish(id: number, status: SettingsTitleJob["status"], title?: string | null, failure?: TopicTitleJob["failure"]) {
    const changed = await commitSettingsDoc(this.#h.harness, (state) => {
      const job = state.titleJobs?.[String(id)];
      if (!job || job.status !== "pending") return false;
      if (!titleEligible(state, id)) return !(job.status = "cancelled");
      job.status = status;
      if (failure) job.failure = failure;
      if (!title) return false;
      state.conversations![String(id)]!.view.title = title;
      return true;
    }, this.#life.context);
    this.#finished.add(id);
    if (changed) await this.#emit();
  }
}
