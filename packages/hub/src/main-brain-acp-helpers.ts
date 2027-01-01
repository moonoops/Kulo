import { externalReplyImages } from "./reply-images.js";
import { formatMainBrainUserPrompt } from "./prompts/main-brain-acp.js";
import type { Context } from "@earendil-works/chord/context";
import type * as D from "@earendil-works/pi-durable";
import type { MainBrainEffectiveCapabilityHints, MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { McpOutputTurn } from "./external-agent-tools.js";
import type { AndroidCalls } from "./capability-kernel.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import * as DS from "./main-brain-delta-sync.js";
import { isSilentAckPrefix } from "./main-brain-live.js";
import { visibleWorkspaceText } from "./workspace-memory-replay.js";
import { pickRunnerFallbackPermissionChoice, verifyCodexRun } from "./main-brain-routing.js";
import { MainBrainScopeError } from "./main-brain-scope.js";
import { syncNativeInputs } from "./native-input-cards.js";
import type { KuloUiCards } from "./ui-cards.js";
import { endExternal, type ExternalHandoff, type ExternalRecall } from "./conversation-links.js";
import { replayBlocked, type RecoveryTurn } from "./main-brain-recovery.js";
import { externalChatTools } from "./workspace-context.js";
import { webFetchOnly } from "./execution-capabilities.js";

export interface MainBrainEnqueueInput {
  hasReply?: boolean;
  handoffs?: ExternalHandoff[];
  carriedInputEntryIds?: number[];
  voiceReply?: import("./voice-delivery.js").VoiceReplyRoute;
  expectedProjectScope?: string | null; expectedAssistantRevision?: number; relayRequestId?: string;
  topicId: string; conversationId: number; inputEntryId?: number; promptText: string;
  attachments?: P.ExternalAgentInputAttachment[]; attachmentIds?: string[]; requestId?: string;
  whenBusy?: "steer" | "followUp"; receivedAt?: number; source?: ChatMessageSource; sourceDeviceId?: string;
}

export interface MainBrainPromptSource {
  harness: D.Harness;
  replyHistory?: import("./authorized-history-access.js").HistoryAccessDeps;
  uploads?: DS.MainBrainUploadReader;
  materializeImageAttachments?: (envId: string, convId: number, ids: readonly string[], epoch: number,
    assertActive?: () => Promise<void>, caps?: MainBrainEffectiveCapabilityHints) => Promise<P.ExternalAgentInputAttachment[]>;
}

export async function prepareExternalPrompt(
  deps: MainBrainPromptSource,
  envId: string, cid: number, envs: readonly P.EnvNodeDescriptor[], item: MainBrainEnqueueInput,
  nextEpoch: () => number, redact: (text: string) => string, assertScope?: () => Promise<void>, caps?: MainBrainEffectiveCapabilityHints,
) {
  const { harness, uploads, replyHistory, materializeImageAttachments } = deps;
  const read = () => externalReplyImages(harness, cid, item.inputEntryId, replyHistory, uploads);
  const refs = item.hasReply && caps?.imageInput !== false && !item.attachments?.length ? await read() : [];
  const ids = refs.length ? [...(item.attachmentIds ?? []), ...refs] : item.attachmentIds;
  const atts = item.attachments?.length ? [...item.attachments]
    : ids?.length && materializeImageAttachments ? await materializeImageAttachments(envId, cid, ids, nextEpoch(), assertScope, caps) : [];
  if (refs.length && JSON.stringify(await read()) !== JSON.stringify(refs)) throw new MainBrainScopeError("引用图片的访问权限已变化。");
  const matIds = new Set(atts.map(a => a.id).filter((id): id is string => Boolean(id)));
  const attachmentContext = ids?.length ? DS.buildMainBrainAttachmentPromptContext({
    uploads, attachmentIds: ids, materializedImageIds: matIds, materializedAttachments: atts, redact,
  }) : "";
  const prompt = formatMainBrainUserPrompt(item.promptText, {
    receivedAt: item.receivedAt, source: item.source, sourceDeviceId: item.sourceDeviceId, envs, redact,
    attachmentContext: refs.length ? "原消息引用材料的图片 ID：" + refs.join(", ") + "\n" + attachmentContext : attachmentContext,
  });
  return { atts, prompt };
}

export type MainBrainToolScope = Pick<
  Parameters<MainBrainToolHandler>[0],
  "envId" | "conversationId" | "turnToken" | "runId" | "taskId" | "runEpoch"
>;

export interface MainBrainAuthorizedTurn {
  /** The runner started this turn without resuming the last committed ACP session. */
  freshOwnerSession?: boolean;
  androidCalls?: AndroidCalls;
  output?: McpOutputTurn;
  batchForeground?: boolean; enabledTools?: readonly string[]; kuloWebFetchOnly?: true; supportsImages?: boolean;
  scopedTools?: string[];
  markBackgroundDispatch?: (ticketId?: string, announced?: boolean) => void;
  markAssetPublished?: () => void;
  relayRequestId?: string; assistant?: P.TopicAssistant; detached?: boolean;
  conversationId: number; topicId: string; inputEntryIds: number[]; envId: string; source?: ChatMessageSource; sourceDeviceId?: string;
  markPrivateHealth: () => void; assertScope?: () => Promise<void>;
  observationSignal?: () => AbortSignal;
  bindObservation?: (check: (tx: D.Tx) => Promise<void>) => Promise<void>;
}

export interface MainBrainSettingsSlice {
  model: Pick<P.ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel">;
  executor?: Pick<P.ExecutorSlotsConfig, "executionTrustMode">; executionTrustModeRevision?: number;
  externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  presentation?: { agentName?: string; userName?: string; language?: string };
  getLivingSummary?: (projectId?: string, query?: string) => Promise<string | undefined>;
  getSkillBundlePaths?: (kind: P.ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: import("./execution-capabilities.js").MainBrainToolSelection) => string[];
}

export interface QueuedTurn extends MainBrainEnqueueInput {
  carriedHandoffs?: ExternalHandoff[];
  turnId: string; resolveDone: () => void; carriedText?: string; carriedInputEntryIds?: number[];
  carriedPrivateHealth?: boolean; carriedDoneResolvers?: Array<() => void>; coalescedItems?: QueuedTurn[];
  carriedUsage?: DS.MainBrainReplyUsage;
  carriedScope?: { authorityEpoch?: string; memory?: string; project?: string; relayIds: string[] }; forceNewSession?: boolean;
}

export interface ActiveTurn extends RecoveryTurn {
  relayReceipt?: ReturnType<typeof import("./delivery-observation.js").externalReviewReceipt>;
  resumedSessionId?: string;
  checkObservation?: (tx: D.Tx) => Promise<void>;
  modelObservation?: import("./runtime-observation.js").ModelObservation;
  recall?: ExternalRecall;
  handoffs?: ExternalHandoff[];
  dispatchOnly?: boolean;
  announcedInput?: number;
  voiceReply?: MainBrainEnqueueInput["voiceReply"];
  androidCalls?: AndroidCalls;
  workspaceEpoch?: number; batchForeground?: boolean; enabledTools?: readonly string[]; kuloWebFetchOnly?: true;
  output?: McpOutputTurn;
  workspaceAuthor?: P.WorkspaceAuthor; scopedTools?: string[]; authorityEpoch?: string; nativeGrant?: string;
  turnId: string; turnToken: string; topicId: string; envId: string;
  source?: ChatMessageSource; sourceDeviceId?: string; privateHealth: boolean; cancelled: boolean; dispatched: boolean; committing: boolean;
  assertScope?: (finishing?: boolean) => Promise<void>; projectScope?: string; memoryScope?: string; relayIds: Set<string>;
  isWake: boolean; relayRequestId?: string;
  assistant?: P.TopicAssistant; fingerprint?: string; detached?: boolean; assistantRevision?: number; verifying?: boolean;
  capabilityHints?: MainBrainEffectiveCapabilityHints;
  preLaunchSteers: QueuedTurn[]; steerChain: Promise<void>; deferredSteers: QueuedTurn[];
  doneResolvers: Array<() => void>; cancelSnapshot?: P.ExternalAgentRun; cancelling?: Promise<void>;
  wakePoll?: () => void; finished: Promise<void>; resolveFinished: () => void;
}

export function mainBrainToolSurface(resolve: MainBrainSettingsSlice["resolveEnabledMcpTools"], client: P.ExternalClientConnection,
  posture: P.MainBrainPosture, caps: readonly string[] | undefined, scoped: boolean, hasProjects: boolean,
  topic?: Parameters<typeof externalChatTools>[3], speaker?: string) {
  const { envId, kind, capabilityHints } = client;
  const surface = resolve?.({ envId, kind, posture, capabilityHints, scoped })
    .filter(t => (P.MAIN_BRAIN_MCP_TOOL_NAMES as readonly string[]).includes(t));
  const enabledMcpTools = externalChatTools(surface ?? P.MAIN_BRAIN_MCP_TOOL_NAMES, scoped, hasProjects, topic, speaker);
  const kuloWebFetchOnly = enabledMcpTools.includes("kulo_web")
    ? webFetchOnly(kind, capabilityHints, caps, scoped ? "member" : "main") : undefined;
  return { enabledMcpTools, kuloWebFetchOnly };
}

export function canReuseMainBrainSession(
  prev: P.MainBrainSessionBinding | undefined, turn: ActiveTurn, client: P.ExternalClientConnection,
  posture: P.MainBrainPosture, runtimeBinding: string,
) {
  return Boolean(prev?.sessionId && prev.clientId === client.id && prev.envId === client.envId
    && (prev.workspaceEpoch ?? 0) === (turn.workspaceEpoch ?? 0)
    && prev.fingerprint === turn.fingerprint && (prev.toolSurfaceVersion ?? 1) === P.MAIN_BRAIN_TOOL_SURFACE_VERSION
    && prev.projectScope === turn.projectScope && prev.memoryScope === turn.memoryScope && prev.posture === posture
    && prev.instructionState?.authorityEpoch === turn.authorityEpoch && prev.instructionState?.runtimeBinding === runtimeBinding);
}

// Scope-less chat lists accessible projects for discovery. It has no workspace to refresh.
export function mainBrainRestoreContext(
  bound: boolean, projects: P.ProjectView[], epoch: number | undefined, resume: boolean,
) {
  const restored = bound ? projects.filter(p => p.workspaceRestored && p.workspaceRestored.workspaceEpoch === p.workspaceEpoch) : [];
  // Only a single negotiated project generation can safely key a warm process.
  const warmSession = restored.length === 0 || (projects.length === 1 && !!epoch);
  if (resume || !restored.length) return { warmSession };
  const events = restored.map(p => JSON.stringify(projects.length === 1 ? p.workspaceRestored : { projectId: p.id, event: p.workspaceRestored }));
  return { warmSession, prompt: [...events, "Re-read the affected files and verify earlier conclusions again."].join("\n") };
}

export function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => void (resolve = r)), resolve };
}

export function waitForNextPoll(a: ActiveTurn, ms: number) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      if (a.wakePoll === finish) a.wakePoll = undefined;
      resolve();
    };
    const timer = after(ms, finish);
    a.wakePoll = finish;
  });
}

export function after(ms: number, fn: () => void) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}

export const resolveAll = (item: QueuedTurn) => {
  item.resolveDone();
  item.carriedDoneResolvers?.forEach((r) => r());
  item.coalescedItems?.forEach(resolveAll);
};

export const drainSteers = (a: ActiveTurn) =>
  [...a.preLaunchSteers.splice(0), ...a.deferredSteers.splice(0)].forEach(resolveAll);

export const isAutoTurnItem = (q: Pick<QueuedTurn, "relayRequestId" | "requestId" | "promptText">): boolean =>
  Boolean(q.relayRequestId || q.requestId?.startsWith("kulo:") || q.promptText.trimStart().startsWith('{"type":"kulo.ui.action"'));

export function turnInputs(items: QueuedTurn[]) {
  return [...new Set(items.flatMap(s => [...(s.carriedInputEntryIds ?? []), s.inputEntryId])
    .filter((id): id is number => Boolean(id && id > 0)))];
}
export function pickTurnSourceFields(items: readonly Pick<QueuedTurn, "source" | "sourceDeviceId">[]): {
  source?: ChatMessageSource; sourceDeviceId?: string;
} {
  let source: ChatMessageSource | undefined;
  let sourceDeviceId: string | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (!source && it.source) source = it.source;
    if (!sourceDeviceId) sourceDeviceId = it.source?.deviceId ?? it.sourceDeviceId;
    if (source && sourceDeviceId) break;
  }
  return { ...(source ? { source } : {}), ...(sourceDeviceId ? { sourceDeviceId } : {}) };
}

export function absorbMeta(a: ActiveTurn, s: QueuedTurn) {
  const added = turnInputs([s]).filter(id => !a.inputEntryIds.includes(id));
  const priorSource = a.source;
  const priorDev = a.sourceDeviceId;
  a.inputEntryIds.push(...added);
  if (s.source) a.source = s.source;
  const dev = s.source?.deviceId ?? s.sourceDeviceId;
  if (dev) a.sourceDeviceId = dev;
  return () => {
    a.source = priorSource;
    a.sourceDeviceId = priorDev;
    a.inputEntryIds.splice(a.inputEntryIds.length - added.length, added.length);
  };
}

export async function scanMainBrainDeltaEntries(input: {
  conv: D.Conversation;
  cid: number;
  tail: boolean;
  sameClient: boolean;
  prev?: Readonly<P.MainBrainSessionBinding>;
  watermarks?: Readonly<{
    syncedThroughEntryId?: number;
    consumedPublicationThroughEntryId?: number;
    consumedPublicationRefs?: readonly string[];
    projectScope?: string;
    memoryScope?: string;
  }>;
  projectScope: string | undefined;
  memoryScope: string | undefined;
  inputEntryIds: readonly number[];
  consumedPubRefsSet: ReadonlySet<string>;
  isPublicationEntry: (e: D.EntryRecord) => boolean;
  isOwnMainBrainAssistantEntry?: (e: D.EntryRecord) => boolean;
  applyMemoryScope: (entries: readonly D.EntryRecord[], inputIds: readonly number[], memScope?: string, projScope?: string | null) => readonly D.EntryRecord[];
  ctx: Context;
}): Promise<{
  pageEntries: readonly D.EntryRecord[];
  scannedThroughEntryId?: number;
  contiguousPubScannedThroughId?: number;
  verifiedNoForegroundThroughId?: number;
  unscannedForegroundMinId?: number;
  unscannedPublicationMinId?: number;
}> {
  const { conv, cid, tail, sameClient, prev, watermarks, projectScope, memoryScope, inputEntryIds, consumedPubRefsSet, isPublicationEntry, isOwnMainBrainAssistantEntry, applyMemoryScope, ctx } = input;
  const MAX_SCAN_PUBS = 32;
  const MAX_FG_PAGES = 20;
  const sameScope = (s?: { projectScope?: string; memoryScope?: string }) =>
    Boolean(s && s.projectScope === projectScope && (s.memoryScope === undefined || memoryScope === undefined || s.memoryScope === memoryScope));
  const activeScopeSource = watermarks ?? prev;
  const effSource = sameClient
    ? (sameScope(prev) ? prev : (sameScope(watermarks) ? watermarks : undefined))
    : (sameScope(watermarks) ? watermarks : (!watermarks && sameScope(prev) ? prev : undefined));
  const sameProj = Boolean(effSource) || !activeScopeSource || activeScopeSource.projectScope === projectScope;
  const effPrevSynced = effSource?.syncedThroughEntryId;
  const effPrevPubThrough = effSource?.consumedPublicationThroughEntryId;
  let scannedThroughEntryId: number | undefined;
  let contiguousPubScannedThroughId: number | undefined;
  let verifiedNoForegroundThroughId: number | undefined;
  let unscannedForegroundMinId: number | undefined;
  let unscannedPublicationMinId: number | undefined;

  if (tail) {
    const page = await conv.entries({ order: "descending" }, 16, undefined, ctx);
    const tailAsc = [...page.items].reverse();
    const unreadMap = new Map<number, D.EntryRecord>();
    let pubsAdded = 0;

    if (sameProj && effPrevSynced !== undefined) {
      // 1. Scan separated publication gap `[effPrevPubThrough + 1, effPrevSynced]` so rebuild NEVER drops `#74..#78` (MF-11).
      const pubMin = (effPrevPubThrough ?? 0) + 1;
      let pubGapEnd = effPrevPubThrough ?? 0;
      if (pubMin <= effPrevSynced) {
        let pCur: D.Cursor | undefined;
        for (let pIdx = 0; pIdx < 8; pIdx++) {
          const pp = await conv.entries({ minEntryId: pubMin as D.EntryId, maxEntryId: effPrevSynced as D.EntryId, order: "ascending" }, 64, pCur, ctx);
          for (const e of pp.items) {
            const eid = Number(e.id);
            if (!isPublicationEntry(e) || consumedPubRefsSet.has(`pub:${cid}:${eid}`)) {
              pubGapEnd = Math.max(pubGapEnd, eid);
              continue;
            }
            if (pubsAdded < MAX_SCAN_PUBS) {
              unreadMap.set(eid, e);
              pubsAdded++;
              pubGapEnd = Math.max(pubGapEnd, eid);
            } else {
              unscannedPublicationMinId ??= eid;
              break;
            }
          }
          if (unscannedPublicationMinId !== undefined) break;
          if (!pp.next) { pubGapEnd = effPrevSynced; break; }
          pCur = pp.next;
          if (pIdx === 7 && pp.items.length) unscannedPublicationMinId ??= pubGapEnd + 1;
        }
      } else {
        pubGapEnd = effPrevSynced;
      }

      // 2. Contiguously scan unread entries `[effPrevSynced + 1 ..]` across up to 20*64=1,280 entries.
      let uCur: D.Cursor | undefined;
      let hasMoreContiguous = false;
      let lastContiguousId = effPrevSynced;
      let sawUnreadFg = false;
      for (let pIdx = 0; pIdx < MAX_FG_PAGES; pIdx++) {
        const up = await conv.entries({ minEntryId: (effPrevSynced + 1) as D.EntryId, order: "ascending" }, 64, uCur, ctx);
        for (const e of up.items) {
          const eid = Number(e.id);
          lastContiguousId = Math.max(lastContiguousId, eid);
          if (isPublicationEntry(e)) {
            if (consumedPubRefsSet.has(`pub:${cid}:${eid}`)) continue;
            if (pubsAdded < MAX_SCAN_PUBS) { unreadMap.set(eid, e); pubsAdded++; }
            else unscannedPublicationMinId ??= eid;
          } else {
            unreadMap.set(eid, e);
            if (!isOwnMainBrainAssistantEntry?.(e)) sawUnreadFg = true;
          }
        }
        if (!up.next) break;
        uCur = up.next;
        if (pIdx === MAX_FG_PAGES - 1 && up.items.length) hasMoreContiguous = true;
      }
      if (hasMoreContiguous) {
        unscannedForegroundMinId = lastContiguousId + 1;
        unscannedPublicationMinId = unscannedPublicationMinId !== undefined
          ? Math.min(unscannedPublicationMinId, lastContiguousId + 1)
          : lastContiguousId + 1;
      }
      scannedThroughEntryId = lastContiguousId;
      if (!sawUnreadFg && lastContiguousId > effPrevSynced) verifiedNoForegroundThroughId = lastContiguousId;
      contiguousPubScannedThroughId = unscannedPublicationMinId !== undefined
        ? Math.min(lastContiguousId, unscannedPublicationMinId - 1)
        : (pubGapEnd >= effPrevSynced ? lastContiguousId : pubGapEnd);
    } else if (sameProj && !page.next && tailAsc.length) {
      // Entire short conversation (`<= 16` entries) was contiguously fetched in one page.
      scannedThroughEntryId = Number(tailAsc.at(-1)!.id);
      contiguousPubScannedThroughId = scannedThroughEntryId;
    }

    for (const e of tailAsc) unreadMap.set(Number(e.id), e);
    const mergedAsc = [...unreadMap.entries()].sort((x, y) => x[0] - y[0]).map(([, e]) => e);
    const visible = !sameProj ? tailAsc.filter((e) => inputEntryIds.includes(Number(e.id))) : mergedAsc;
    return {
      pageEntries: applyMemoryScope(visible, inputEntryIds, memoryScope, projectScope ?? null),
      scannedThroughEntryId,
      contiguousPubScannedThroughId,
      verifiedNoForegroundThroughId,
      unscannedForegroundMinId,
      unscannedPublicationMinId,
    };
  }

  const baseSynced = effPrevSynced ?? prev!.syncedThroughEntryId!;
  const fgMinId = baseSynced + 1;
  const pubMinId = (effPrevPubThrough ?? 0) + 1;
  const collectedById = new Map<number, D.EntryRecord>();
  let collectedPubs = 0;
  let pubGapEnd = effPrevPubThrough ?? 0;
  if (pubMinId < fgMinId && sameProj) {
    const pubMax = (fgMinId - 1) as D.EntryId;
    let pCur: D.Cursor | undefined;
    for (let pIdx = 0; pIdx < 8; pIdx++) {
      const p = await conv.entries({ minEntryId: pubMinId as D.EntryId, maxEntryId: pubMax, order: "ascending" }, 64, pCur, ctx);
      for (const e of p.items) {
        const eid = Number(e.id);
        if (!isPublicationEntry(e) || consumedPubRefsSet.has(`pub:${cid}:${eid}`)) {
          pubGapEnd = Math.max(pubGapEnd, eid);
          continue;
        }
        if (collectedPubs < MAX_SCAN_PUBS) {
          collectedById.set(eid, e);
          collectedPubs++;
          pubGapEnd = Math.max(pubGapEnd, eid);
        } else {
          unscannedPublicationMinId ??= eid;
          break;
        }
      }
      if (unscannedPublicationMinId !== undefined) break;
      if (!p.next) { pubGapEnd = fgMinId - 1; break; }
      pCur = p.next;
      if (pIdx === 7 && p.items.length) unscannedPublicationMinId ??= pubGapEnd + 1;
    }
  } else {
    pubGapEnd = fgMinId - 1;
  }

  let fCur: D.Cursor | undefined;
  let hasMoreFg = false;
  let lastFgId = baseSynced;
  let sawUnreadFg = false;
  for (let pIdx = 0; pIdx < MAX_FG_PAGES; pIdx++) {
    const p = await conv.entries({ minEntryId: fgMinId as D.EntryId, order: "ascending" }, 64, fCur, ctx);
    for (const e of p.items) {
      const eid = Number(e.id);
      lastFgId = Math.max(lastFgId, eid);
      if (isPublicationEntry(e)) {
        if (consumedPubRefsSet.has(`pub:${cid}:${eid}`)) continue;
        if (collectedPubs < MAX_SCAN_PUBS) { collectedById.set(eid, e); collectedPubs++; }
        else unscannedPublicationMinId ??= eid;
      } else {
        collectedById.set(eid, e);
        // Own main-brain AssistantEntry (e.g. `#41` right after `#40`) is already in the session and must NEVER block `verifiedNoForegroundThroughId` across 1,023+ publications (MF-11)!
        if (!isOwnMainBrainAssistantEntry?.(e)) sawUnreadFg = true;
      }
    }
    if (!p.next) break;
    fCur = p.next;
    if (pIdx === MAX_FG_PAGES - 1) hasMoreFg = true;
  }
  scannedThroughEntryId = lastFgId;
  if (hasMoreFg) {
    unscannedForegroundMinId = lastFgId + 1;
    unscannedPublicationMinId = unscannedPublicationMinId !== undefined
      ? Math.min(unscannedPublicationMinId, lastFgId + 1)
      : lastFgId + 1;
  }
  if (!sawUnreadFg && lastFgId > baseSynced) verifiedNoForegroundThroughId = lastFgId;
  contiguousPubScannedThroughId = unscannedPublicationMinId !== undefined
    ? Math.min(lastFgId, unscannedPublicationMinId - 1)
    : (pubGapEnd >= fgMinId - 1 ? lastFgId : pubGapEnd);
  const combined = [...collectedById.entries()].sort((x, y) => x[0] - y[0]).map(([, e]) => e);
  const pageEntries = !sameProj
    ? combined.filter((e) => inputEntryIds.includes(Number(e.id)))
    : combined;
  return { pageEntries, scannedThroughEntryId, contiguousPubScannedThroughId, verifiedNoForegroundThroughId, unscannedForegroundMinId, unscannedPublicationMinId };
}

export function computeNextSyncedEntryId(input: {
  sameClient: boolean;
  sameScope?: boolean;
  isWake?: boolean;
  prevSyncedThroughEntryId?: number;
  inputEntryIds: readonly number[];
  fallbackInputEntryId?: number;
  highestReplayedEntryId?: number;
  verifiedNoForegroundThroughId?: number;
  firstSkippedUserId?: number;
}): number | undefined {
  const inheritPrev = input.sameClient || input.sameScope === true;
  // Background wake/relay turns must NEVER advance the foreground input cursor, while keeping inherited watermark.
  if (input.isWake) {
    return inheritPrev ? input.prevSyncedThroughEntryId : undefined;
  }
  // Never jump across an unconsumed foreground input hole (`firstSkippedUserId`, MF-11).
  const cap = input.firstSkippedUserId !== undefined ? input.firstSkippedUserId - 1 : Number.POSITIVE_INFINITY;
  const syncedIds = [
    input.prevSyncedThroughEntryId !== undefined && input.prevSyncedThroughEntryId <= cap
      ? (inheritPrev || input.firstSkippedUserId !== undefined ? input.prevSyncedThroughEntryId : undefined)
      : undefined,
    ...input.inputEntryIds.filter((id) => id <= cap),
    input.fallbackInputEntryId !== undefined && input.fallbackInputEntryId <= cap ? input.fallbackInputEntryId : undefined,
    input.highestReplayedEntryId !== undefined && input.highestReplayedEntryId <= cap ? input.highestReplayedEntryId : undefined,
    input.verifiedNoForegroundThroughId !== undefined && input.verifiedNoForegroundThroughId <= cap ? input.verifiedNoForegroundThroughId : undefined,
  ].filter((id): id is number => Boolean(id && id > 0));
  return syncedIds.length ? Math.max(...syncedIds) : undefined;
}

const MAX_CONSUMED_PUB_REFS = 64;

export function computeNextConsumedPublications(input: {
  sameClient: boolean;
  sameScope?: boolean;
  conversationId: number;
  isWake?: boolean;
  inputEntryIds: readonly number[];
  prevRefs?: readonly string[];
  prevThroughEntryId?: number;
  replayedRefs?: readonly string[];
  scannedThroughEntryId?: number;
  firstSkippedPublicationId?: number;
  wakeRefFn: (conversationId: number, entryId: number) => string;
}): { consumedPublicationRefs?: string[]; consumedPublicationThroughEntryId?: number } {
  const inheritPrev = input.sameClient || input.sameScope === true;
  const base = inheritPrev && Array.isArray(input.prevRefs) ? input.prevRefs : [];
  const wakeRefs = input.isWake
    ? input.inputEntryIds.filter((id) => id > 0).map((id) => input.wakeRefFn(input.conversationId, id))
    : [];
  let nextThrough = inheritPrev ? input.prevThroughEntryId : undefined;
  if (!input.isWake) {
    const cap = input.firstSkippedPublicationId !== undefined
      ? input.firstSkippedPublicationId - 1
      : Number.POSITIVE_INFINITY;
    if (input.scannedThroughEntryId !== undefined && input.scannedThroughEntryId > 0) {
      const contiguousScan = Math.min(input.scannedThroughEntryId, cap);
      if (contiguousScan > 0) nextThrough = Math.max(nextThrough ?? 0, contiguousScan);
    }
  }
  const pubPrefix = `pub:${input.conversationId}:`;
  const uniqueRefs = [...new Set([...base, ...(input.replayedRefs ?? []), ...wakeRefs])];
  const aheadRefs: string[] = [];
  const otherRefs: string[] = [];
  for (const ref of uniqueRefs) {
    if (nextThrough !== undefined && ref.startsWith(pubPrefix)) {
      const n = Number(ref.slice(pubPrefix.length));
      if (Number.isSafeInteger(n) && n > nextThrough) {
        aheadRefs.push(ref);
        continue;
      }
    }
    otherRefs.push(ref);
  }
  const keepOthers = Math.max(0, MAX_CONSUMED_PUB_REFS - aheadRefs.length);
  const merged = [...otherRefs.slice(-keepOthers), ...aheadRefs].slice(-MAX_CONSUMED_PUB_REFS);
  return {
    ...(merged.length ? { consumedPublicationRefs: merged } : {}),
    ...(nextThrough !== undefined ? { consumedPublicationThroughEntryId: nextThrough } : {}),
  };
}

export async function cancelRemoteExternalRun(
  req: (envId: string, body: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse>,
  envId: string, runId: string, a: ActiveTurn,
): Promise<void> {
  const bounded = <T>(p: Promise<T>, ms: number) => {
    let t: NodeJS.Timeout | undefined;
    return Promise.race([
      p.finally(() => { if (t) clearTimeout(t); }),
      new Promise<undefined>((r) => { t = after(ms, () => r(undefined)); }),
    ]);
  };
  const res = await bounded(req(envId, { operation: "cancel", runId }).catch(() => undefined), 3_500);
  if (res?.type === "run") a.cancelSnapshot = res.run;
  if (!res || res.type !== "run" || !DS.isTerminalExternalRunState(res.run.state)) {
    const closed = await bounded(req(envId, { operation: "close", runId }).catch(() => undefined), 2_500);
    if (closed?.type === "run") a.cancelSnapshot = closed.run;
  }
}

export interface ExternalRunStreamController {
  run: P.ExternalAgentRun;
  submitted: boolean;
  lastSeq: number;
  receivedPush: boolean;
  pushStalled: boolean;
  needReconcile: boolean;
  readonly oooDeltas: Map<number, P.ExternalAgentStreamDelta>;
  pollMs(errs: number): number;
  apply(snap: P.ExternalAgentRun, immediateToken?: boolean): void;
  applyOneDelta(delta: P.ExternalAgentStreamDelta): boolean;
  applyDelta(delta: P.ExternalAgentStreamDelta): void;
  drainOooDeltas(): void;
}

export function createExternalRunStreamController(params: {
  initialRun: P.ExternalAgentRun;
  active: ActiveTurn;
  client: P.ExternalClientConnection;
  chosenModelId: string;
  turnId: string;
  joinCarried: (t: string) => string;
  redact: (t: string) => string;
  isEnvOffline: () => boolean;
  pollIntervalMs?: number;
  pushPollIntervalMs?: number;
  publishOverlay: (patch: Partial<DS.MainBrainLiveOverlay> & { busy: boolean }, imm: boolean) => void;
}): ExternalRunStreamController {
  const { active: a, client, chosenModelId, turnId, joinCarried, redact, isEnvOffline, publishOverlay } = params;
  let lastLen = 0;
  let lastDeltaSeq = 0;
  let firstTokenFlushed = false;
  let activeTool: { id: string; name: string; status: string } | undefined;

  const ctrl: ExternalRunStreamController = {
    run: { ...params.initialRun, events: [...params.initialRun.events] },
    submitted: DS.wasMainBrainRunSubmitted(params.initialRun),
    lastSeq: 0,
    receivedPush: false,
    pushStalled: false,
    needReconcile: false,
    oooDeltas: new Map<number, P.ExternalAgentStreamDelta>(),
    pollMs(errs: number) {
      const fast = params.pollIntervalMs ?? 250;
      const pushActive = ctrl.receivedPush && !ctrl.pushStalled && !isEnvOffline();
      const pushDelay = params.pushPollIntervalMs ?? (params.pollIntervalMs !== undefined ? fast : 5_000);
      const base = pushActive ? pushDelay : fast;
      return errs ? Math.min(5_000, base * (errs + 1)) : base;
    },
    apply(snap: P.ExternalAgentRun, immediateToken = false) {
      if (client.kind === "codex") a.verifying = !verifyCodexRun(snap, a, chosenModelId, !!a.verifying);
      if (DS.wasMainBrainRunSubmitted(snap)) ctrl.submitted = true;
      let sawTool = false;
      let sawFirstToken = false;
      for (const ev of snap.events) {
        if (ev.sequence <= ctrl.lastSeq) continue;
        ctrl.lastSeq = ev.sequence;
        if (ev.type === "tool") {
          a.sawTool = true;
          sawTool = true;
          activeTool = { id: `tool-${ev.sequence}`, name: ev.text, status: "running" };
          if (!firstTokenFlushed) sawFirstToken = true;
        } else if (ev.type === "message" && ev.text.length) {
          sawTool = false;
          activeTool = undefined;
          if (!firstTokenFlushed) sawFirstToken = true;
        } else if (ev.type === "thought" && ev.text.length && !firstTokenFlushed) {
          sawFirstToken = true;
        }
      }
      if (!firstTokenFlushed && (immediateToken || sawFirstToken || snap.text.length > 0 || Boolean(snap.streamingThinking))) {
        firstTokenFlushed = true;
        sawFirstToken = true;
      }
      const term = DS.isTerminalExternalRunState(snap.state), termFail = term && snap.state !== "completed";
      if ((!sawTool && snap.text.length > lastLen) || term) activeTool = undefined;
      lastLen = snap.text.length;
      const rawStream = joinCarried(redact(snap.text));
      const silent = a.isWake && isSilentAckPrefix(rawStream);
      const visible = a.scopedTools?.includes("kulo_watch") ? visibleWorkspaceText(rawStream, true) : rawStream;
      publishOverlay({
        busy: !termFail, responseId: turnId, streamingText: silent ? "" : visible,
        streamingThinking: redact(snap.streamingThinking ?? ""), activeTools: activeTool ? [activeTool] : [],
        contextUsage: snap.contextUsage,
      }, termFail || sawFirstToken);
    },
    applyOneDelta(delta: P.ExternalAgentStreamDelta): boolean {
      let changed = false;
      let eventGap = false;
      if (delta.sessionId && ctrl.run.sessionId !== delta.sessionId) { ctrl.run.sessionId = delta.sessionId; changed = true; }
      if (delta.state && ctrl.run.state !== delta.state) { ctrl.run.state = delta.state; changed = true; }
      if (delta.error !== undefined && ctrl.run.error !== delta.error) { ctrl.run.error = delta.error; changed = true; }
      if (delta.contextUsage) { ctrl.run.contextUsage = delta.contextUsage; changed = true; }
      if (delta.tokenUsage && delta.taskId === ctrl.run.taskId && delta.runEpoch === ctrl.run.runEpoch) ctrl.run.tokenUsage = delta.tokenUsage;
      if (delta.activeSessionMode !== undefined) { ctrl.run.activeSessionMode = delta.activeSessionMode; changed = true; }
      if (delta.compacted && !ctrl.run.compacted) { ctrl.run.compacted = true; changed = true; }
      if (delta.event) {
        if (delta.event.sequence > ctrl.lastSeq) {
          if (delta.event.sequence > ctrl.lastSeq + 1) eventGap = true;
          ctrl.run.events = [...ctrl.run.events, delta.event];
          if (delta.textDelta) ctrl.run.text = (ctrl.run.text + delta.textDelta).slice(-256_000);
          else if (delta.event.type === "message") ctrl.run.text = (ctrl.run.text + delta.event.text).slice(-256_000);
          if (delta.thinkingDelta) ctrl.run.streamingThinking = ((ctrl.run.streamingThinking ?? "") + delta.thinkingDelta).slice(-128_000);
          else if (delta.event.type === "thought") ctrl.run.streamingThinking = ((ctrl.run.streamingThinking ?? "") + delta.event.text).slice(-128_000);
          changed = true;
        }
      } else {
        if (delta.textDelta) { ctrl.run.text = (ctrl.run.text + delta.textDelta).slice(-256_000); changed = true; }
        if (delta.thinkingDelta) { ctrl.run.streamingThinking = ((ctrl.run.streamingThinking ?? "") + delta.thinkingDelta).slice(-128_000); changed = true; }
      }
      const hasTok = Boolean(delta.textDelta || delta.thinkingDelta || (delta.event && (delta.event.type === "message" || delta.event.type === "thought" || delta.event.type === "tool")));
      // Terminal pushes on the original wire format carry only error text.
      // Reconcile once for the Env receipt before deciding replay safety.
      if (delta.state === "waiting" || delta.event?.type === "permission" ||
          delta.state === "failed" || delta.state === "uncertain") eventGap = true;
      if (changed) ctrl.apply(ctrl.run, hasTok && !firstTokenFlushed);
      return eventGap;
    },
    applyDelta(delta: P.ExternalAgentStreamDelta) {
      if (a.verifying) { ctrl.needReconcile = true; a.wakePoll?.(); return; }
      ctrl.receivedPush = true;
      ctrl.pushStalled = false;
      if (delta.sequence <= lastDeltaSeq || ctrl.oooDeltas.has(delta.sequence)) return;
      if (delta.sequence > lastDeltaSeq + 1) {
        if (ctrl.oooDeltas.size < 512) ctrl.oooDeltas.set(delta.sequence, delta);
        ctrl.needReconcile = true;
        a.wakePoll?.();
        return;
      }
      let gap = ctrl.applyOneDelta(delta);
      lastDeltaSeq = delta.sequence;
      while (ctrl.oooDeltas.has(lastDeltaSeq + 1)) {
        const next = ctrl.oooDeltas.get(lastDeltaSeq + 1)!;
        ctrl.oooDeltas.delete(lastDeltaSeq + 1);
        gap = ctrl.applyOneDelta(next) || gap;
        lastDeltaSeq = next.sequence;
      }
      if (gap) ctrl.needReconcile = true;
      else if (ctrl.oooDeltas.size === 0) ctrl.needReconcile = false;
      if (ctrl.needReconcile || DS.isTerminalExternalRunState(ctrl.run.state)) a.wakePoll?.();
    },
    drainOooDeltas() {
      if (!ctrl.oooDeltas.size) return;
      const sorted = [...ctrl.oooDeltas.keys()].sort((x, y) => x - y);
      for (const seq of sorted) {
        const d = ctrl.oooDeltas.get(seq)!;
        ctrl.oooDeltas.delete(seq);
        if (d.event && d.event.sequence <= ctrl.lastSeq) {
          lastDeltaSeq = Math.max(lastDeltaSeq, d.sequence);
          continue;
        }
        if (d.event && d.event.sequence > ctrl.lastSeq + 1) {
          ctrl.oooDeltas.set(seq, d);
          ctrl.needReconcile = true;
          break;
        }
        if (ctrl.applyOneDelta(d)) ctrl.needReconcile = true;
        lastDeltaSeq = Math.max(lastDeltaSeq, d.sequence);
      }
    },
  };
  return ctrl;
}

export async function resolveExternalTurnPermissions(params: {
  snap: P.ExternalAgentRun;
  stream: ExternalRunStreamController;
  handledPerms: Set<string>;
  active: ActiveTurn;
  isActiveTurn: () => boolean;
  stopped: () => boolean;
  client: P.ExternalClientConnection;
  chosenModelId: string;
  posture: P.MainBrainPosture;
  uiCards?: KuloUiCards;
  envMgr: { requestExternalAgent: (envId: string, body: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse> };
  resolvePermission?: (input: {
    envId: string; runId: string; conversationId: number; topicId: string;
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; permission: P.ExternalAgentPermission;
  }) => Promise<string | undefined>;
  cancelRemote: () => Promise<void>;
}): Promise<void> {
  const { snap, stream, handledPerms, active: a, isActiveTurn, stopped, client, chosenModelId, posture, uiCards, envMgr, resolvePermission, cancelRemote } = params;
  if (snap.clarifications?.length && client.kind === "codex" && uiCards) {
    await syncNativeInputs(uiCards, envMgr, snap, {
      conversationId: a.conversationId, topicId: a.topicId, envId: client.envId,
      assertActive: async () => {
        if (stopped() || !isActiveTurn() || snap.id !== a.runId || snap.confirmedModelId !== chosenModelId) {
          throw new MainBrainScopeError("问题已失效。");
        }
        await a.assertScope?.(true);
      },
    });
  }
  for (const perm of snap.permissions) {
    if (stopped() || handledPerms.has(perm.id) || !perm.choices.length) continue;
    handledPerms.add(perm.id);
    await a.assertScope?.();
    const chosen = await resolvePermission?.({
      envId: client.envId, runId: a.runId, conversationId: a.conversationId, topicId: a.topicId,
      kind: client.kind, posture, permission: perm,
    }).catch(() => undefined);
    const validChosen = chosen && perm.choices.some((c) => c.id === chosen) ? chosen : undefined;
    const choiceId = validChosen ?? pickRunnerFallbackPermissionChoice(perm);
    await a.assertScope?.();
    if (!choiceId) {
      a.cancelling ??= cancelRemote();
      await a.cancelling;
      if (a.cancelSnapshot) { stream.run = a.cancelSnapshot; stream.apply(stream.run); }
      return;
    }
    try {
      const resp = await envMgr.requestExternalAgent(client.envId, { operation: "respond", runId: a.runId, permissionId: perm.id, choiceId });
      if (resp.type === "run") { stream.run = resp.run; stream.apply(stream.run); }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/no longer active|not found/i.test(msg)) handledPerms.delete(perm.id);
    }
  }
}

export function queuedHandoffs(q: QueuedTurn[]): ExternalHandoff[] {
  return q.flatMap(item => [...(item.carriedHandoffs ?? []), ...(item.handoffs ?? []), ...queuedHandoffs(item.coalescedItems ?? [])]);
}

export async function closeExternalTurn(h: D.Harness, a: ActiveTurn, closed: boolean, unverifiedEffects: boolean, failed: boolean) {
  a.handoffs?.push(...queuedHandoffs([...a.preLaunchSteers, ...a.deferredSteers]));
  const reason = closed || unverifiedEffects || replayBlocked(a.recovery?.reason) ? "external_result_unknown"
    : !failed ? "external_incomplete" : a.dispatched ? "external_failed" : "assistant_unavailable";
  try { return await endExternal(h, a, a.cancelled && !closed ? "aborted" : reason); }
  catch { console.warn("[KuloMainBrain] Could not close pending external inputs"); }
}
