import type { Tx } from "@earendil-works/pi-durable";
import {
  ARTIFACT_PREVIEW_CAPABILITY, isHtmlArtifact, type ArtifactPreviewArgs, type ArtifactPreviewResult, type ArtifactPreviewView,
  type ChatAttachment, type KuloMcpImageBlock, type TicketRecord,
} from "@kulo/protocol";
import { canonicalFingerprint, errCode, isHex64, sha256 } from "./capability-helpers.js";
import { currentAssignments, executionBindingValid, executionRouteCurrent } from "./execution-wait-guard.js";
import { ProjectError } from "./projects.js";
import { isWorkerRelayOriginCurrent, workerRelayKey, workerRunIdentity } from "./scheduler-relay.js";
import { ticketResultReview, ticketReviewScope, type TicketReviewScope } from "./ticket-review.js";
import { assertMediaSourcePolicy } from "./upload-access.js";
import { UploadError, type KuloUploadStore } from "./uploads.js";
import { formatBoundEvidenceRef, isVerificationAcceptedForCurrentTicket, isVerificationBoundToCurrentTicket } from "./work-verification.js";

type Ticket = Readonly<TicketRecord>;
type Snapshot = {
  at: number;
  digest: string;
  summary: string;
  images: KuloMcpImageBlock[];
  imageWidths: number[];
  reportKey?: string;
};

// Never put preview bytes into uploads, a ticket, or its publication queue.
// Instance ownership also prevents a restored Hub from inheriting live evidence.
type Store = Map<string, Snapshot & { expiry: NodeJS.Timeout }>;
const stores = new WeakMap<KuloUploadStore, Store>();
const lifetime = 30 * 60_000;
const maxImageData = 16 * 1024 * 1024;
const maxEntries = 64;

function discard(store: Store, key: string) {
  clearTimeout(store.get(key)?.expiry);
  store.delete(key);
}

function previews(uploads: KuloUploadStore) {
  const store = stores.get(uploads);
  if (store) {
    const now = Date.now();
    for (const [key, record] of store) if (record.at > now || now - record.at >= lifetime) discard(store, key);
  }
  return store;
}

function save(uploads: KuloUploadStore, key: string, record: Snapshot) {
  const store: Store = previews(uploads) ?? new Map();
  stores.set(uploads, store);
  discard(store, key);
  // Drop idle images too. A timer must not keep a closed Hub's cache alive.
  const owner = new WeakRef(store);
  const expiry = setTimeout(() => owner.deref()?.delete(key), Math.max(1, lifetime + record.at - Date.now())).unref();
  store.set(key, { ...record, expiry });
  const size = (s: Snapshot) => s.images.reduce((sum, i) => sum + i.data.length, 0);
  let total = 0;
  for (const s of store.values()) total += size(s);
  for (const [id, item] of store) {
    if (store.size <= maxEntries && total <= maxImageData) break;
    discard(store, id);
    total -= size(item);
  }
}

function identity(t: Ticket, source: "draft" | "asset", id: string) {
  const m = t.memberExecution, r = t.executionRoute;
  // A legitimate wait rebinds the parent epoch. The child run and intent
  // revision stay fixed. The live parent-child relationship is checked at read.
  return canonicalFingerprint({
    source, id, run: workerRunIdentity(t), renderer: ARTIFACT_PREVIEW_CAPABILITY,
    route: r?.kind, revision: r?.revision, parent: r?.kind === "assignment" ? r.parentId : undefined,
    author: m?.authorId, grant: m?.grantKey, origin: m?.sourceEntryId, principal: t.senderSource?.deviceId,
    workspace: t.workspaceEpoch, scratch: t.scratchDir, domain: t.executionDomain, readOnly: t.readOnly,
  });
}

function describe(v: ArtifactPreviewView, motion: boolean) {
  const facts = [v.width + "×" + v.height];
  if (v.contentWidth !== undefined) {
    facts.push("内容宽 " + v.contentWidth + "px");
    if (v.contentWidth > v.width) facts.push("横向溢出 " + (v.contentWidth - v.width) + "px");
  }
  if (motion) {
    if (v.frames !== undefined) facts.push(v.frames + " 帧");
    if (v.elapsedMs !== undefined) facts.push(Math.round(v.elapsedMs) + "ms");
    facts.push(v.changed === undefined ? "变化未核实" : v.changed ? "画面有变化" : "未观测到变化");
  }
  if (v.pausedAnimations) facts.push("暂停动画 " + v.pausedAnimations);
  if (v.pageErrors) facts.push("页面异常 " + v.pageErrors);
  if (v.blocked) facts.push("拦截 " + v.blocked);
  if (!v.image && !v.missing) facts.push("无截图");
  if (v.missing) facts.push(v.missing === "timeout" ? "预览超时" : v.missing === "motion_unavailable" ? "动态采样不可用"
    : v.missing === "image_too_large" ? "图像过大" : "部分未测");
  return facts.join("，");
}

/** Called only after Hub validates the Env result for this exact snapshot. */
export function rememberArtifactPreview(
  t: Ticket, args: ArtifactPreviewArgs, digest: string, result: ArtifactPreviewResult,
  uploads: KuloUploadStore, resolvedPath: string,
) {
  if (!t.executionRoute || !executionBindingValid(t) || t.status !== "running" || t.memberExecution?.previewOnly ||
      result.version !== 1 || !isHex64(digest) || !result.views.length ||
      (args.widths && (result.views.length !== args.widths.length || result.views.some((v, i) => v.width !== args.widths![i])))) return;
  save(uploads, identity(t, "draft", resolvedPath), {
    at: Date.now(), digest, summary: result.views.map(v => describe(v, !!args.motion)).join(" / ") + "。本次预览未测试交互。",
    images: result.views.flatMap(v => v.image ? [{ type: "image", mimeType: v.image.mimeType, data: v.image.data }] : []),
    imageWidths: result.views.filter(v => v.image).map(v => v.width),
  });
}

function ownedOriginal(uploads: KuloUploadStore, t: Ticket, file: ChatAttachment) {
  const loaded = uploads.getUpload(file.id), r = loaded?.record;
  const owner = "agent:" + t.workerConversationId;
  const allowed = new Set(["ticket:" + t.id, "conversation:" + t.workerConversationId, "conversation:" + t.originConversationId]);
  if (!r || r.ownerId !== owner || r.internalKind || r.internalOnly || t.inputAttachmentIds?.includes(file.id) ||
      !r.referenceScopes?.includes("ticket:" + t.id) || r.referenceScopes.some(ref => !allowed.has(ref)) ||
      r.size !== file.size || r.mimeType !== file.mimeType || r.name !== file.name || r.kind !== file.kind) return;
  return loaded;
}

/** Bind to the bytes actually staged, after possible bundling or renaming. */
export function stageArtifactPreview(t: Ticket, path: string, file: ChatAttachment, uploads: KuloUploadStore) {
  if (!t.executionRoute || t.status !== "running" || !isHtmlArtifact(file)) return;
  const store = previews(uploads);
  if (!store?.size) return;
  const draft = store.get(identity(t, "draft", path));
  if (!draft || draft.digest !== ownedOriginal(uploads, t, file)?.record.sha256) return;
  const key = identity(t, "asset", file.id);
  if (!store.has(key)) save(uploads, key, draft);
}

function reference(t: Ticket, id: string) {
  const v = t.verification!;
  return formatBoundEvidenceRef("preview", t.id, t.runEpoch, v.planRevision, v.deliverableRevision, id);
}

const evidenceRefs = (t: Ticket) => t.verification?.criteria.find(c => c.id === "deliverable_evidence")?.evidenceRefs;

/** Only the scoped reference survives a restart. Leave all verdicts untouched. */
export function bindArtifactPreviews(t: Ticket, uploads: KuloUploadStore) {
  if (!t.executionRoute || t.status !== "ready" || !t.latestReport?.attachments?.length) return;
  const store = previews(uploads), refs = evidenceRefs(t);
  if (!store?.size || !refs?.length || !isVerificationBoundToCurrentTicket(t)) return;
  const key = workerRelayKey(t);
  for (const file of t.latestReport.attachments) {
    const staged = store.get(identity(t, "asset", file.id));
    if (!staged || (staged.reportKey && staged.reportKey !== key)) continue;
    staged.reportKey = key;
    const ref = reference(t, file.id);
    if (!refs.includes(ref)) refs.push(ref);
  }
}

export type ArtifactObservation = { asset_id: string; summary: string };
const unavailable = "本版预览未核实。";

/** Use only inside an authorized report read. A receipt or hash alone can
 * never select an upload or grant access to its image. */
export function artifactObservation(
  scope: TicketReviewScope, t: Ticket, file: ChatAttachment, uploads: KuloUploadStore,
) {
  if (!isHtmlArtifact(file) || t.status !== "ready" || t.latestReport?.state !== "ready" ||
      !t.latestReport.attachments?.some(a => a.id === file.id) || !t.executionRoute ||
      !executionRouteCurrent(scope.state, t) || ticketResultReview(scope, t) ||
      !isVerificationBoundToCurrentTicket(t) || !evidenceRefs(t)?.includes(reference(t, file.id))) return;
  const key = workerRelayKey(t), route = t.executionRoute;
  if (route.kind === "assignment" && (route.receipt?.runEpoch !== t.runEpoch || route.receipt.key !== key)) return;
  const record = previews(uploads)?.get(identity(t, "asset", file.id));
  const gap = { summary: unavailable, images: [], imageWidths: [] };
  if (!record || record.reportKey !== key) return gap;
  try {
    assertMediaSourcePolicy(scope, { ticketId: t.id });
    const loaded = ownedOriginal(uploads, t, file);
    if (!loaded || loaded.record.sha256 !== record.digest) return gap;
    assertMediaSourcePolicy(scope, { projectId: loaded.record.sourceProjectId });
    if (sha256(uploads.readUploadBytes(loaded)) !== record.digest) return gap;
  } catch (error) {
    if (error instanceof ProjectError || error instanceof UploadError ||
        ["ENOENT", "EACCES", "EPERM", "ELOOP", "ENOTDIR", "EISDIR", "ESTALE"].includes(errCode(error))) return gap;
    throw error;
  }
  return { summary: record.summary, images: record.images, imageWidths: record.imageWidths };
}

/** The owner may reuse a child's observations only for accepted originals
 * actually selected into this particular delivery. Never replay child text. */
export async function reportArtifactPreviews(tx: Tx, source: Ticket, uploads: KuloUploadStore) {
  if (!source.executionRoute || source.status !== "ready" || !source.latestReport?.attachments?.some(isHtmlArtifact)) return;
  const scope = await ticketReviewScope(tx);
  const ticket = scope.state.tickets[source.id];
  if (!ticket?.executionRoute || ticket.status !== "ready" || workerRelayKey(ticket) !== workerRelayKey(source) ||
      !executionRouteCurrent(scope.state, ticket) || ticketResultReview(scope, ticket)) return;
  const files = ticket.latestReport!.attachments!.filter(isHtmlArtifact);
  const summaries: ArtifactObservation[] = [];
  function add(t: Ticket) {
    for (const file of files) {
      if (summaries.some(s => s.asset_id === file.id)) continue;
      const obs = artifactObservation(scope, t, file, uploads);
      if (obs) summaries.push({ asset_id: file.id, summary: obs.summary });
    }
  }
  add(ticket);
  if (ticket.executionRoute.kind === "own") {
    for (const child of currentAssignments(scope.state, ticket)) {
      const route = child.executionRoute;
      if (route?.kind !== "assignment" || route.accepted?.runEpoch !== child.runEpoch ||
          route.accepted.key !== route.receipt?.key || !isVerificationAcceptedForCurrentTicket(child) ||
          !child.latestReport?.attachments?.some(a => files.some(f => f.id === a.id)) ||
          !await isWorkerRelayOriginCurrent(tx, child)) continue;
      add(child);
    }
  }
  return summaries.length ? summaries : undefined;
}
