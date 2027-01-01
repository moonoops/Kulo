import {
  BROWSER_BATCH_DEFAULT_WAIT_MS, browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs,
  invalidatesBrowserRefs as isBarrier, type BrowserBatchStep, type BrowserSnapshotMode,
  type ComputerUseRequest, type ComputerUseResult,
} from "@kulo/protocol";
import { AgentCliError } from "./agent-cli.js";
import { runReadAllIsolated } from "./browser-read-all.js";
import { asRecord, defined, extractNativeError } from "./computer-browser-host.js";

export const AUTO_SNAPSHOT_MAX_CHARS = 14_000, AUTO_SNAPSHOT_MIN_REMAINING_MS = 8_000, AUTO_SNAPSHOT_MAX_TIMEOUT_MS = 10_000;
const NAV_SETTLE_MAX_MS = 2_500, NAV_RETRY_DELAY_MS = 350;
const isRead = (a: string) => a === "get-url" || a === "get-text" || a === "read_all";
const READ_ALL_ERRS: Record<string, [string, string]> = {
  invalidCursor: ["INVALID_CURSOR", "Page or selection changed. Restart read_all."],
  rowTooLarge: ["ROW_TOO_LARGE", "Row exceeds byte budget. Use fewer fields."],
  rootNotFound: ["REF_STALE", "rootRef element is no longer on the page."],
  unavailable: ["PAGE_UNAVAILABLE", "Document body is unavailable."],
};

export type BrowserRefMeta = { role?: string; name?: string };
export type StepReply = { success: boolean; data?: unknown; error?: { code: string; message: string } };
type BatchReq = Extract<ComputerUseRequest, { tool: "browser"; action: "batch" }>;
type SessionReq = Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>;
export const normalizeBrowserRef = (ref: string): string => ref.replace(/^@/, "");
export const atRef = (ref: string): string => "@" + normalizeBrowserRef(ref);
export function extractBrowserRefMeta(value: unknown): Map<string, BrowserRefMeta> {
  const out = new Map<string, BrowserRefMeta>(), map = asRecord(asRecord(value)?.refs);
  if (map) for (const [k, v] of Object.entries(map)) {
    if (!/^@?e[0-9]+$/.test(k)) continue;
    const r = asRecord(v);
    out.set(normalizeBrowserRef(k), defined({ role: typeof r?.role === "string" ? r.role : undefined, name: typeof r?.name === "string" ? r.name : undefined }));
  }
  return out;
}
export const extractBrowserRefs = (value: unknown): Set<string> => new Set(extractBrowserRefMeta(value).keys());

const trunc = (text: string, max: number): [string, boolean] => {
  if (text.length <= max) return [text, false];
  const s = text.slice(0, max), nl = s.lastIndexOf("\n");
  return [nl >= max - 500 && nl > 0 ? s.slice(0, nl) : s, true];
};
const truncField = (rec: Record<string, unknown>, key: string, max: number) => {
  if (typeof rec[key] !== "string") return rec;
  const [text, truncated] = trunc(rec[key], max);
  return { ...rec, [key]: text, ...(truncated ? { truncated: true } : {}) };
};

export function compactBrowserSnapshotData(raw: unknown, opts?: { maxSnapshotChars?: number; stripLifecycle?: boolean }): unknown {
  const d = asRecord(raw);
  if (!d) return raw;
  const { refs: _r, removedRefs: _rm, ...rest } = d;
  if (opts?.stripLifecycle) delete rest.lifecycle;
  return opts?.maxSnapshotChars !== undefined ? truncField(rest, "snapshot", opts.maxSnapshotChars) : rest;
}

export function collectInputSecrets(texts: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const add = (v: string) => { if (v) { seen.add(v); const e = JSON.stringify(v).slice(1, -1); if (e) seen.add(e); } };
  for (const raw of texts) if (raw) { add(raw); const t = raw.replace(/[\r\n]+$/g, ""); if (t !== raw) add(t); }
  return [...seen].sort((a, b) => b.length - a.length);
}
export const scrubSecretsInString = (text: string, secrets: readonly string[]): string =>
  secrets.reduce((out, s) => (s && out.includes(s) ? out.split(s).join("[input omitted]") : out), text);
export function scrubSecretsDeep(value: unknown, secrets: readonly string[]): unknown {
  if (!secrets.length) return value;
  if (typeof value === "string") return scrubSecretsInString(value, secrets);
  if (Array.isArray(value)) return value.map((v) => scrubSecretsDeep(v, secrets));
  const rec = asRecord(value);
  return rec ? Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, scrubSecretsDeep(v, secrets)])) : value;
}

export const isStaleRefError = (code: string, message: string): boolean =>
  code === "REF_STALE" || code === "REF_NOT_AUTHORIZED" || code === "UNKNOWN_REF"
  || /\b(?:unknown ref|no longer loaded|stale|detached|element not found|no node found|ref @?e\d+)\b/i.test(message);

export const isTransientNavigationError = (code: string, message: string): boolean =>
  code === "NAVIGATING" || code === "CONTEXT_DESTROYED"
  || /execution context was destroyed|document changed while the snapshot|cannot find context|inspected target navigated|frame was detached|target closed/i.test(message);

export function stepToAgentBrowserCmd(step: BrowserBatchStep): string[] {
  switch (step.action) {
    case "snapshot": return ["snapshot", step.mode === "compact" ? "-c" : "-i"];
    case "click": return ["click", atRef(step.ref)];
    case "fill": case "set-value": return ["fill", atRef(step.ref), "--", step.text];
    case "type": return ["type", atRef(step.ref), "--", step.text];
    case "press": return ["press", "--", step.key];
    case "select": return ["select", atRef(step.ref), "--", ...step.values];
    case "hover": return ["hover", atRef(step.ref)];
    case "scroll": return ["scroll", step.direction, String(step.amount ?? 500)];
    case "wait": return step.ref ? ["wait", atRef(step.ref)] : ["wait", "--text", step.text!];
    case "back": case "forward": return [step.action];
    case "get-url": return ["get", "url"];
    case "get-text": return ["get", "text", "body"];
    case "read_all": throw new Error("read_all uses isolated driver");
  }
}

export function validateBrowserBatchRefs(
  steps: readonly BrowserBatchStep[], refs: ReadonlyMap<string, BrowserRefMeta>,
): { ok: true } | { ok: false; code: "REF_NOT_AUTHORIZED" | "REF_STALE"; message: string; index: number } {
  let barrier: number | undefined;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!, ref = "ref" in s ? s.ref : "rootRef" in s ? s.rootRef : undefined;
    if (ref !== undefined) {
      if (barrier !== undefined) return {
        ok: false, code: "REF_NOT_AUTHORIZED", index: i,
        message: `steps[${barrier}] (${steps[barrier]!.action}) would expire the ref in steps[${i}]. No steps ran. End the batch after that action and use refs from a fresh snapshot in a new call.`,
      };
      if (!refs.has(normalizeBrowserRef(ref))) return {
        ok: false, code: "REF_STALE", index: i,
        message: `steps[${i}] uses a stale ref outside the current snapshot. Review the fresh snapshot and retry.`,
      };
    }
    if (barrier === undefined && isBarrier(s)) barrier = i;
  }
  return { ok: true };
}

export const cleanSnapshot = (raw: unknown, secrets: readonly string[]): unknown =>
  scrubSecretsDeep(compactBrowserSnapshotData(raw, { maxSnapshotChars: AUTO_SNAPSHOT_MAX_CHARS, stripLifecycle: true }), secrets);

export const mergeSnapshotData = (mainData: unknown, rawSnap: unknown, secrets: readonly string[]): Record<string, unknown> => {
  const base = { ...(asRecord(mainData) ?? {}) };
  delete base.observationRequired;
  const snap = asRecord(cleanSnapshot(rawSnap, secrets));
  if (!snap) return base;
  return { ...snap, ...base, ...defined({ snapshot: typeof snap.snapshot === "string" ? snap.snapshot : undefined, truncated: snap.truncated === true ? true : undefined, origin: typeof snap.origin === "string" ? snap.origin : undefined }) };
};

const snapErr = (mainData: unknown, err: string, secrets: readonly string[]): Record<string, unknown> =>
  ({ ...(asRecord(mainData) ?? {}), observationRequired: true, snapshotError: scrubSecretsInString(err, secrets).slice(0, 500) });

const sleepAbortable = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal.aborted) return resolve();
  const done = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal.removeEventListener("abort", done); resolve(); }, ms).unref();
  signal.addEventListener("abort", done, { once: true });
});

export function needsNavigationSettle(req: SessionReq): boolean {
  if (req.action === "click" || req.action === "click_xy") return true;
  if (req.action === "press") return isBarrier({ action: "press", key: req.key });
  const last = req.action === "batch" ? req.steps.at(-1) : undefined;
  return Boolean(last && (last.action === "click" || (last.action === "press" && isBarrier(last))));
}

export async function runSecondaryAutoSnapshot(ctx: {
  request: SessionReq; mainData: unknown; deadlineAt: number; active: () => boolean; signal: AbortSignal;
  waitForNavSettle?: (ms: number) => Promise<void>;
  runSnapshot: (mode: BrowserSnapshotMode | undefined, ms: number) => Promise<{ data?: unknown; failure?: ComputerUseResult }>;
  onRefs: (refs: Map<string, BrowserRefMeta>) => void;
}): Promise<Record<string, unknown>> {
  const base = asRecord(ctx.mainData) ?? {};
  if (!browserRequestWantsAutoSnapshot(ctx.request)) return base;
  const secrets = ctx.request.action === "batch"
    ? collectInputSecrets(ctx.request.steps.map((s) => (s.action === "fill" || s.action === "type" || s.action === "set-value" ? s.text : undefined)))
    : ctx.request.action === "fill" || ctx.request.action === "type" || ctx.request.action === "set-value" ? collectInputSecrets([ctx.request.text]) : [];
  if (!ctx.active() || ctx.signal.aborted) return snapErr(base, "Auto-snapshot skipped: cancelled", secrets);
  if (ctx.waitForNavSettle && needsNavigationSettle(ctx.request)) {
    const settleMs = Math.min(NAV_SETTLE_MAX_MS, ctx.deadlineAt - Date.now() - AUTO_SNAPSHOT_MIN_REMAINING_MS);
    if (settleMs >= 300) { try { await ctx.waitForNavSettle(settleMs); } catch { /* best effort */ } }
  }
  const mode = "snapshotMode" in ctx.request ? ctx.request.snapshotMode : undefined;
  let lastMsg = "Auto-snapshot failed";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!ctx.active() || ctx.signal.aborted) return snapErr(base, "Auto-snapshot skipped: cancelled", secrets);
    const rem = ctx.deadlineAt - Date.now();
    if (rem < (attempt === 0 ? AUTO_SNAPSHOT_MIN_REMAINING_MS : 2_000)) return snapErr(base, attempt === 0 ? "Auto-snapshot skipped: timeout budget" : lastMsg, secrets);
    try {
      const s = await ctx.runSnapshot(mode, Math.min(AUTO_SNAPSHOT_MAX_TIMEOUT_MS, rem));
      if (!s.failure) { ctx.onRefs(extractBrowserRefMeta(s.data)); return mergeSnapshotData(base, s.data, secrets); }
      const code = s.failure.error?.code ?? "", msg = (lastMsg = s.failure.error?.message ?? "Auto-snapshot failed");
      if (attempt === 0 && isTransientNavigationError(code, msg)) { await sleepAbortable(NAV_RETRY_DELAY_MS, ctx.signal); continue; }
      return snapErr(base, msg, secrets);
    } catch (e) {
      const msg = (lastMsg = e instanceof Error ? e.message : "Auto-snapshot failed");
      if (attempt === 0 && isTransientNavigationError(e instanceof AgentCliError ? e.code : "", msg)) { await sleepAbortable(NAV_RETRY_DELAY_MS, ctx.signal); continue; }
      return snapErr(base, msg, secrets);
    }
  }
  return snapErr(base, lastMsg, secrets);
}

export interface NativeStepRunner {
  world: string; signal: AbortSignal; active: () => boolean; refs: ReadonlyMap<string, BrowserRefMeta>;
  runCli: (cmd: string[], opts?: { input?: string; timeoutMs?: number; signal?: AbortSignal; envOverride?: Record<string, string> }) => Promise<unknown>;
}

export async function runNativeBrowserStep(
  step: BrowserBatchStep, ctx: NativeStepRunner, timeoutMs: number, readAllBudget = 30 * 1024, stepSignal?: AbortSignal,
): Promise<StepReply> {
  const sig = stepSignal ? AbortSignal.any([ctx.signal, stepSignal]) : ctx.signal;
  if (step.action === "read_all") {
    let rootHint: { box: { x: number; y: number; width: number; height: number }; role?: string; name?: string } | undefined;
    if (step.rootRef) {
      const rawBox = asRecord(await ctx.runCli(["get", "box", atRef(step.rootRef)], { timeoutMs: Math.min(timeoutMs, 10_000), signal: sig }));
      if (rawBox?.success !== true) return { success: false, error: extractNativeError(rawBox ?? {}) };
      const b = asRecord(rawBox.data);
      if (typeof b?.x !== "number" || typeof b?.y !== "number" || typeof b?.width !== "number" || typeof b?.height !== "number") {
        return { success: false, error: { code: "REF_STALE", message: "Could not locate rootRef on page." } };
      }
      rootHint = { box: { x: b.x, y: b.y, width: b.width, height: b.height }, ...ctx.refs.get(normalizeBrowserRef(step.rootRef)) };
    }
    try {
      const data = await runReadAllIsolated({ op: step, world: ctx.world, signal: sig, budget: readAllBudget, active: ctx.active, rootHint, run: (args, input) => ctx.runCli(args, { input, timeoutMs, signal: sig }) });
      for (const [k, [code, message]] of Object.entries(READ_ALL_ERRS)) if (data[k]) return { success: false, error: { code, message } };
      return { success: true, data };
    } catch (e) {
      if (e instanceof AgentCliError) throw e;
      return { success: false, error: { code: "READ_ALL_FAILED", message: e instanceof Error ? e.message : "read_all failed" } };
    }
  }
  const waitMs = step.action === "wait" ? (step.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS) : undefined;
  const raw = await ctx.runCli(["batch", "--omit-command", "--bail"], {
    input: JSON.stringify([stepToAgentBrowserCmd(step)]),
    timeoutMs: waitMs !== undefined ? Math.min(timeoutMs, waitMs + 3_000) : timeoutMs,
    signal: sig, ...(waitMs !== undefined ? { envOverride: { AGENT_BROWSER_DEFAULT_TIMEOUT: String(waitMs) } } : {}),
  });
  const row = Array.isArray(raw) ? asRecord(raw[0]) : undefined;
  if (Array.isArray(raw)) {
    if (!row || typeof row.success !== "boolean") throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid batch response");
    return row.success ? { success: true, data: row.result } : { success: false, error: extractNativeError(row) };
  }
  const obj = asRecord(raw);
  if (obj && typeof obj.success === "boolean") return obj.success ? { success: true, data: obj.data } : { success: false, error: extractNativeError(obj) };
  throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid native browser response");
}

export async function executeBrowserBatch(ctx: {
  request: BatchReq; sessionRefs: Map<string, BrowserRefMeta>; platform: string; signal: AbortSignal; active: () => boolean;
  hasUserInterrupted: () => boolean; onWaitAbortSignal: () => { signal: AbortSignal; cleanup: () => void };
  waitForNavSettle?: (ms: number) => Promise<void>;
  runStep: (step: BrowserBatchStep, ms: number, readAllBudget: number, stepSignal?: AbortSignal) => Promise<StepReply>;
  takeFreshSnapshot: (mode: BrowserSnapshotMode | undefined, ms: number) => Promise<{ data?: unknown; failure?: ComputerUseResult }>;
  onLifecycle?: (lc: Record<string, unknown> | undefined) => Promise<Record<string, unknown> | undefined>;
}): Promise<ComputerUseResult> {
  const { request: req, sessionRefs: refs, platform } = ctx;
  const base = { tool: "browser" as const, action: "batch" as const, sessionId: req.sessionId, platform };
  const secrets = collectInputSecrets(req.steps.map((s) => (s.action === "fill" || s.action === "type" || s.action === "set-value" ? s.text : undefined)));
  const deadlineAt = Date.now() + computerUseEnvDeadlineMs(req);
  const refreshSnap = async () => {
    const snap = await ctx.takeFreshSnapshot(req.snapshotMode, Math.min(AUTO_SNAPSHOT_MAX_TIMEOUT_MS, Math.max(2_000, deadlineAt - Date.now()))).catch(() => ({}));
    const fresh = !("failure" in snap && snap.failure) && "data" in snap ? snap.data : undefined;
    if (fresh) { refs.clear(); for (const [k, v] of extractBrowserRefMeta(fresh)) refs.set(k, v); }
    return fresh ? asRecord(cleanSnapshot(fresh, secrets)) : undefined;
  };
  const chk = validateBrowserBatchRefs(req.steps, refs);
  if (!chk.ok) {
    const snapObj = chk.code === "REF_STALE" ? await refreshSnap() : undefined;
    return { ...base, ok: false, error: { code: chk.code, message: chk.message }, data: { steps: [], failedStepIndex: chk.index, failedAction: req.steps[chk.index]!.action, ...(snapObj ?? {}) } };
  }
  const readAllBudget = Math.floor(30 * 1024 / Math.max(1, req.steps.filter((s) => s.action === "read_all").length));
  const mutates = req.steps.some((s) => !isRead(s.action)), done: Array<Record<string, unknown>> = [];
  let latestRefs: Map<string, BrowserRefMeta> | undefined, reset: Record<string, unknown> | undefined;
  const interruptReply = async (): Promise<ComputerUseResult> => {
    refs.clear();
    const snapObj = (await refreshSnap()) ?? { observationRequired: true };
    return { ...base, ok: true, interruptedByUser: true, completedSteps: done.length, data: { steps: done, interruptedByUser: true, completedSteps: done.length, ...snapObj } };
  };
  for (let i = 0; i < req.steps.length; i++) {
    if (ctx.hasUserInterrupted()) return interruptReply();
    const step = req.steps[i]!, waitHook = step.action === "wait" ? ctx.onWaitAbortSignal() : undefined;
    let res: StepReply;
    try { res = await ctx.runStep(step, Math.max(1_000, deadlineAt - Date.now()), readAllBudget, waitHook?.signal); }
    catch (e) { waitHook?.cleanup(); if (ctx.hasUserInterrupted()) return interruptReply(); throw e instanceof AgentCliError ? new AgentCliError(e.code, scrubSecretsInString(e.message, secrets)) : e; }
    waitHook?.cleanup();
    if (!ctx.active()) throw new AgentCliError("CLI_ABORTED", "Operation cancelled");
    if (!res.success) {
      if (ctx.hasUserInterrupted()) return interruptReply();
      const err = res.error ?? { code: "NATIVE_OPERATION_FAILED", message: "Step failed" }, msg = scrubSecretsInString(err.message, secrets);
      refs.clear();
      const stale = isStaleRefError(err.code, err.message), snapObj = stale ? await refreshSnap() : undefined;
      return { ...base, ok: false, data: { steps: done, failedStepIndex: i, failedAction: step.action, ...(snapObj ?? {}) }, error: { code: stale ? "REF_STALE" : err.code, message: `Step ${i} (${step.action}) failed: ${msg}`.slice(0, 2000) } };
    }
    if (!reset && ctx.onLifecycle) { const lc = asRecord(asRecord(res.data)?.lifecycle); if (lc) reset = await ctx.onLifecycle(lc); }
    if (step.action === "snapshot") { latestRefs = extractBrowserRefMeta(res.data); done.push({ index: i, action: step.action, ok: true, data: cleanSnapshot(res.data, secrets) }); continue; }
    if (!isRead(step.action)) latestRefs = undefined;
    let data: unknown;
    if (step.action === "read_all") {
      const page = asRecord(compactBrowserSnapshotData(res.data, { stripLifecycle: true }));
      if (!page || !Array.isArray(page.rows)) throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid read_all result");
      data = !secrets.length ? page : { ...page, rows: page.rows.map((r) => Object.fromEntries(Object.entries(asRecord(r) ?? {}).map(([k, v]) => [k, typeof v === "string" && secrets.some((s) => v.includes(s)) ? "" : v]))) };
    } else if (step.action === "get-url") data = scrubSecretsDeep(res.data, secrets);
    else if (step.action === "get-text") {
      const s = scrubSecretsDeep(res.data, secrets);
      data = typeof s === "string" ? (([t, tr]) => tr ? { text: t, truncated: true } : t)(trunc(s, AUTO_SNAPSHOT_MAX_CHARS)) : asRecord(s) ? truncField(asRecord(s)!, "text", AUTO_SNAPSHOT_MAX_CHARS) : s;
    }
    done.push({ index: i, action: step.action, ok: true, ...defined({ data }) });
  }
  if (ctx.hasUserInterrupted()) return interruptReply();
  if (reset || mutates) refs.clear();
  if (!reset && latestRefs) for (const [k, v] of latestRefs) refs.set(k, v);
  const trailSnap = browserRequestWantsAutoSnapshot(req) && !reset
    ? await runSecondaryAutoSnapshot({ request: req, mainData: {}, deadlineAt, active: ctx.active, signal: ctx.signal, waitForNavSettle: ctx.waitForNavSettle, runSnapshot: (m, ms) => ctx.takeFreshSnapshot(m, ms), onRefs: (r) => { refs.clear(); for (const [k, v] of r) refs.set(k, v); } }) : {};
  return {
    ...base, ok: true,
    ...defined({ observationRequired: trailSnap.observationRequired ? true : undefined, snapshotError: typeof trailSnap.snapshotError === "string" ? trailSnap.snapshotError : undefined, sessionReset: reset ? true : undefined }),
    data: { steps: done, ...trailSnap, ...defined({ sessionReset: reset }) },
  };
}
