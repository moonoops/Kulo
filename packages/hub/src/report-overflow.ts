import type { OverflowReportAsset, WorkerExecutionPhase, WorkerInspectResult, WorkerReportRecord } from "@kulo/protocol";
import { cloneJson } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import type { KuloUploadStore } from "./uploads.js";

export const REPORT_DELIVERABLE_OVERFLOW_CHARS = 8_000;
export const REPORT_DELIVERABLE_PREVIEW_CHARS = 2_000;
export const REPORT_SUMMARY_MAX_CHARS = 4_000;
export const REPORT_QUESTION_MAX_CHARS = 2_000;
export const CARD_DELIVERABLE_MAX_CHARS = 2_000;
export const SUBAGENT_INLINE_MAX_CHARS = 8_000;
export const INSPECT_RESULT_MAX_UTF8_BYTES = 8_192;
export const ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST = new Set<string>(["read", "bash", "web_fetch"]);
export const ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS = 24_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS = 8_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS = 6_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES = 44 * 1024;
export const ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES = 1_600;
export const TOOL_OVERFLOW_MARKER_PREFIX = "[KULO_TOOL_OVERFLOW ";
export const TOOL_OVERFLOW_MARKER_RE = /\[KULO_TOOL_OVERFLOW\s+asset_id="([^"]+)"/i;

const TRUNC = " ...[truncated]";
const MD_LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
const EDIT_TOOL = /\b(write|edit|patch|apply_patch|multi_replace|create_file|write_file|delete_file)\b/i;
const EDIT_TEXT = /\b(write_file|edit_file|apply_patch|sed\s+-i)\b/i;
const VERIFY_TEXT = /\b(test|vitest|jest|pytest|lint|eslint|build|typecheck|tsc|cargo\s+test|go\s+test|pnpm\s+(?:test|build|typecheck|lint))\b/i;
const FILE_PATH = /(?:^|[\s"'`(])((?:\/[^\s"'`),;:]+)|(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12}))/g;

const clampText = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, Math.max(0, max - TRUNC.length))}${TRUNC}`);
const clip = (v: string, max: number) => (v.length <= max ? v : max <= 3 ? v.slice(0, max) : `${v.slice(0, max - 3)}...`);
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
export const containsToolOverflowMarker = (t: string) => t.includes(TOOL_OVERFLOW_MARKER_PREFIX) || TOOL_OVERFLOW_MARKER_RE.test(t);
const isSurrogateSplit = (t: string, i: number) =>
  i > 0 && i < t.length && t.charCodeAt(i - 1) >= 0xd800 && t.charCodeAt(i - 1) <= 0xdbff && t.charCodeAt(i) >= 0xdc00 && t.charCodeAt(i) <= 0xdfff;

export function sliceHeadTail(text: string, headChars: number, tailChars: number) {
  const end = Math.min(headChars, text.length);
  const head = text.slice(0, isSurrogateSplit(text, end) ? end - 1 : end);
  if (head.length >= text.length || tailChars <= 0) return { head, tail: "" };
  const start = Math.max(head.length, text.length - tailChars);
  return { head, tail: text.slice(isSurrogateSplit(text, start) ? start + 1 : start) };
}

export function shouldSpillText(text: string, threshold: number, maxBytes = ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES, maxLines = ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES) {
  if (text.length > threshold || Buffer.byteLength(text, "utf8") > maxBytes) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10 && ++lines > maxLines) return true;
  return false;
}

export function persistOverflowSpill(i: {
  uploads: KuloUploadStore; name: string; mimeType: string; text: string;
  ownerId: string; idempotencyKey: string; bindScopes: readonly string[]; internalKind?: "tool-overflow";
}) {
  const saved = i.uploads.saveUpload(compact({
    name: i.name, mimeType: i.mimeType, bytes: Buffer.from(i.text, "utf8"),
    ownerId: i.ownerId, idempotencyKey: i.idempotencyKey, internalOnly: true as const, internalKind: i.internalKind,
  }));
  for (const s of i.bindScopes) i.uploads.bindAttachments([saved], s, i.ownerId);
  const loaded = i.uploads.getUpload(saved.id);
  return { id: saved.id, name: saved.name, size: saved.size, persistedText: loaded ? i.uploads.readUploadBytes(loaded).toString("utf8") : i.text };
}

export function extractMarkdownSourceLinks(text: string) {
  const seen = new Set<string>();
  const links: Array<{ title: string; url: string }> = [];
  for (const m of text.matchAll(MD_LINK)) {
    const title = m[1]?.trim();
    const url = m[2]?.trim();
    if (!title || !url || seen.has(url)) continue;
    seen.add(url);
    links.push({ title, url });
    if (links.length >= 25) break;
  }
  return links;
}

export const clampReportBounds = (r: WorkerReportRecord): WorkerReportRecord => ({
  ...r, summary: clampText(r.summary, REPORT_SUMMARY_MAX_CHARS),
  ...(r.question !== undefined ? { question: clampText(r.question, REPORT_QUESTION_MAX_CHARS) } : {}),
});

export function spillOversizedReport(o: {
  uploads?: KuloUploadStore; ticketId: string; runEpoch: number; version: number | string;
  ownerConversationId: number; originConversationId?: number; report: WorkerReportRecord;
}): WorkerReportRecord {
  const bounded = clampReportBounds(o.report);
  const full = bounded.deliverable;
  if (!full || full.length <= REPORT_DELIVERABLE_OVERFLOW_CHARS) return bounded;
  let head = full.slice(0, REPORT_DELIVERABLE_PREVIEW_CHARS);
  const nl = head.lastIndexOf("\n");
  if (nl > REPORT_DELIVERABLE_PREVIEW_CHARS - 200) head = head.slice(0, nl);
  const missing = extractMarkdownSourceLinks(full).filter((l) => !head.includes(l.url));
  const sources = missing.length ? `\n\nPreserved Sources:\n${missing.slice(0, 15).map((l) => `- [${l.title}](${l.url})`).join("\n")}` : "";
  if (!o.uploads) return { ...bounded, deliverable: `${head}\n\n[Deliverable truncated to ${head.length} of ${full.length} chars]${sources}` };
  const safeT = o.ticketId.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeV = String(o.version).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
  const bindScopes = [`ticket:${o.ticketId}`, `conversation:${o.ownerConversationId}`];
  if (o.originConversationId !== undefined) bindScopes.push(`conversation:${o.originConversationId}`);
  const saved = persistOverflowSpill({
    uploads: o.uploads, name: `overflow-report-${safeT}-e${o.runEpoch}-v${safeV}.md`, mimeType: "text/markdown", text: full,
    ownerId: `agent:${o.ownerConversationId}`, idempotencyKey: `spillover:${o.ticketId}:${o.runEpoch}:${o.version}`, bindScopes,
  });
  const overflowAsset: OverflowReportAsset = { id: saved.id, name: saved.name, size: saved.size, totalChars: full.length };
  return {
    ...bounded, overflowAsset,
    deliverable: `${head}\n\n[Deliverable truncated to ${head.length} of ${full.length} chars; full text stored in internal overflowAsset "${saved.id}" (${saved.name}). Inspect via kulo_inspect_asset(asset_id="${saved.id}", offset=..., limit=...).]${sources}`,
  };
}

export function clampTicketCardReport(r: WorkerReportRecord | undefined) {
  if (!r) return undefined;
  const b = clampReportBounds(r);
  return !b.deliverable || b.deliverable.length <= CARD_DELIVERABLE_MAX_CHARS ? b : { ...b, deliverable: clampText(b.deliverable, CARD_DELIVERABLE_MAX_CHARS) };
}

export function inferBuiltInWorkerPhaseAndFiles(o: {
  activeTools: ReadonlyArray<{ name: string; status: string; outputTail?: string }>;
  recentEntries: ReadonlyArray<{ kind: string; summary: string }>; streamingPreview?: string; workspaceDir?: string;
}): { phase: WorkerExecutionPhase; touchedFiles?: string[] } {
  const isEdit = (n: string, t = "") => EDIT_TOOL.test(n) || EDIT_TEXT.test(t);
  let phase: WorkerExecutionPhase = "starting";
  if (o.activeTools.length) {
    phase = o.activeTools.some((t) => isEdit(t.name, t.outputTail)) ? "editing"
      : o.activeTools.some((t) => VERIFY_TEXT.test(`${t.name} ${t.outputTail ?? ""}`)) ? "verifying" : "investigating";
  } else if (o.streamingPreview) phase = "responding";
  else if (o.recentEntries.length) {
    const last = o.recentEntries.at(-1)!;
    phase = last.kind === "assistant" ? "responding"
      : (last.kind === "tool_call" || last.kind === "tool_result")
        ? (VERIFY_TEXT.test(last.summary) ? "verifying" : isEdit("", last.summary) ? "editing" : "investigating")
        : "investigating";
  }
  const touched = new Set<string>();
  const ws = o.workspaceDir?.replace(/\\/g, "/").replace(/\/+$/, "");
  const scan = (text: string) => {
    for (const m of text.matchAll(FILE_PATH)) {
      const raw = m[1]?.trim();
      if (!raw || raw.includes("://") || raw.startsWith("//")) continue;
      let c = raw.replace(/[.,;:]+$/, "");
      if (ws && c.startsWith(`${ws}/`)) c = c.slice(ws.length + 1);
      else if (c.startsWith("/")) continue;
      if (!c || c.length > 240 || c.startsWith("..") || c.startsWith(".git/")) continue;
      if (!touched.has(c)) {
        touched.add(c);
        if (touched.size >= 25) return;
      }
    }
  };
  for (const e of o.recentEntries) if (e.kind === "tool_call" || e.kind === "tool_result") scan(e.summary);
  for (const t of o.activeTools) if (t.outputTail) scan(t.outputTail);
  return touched.size ? { phase, touchedFiles: [...touched] } : { phase };
}

export function boundInspectResult(result: WorkerInspectResult, maxBytes = INSPECT_RESULT_MAX_UTF8_BYTES): WorkerInspectResult {
  if (jsonBytes(result) <= maxBytes) return result;
  const out = cloneJson(result);
  out.truncated = true;
  const fits = () => jsonBytes(out) <= maxBytes;
  const shrink = (sum: number, q: number, att: number, tf: number, fail: number) => {
    if (out.latestReport) {
      out.latestReport.summary = clip(out.latestReport.summary, sum);
      if (out.latestReport.question) out.latestReport.question = clip(out.latestReport.question, q);
      if (!att) delete out.latestReport.attachments;
      else if (out.latestReport.attachments && out.latestReport.attachments.length > att) out.latestReport.attachments = out.latestReport.attachments.slice(0, att);
    }
    if (out.touchedFiles && out.touchedFiles.length > tf) out.touchedFiles = out.touchedFiles.slice(-tf);
    if (out.runFailure?.detail) out.runFailure.detail = clip(out.runFailure.detail, fail);
  };
  for (const step of [
    () => { if (out.latestReport?.deliverable) out.latestReport.deliverable = clip(out.latestReport.deliverable, 400); },
    () => { if (out.thinkingPreview) out.thinkingPreview = clip(out.thinkingPreview, 160); },
    () => { if (out.streamingPreview) out.streamingPreview = clip(out.streamingPreview, 400); },
    () => { for (const t of out.activeTools) if (t.outputTail) t.outputTail = clip(t.outputTail, 120); },
    () => { for (const e of out.recentEntries) e.summary = clip(e.summary, 240); },
    () => { while (out.recentEntries.length && !fits()) out.recentEntries.shift(); },
    () => {
      delete out.thinkingPreview;
      delete out.streamingPreview;
      for (const t of out.activeTools) delete t.outputTail;
      if (out.latestReport?.deliverable) delete out.latestReport.deliverable;
    },
    () => {
      shrink(400, 300, 4, 10, 400);
      for (const p of out.external?.permissions ?? []) {
        p.title = clip(p.title, 200);
        p.choices = p.choices.slice(0, 6).map((c) => ({ id: c.id, label: clip(c.label, 80) }));
      }
    },
    () => {
      out.activeTools = out.activeTools.slice(0, 5);
      for (const t of out.activeTools) t.name = clip(t.name, 80);
      shrink(180, 160, 0, 5, 180);
      if (out.touchedFiles) out.touchedFiles = out.touchedFiles.map((p) => clip(p, 80));
      if (out.external?.permissions && out.external.permissions.length > 3) out.external.permissions = out.external.permissions.slice(0, 3);
    },
  ]) {
    step();
    if (fits()) return out;
  }
  return out;
}
