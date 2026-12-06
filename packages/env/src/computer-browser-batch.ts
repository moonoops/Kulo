import {
  BROWSER_BATCH_DEFAULT_WAIT_MS, browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs, computerUseRpcTimeoutMs,
  hasBrowserV2Capability, isComputerUseRequest, type BrowserBatchStep, type BrowserSnapshotMode,
  type ComputerUseRequest, type ComputerUseResult, type EnvNodeDescriptor, type ExecutionTrustMode,
} from "@kulo/protocol";
import { AgentCliError } from "./agent-cli.js";
import { scopeComputerUseForTarget } from "./bridge-execution-env.js";
import { asRecord, check, defined, extractNativeError, SUPPORTED_PLATFORMS } from "./computer-browser-host.js";

export const AUTO_SNAPSHOT_MAX_CHARS = 14_000;
export const AUTO_SNAPSHOT_MIN_REMAINING_MS = 8_000;
export const AUTO_SNAPSHOT_MAX_TIMEOUT_MS = 10_000;

type BatchReq = Extract<ComputerUseRequest, { tool: "browser"; action: "batch" }>;
type SessionReq = Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>;
const LEGACY_SNAP = new Set(["open", "click", "scroll", "back", "forward", "fill", "type"]);
const isRead = (a: string) => a === "get-url" || a === "get-text";

export const normalizeBrowserRef = (ref: string): string => ref.replace(/^@/, "");
export const browserSnapshotCliArgs = (mode?: BrowserSnapshotMode): string[] =>
  mode === "compact" ? ["snapshot", "-c"] : ["snapshot", "-i", "-c"];

export function extractBrowserRefs(value: unknown): Set<string> {
  const refs = new Set<string>(), map = asRecord(asRecord(value)?.refs);
  if (map) for (const k of Object.keys(map)) if (/^@?e[0-9]+$/.test(k)) refs.add(normalizeBrowserRef(k));
  return refs;
}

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
  const { refs: _r, ...rest } = d;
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

const isBarrier = (s: BrowserBatchStep) =>
  s.action === "click" || s.action === "scroll" || s.action === "back" || s.action === "forward"
  || (s.action === "type" && /[\r\n]/.test(s.text));

export function validateBrowserBatchRefs(
  steps: readonly BrowserBatchStep[], refs: ReadonlySet<string>,
): { ok: true } | { ok: false; code: "REF_NOT_AUTHORIZED"; message: string } {
  let barrier = false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if ("ref" in s && s.ref !== undefined) {
      if (barrier) return { ok: false, code: "REF_NOT_AUTHORIZED", message: `Step ${i} (${s.action}) cannot use ${s.ref} after barrier` };
      if (!refs.has(normalizeBrowserRef(s.ref))) return { ok: false, code: "REF_NOT_AUTHORIZED", message: "Take a fresh snapshot first" };
    }
    if (isBarrier(s)) barrier = true;
  }
  return { ok: true };
}

export function browserBatchStepToCliCommand(step: BrowserBatchStep): string[] {
  const ref = () => `@${normalizeBrowserRef((step as { ref: string }).ref)}`;
  switch (step.action) {
    case "click": return ["click", ref()];
    case "fill": case "type": return [step.action, ref(), "--", step.text];
    case "scroll": return ["scroll", step.direction, String(step.amount ?? 500)];
    case "wait": return ["wait", ...(step.ref !== undefined ? [ref()] : ["--text", step.text!]), "--timeout", String(step.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS)];
    case "back": case "forward": return [step.action];
    case "snapshot": return browserSnapshotCliArgs(step.mode);
    case "get-url": return ["get", "url"];
    case "get-text": return ["get", "text", "body"];
  }
}

const cleanSnap = (raw: unknown, secrets: readonly string[]) =>
  scrubSecretsDeep(compactBrowserSnapshotData(raw, { maxSnapshotChars: AUTO_SNAPSHOT_MAX_CHARS, stripLifecycle: true }), secrets);

const mergeSnap = (mainData: unknown, rawSnap: unknown, secrets: readonly string[]): Record<string, unknown> => {
  const base = { ...(asRecord(mainData) ?? {}) };
  delete base.observationRequired;
  const snap = asRecord(cleanSnap(rawSnap, secrets));
  if (!snap) return base;
  return {
    ...snap, ...base,
    ...defined({
      snapshot: typeof snap.snapshot === "string" ? snap.snapshot : undefined,
      truncated: snap.truncated === true ? true : undefined,
      origin: typeof snap.origin === "string" ? snap.origin : undefined,
    }),
  };
};

const snapErr = (mainData: unknown, err: string, secrets: readonly string[]): Record<string, unknown> =>
  ({ ...(asRecord(mainData) ?? {}), observationRequired: true, snapshotError: scrubSecretsInString(err, secrets).slice(0, 500) });

async function guardedAutoSnap(
  mainData: unknown, deadlineAt: number, secrets: readonly string[], cancelled: () => boolean,
  run: (ms: number) => Promise<{ data?: unknown; failure?: ComputerUseResult }>, onOk?: (d: unknown) => void,
): Promise<Record<string, unknown>> {
  if (cancelled()) return snapErr(mainData, "Auto-snapshot skipped: cancelled", secrets);
  const rem = deadlineAt - Date.now();
  if (rem < AUTO_SNAPSHOT_MIN_REMAINING_MS) return snapErr(mainData, "Auto-snapshot skipped: timeout budget", secrets);
  try {
    const s = await run(Math.min(AUTO_SNAPSHOT_MAX_TIMEOUT_MS, rem));
    if (s.failure) return snapErr(mainData, s.failure.error?.message ?? "Auto-snapshot failed", secrets);
    onOk?.(s.data);
    return mergeSnap(mainData, s.data, secrets);
  } catch (e) { return snapErr(mainData, e instanceof Error ? e.message : "Auto-snapshot failed", secrets); }
}

export async function runSecondaryAutoSnapshot(ctx: {
  request: SessionReq; mainData: unknown; deadlineAt: number; active: () => boolean; signal: AbortSignal;
  runSnapshot: (mode: BrowserSnapshotMode | undefined, ms: number) => Promise<{ data?: unknown; failure?: ComputerUseResult }>;
  onRefs: (refs: Set<string>) => void;
}): Promise<unknown> {
  if (!browserRequestWantsAutoSnapshot(ctx.request)) return ctx.mainData;
  const secrets = ctx.request.action === "fill" || ctx.request.action === "type" ? collectInputSecrets([ctx.request.text]) : [];
  const mode = "snapshotMode" in ctx.request ? ctx.request.snapshotMode : undefined;
  return guardedAutoSnap(
    ctx.mainData, ctx.deadlineAt, secrets, () => !ctx.active() || ctx.signal.aborted,
    (ms) => ctx.runSnapshot(mode, ms), (d) => ctx.onRefs(extractBrowserRefs(d)),
  );
}

export async function executeBrowserBatch(ctx: {
  request: BatchReq; sessionRefs: Set<string>; platform: string;
  runBatchCli: (commands: string[][], ms: number) => Promise<unknown>;
  onLifecycle?: (lc: Record<string, unknown> | undefined) => Promise<Record<string, unknown> | undefined>;
}): Promise<ComputerUseResult> {
  const { request: req, sessionRefs: refs, platform } = ctx;
  const base = { tool: "browser" as const, action: "batch" as const, sessionId: req.sessionId, platform };
  const chk = validateBrowserBatchRefs(req.steps, refs);
  if (!chk.ok) return { ...base, ok: false, error: { code: chk.code, message: chk.message } };

  const secrets = collectInputSecrets(req.steps.map((s) => (s.action === "fill" || s.action === "type" ? s.text : undefined)));
  const appendSnap = browserRequestWantsAutoSnapshot(req);
  const steps: BrowserBatchStep[] = appendSnap
    ? [...req.steps, { action: "snapshot", ...defined({ mode: req.snapshotMode }) }] : [...req.steps];
  const mutates = steps.some((s) => !isRead(s.action));
  if (mutates) refs.clear();

  let rows: unknown;
  try { rows = await ctx.runBatchCli(steps.map(browserBatchStepToCliCommand), computerUseEnvDeadlineMs(req)); }
  catch (e) { throw e instanceof AgentCliError ? new AgentCliError(e.code, scrubSecretsInString(e.message, secrets)) : e; }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > steps.length) throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid batch response");

  const done: Array<Record<string, unknown>> = [];
  let latestRefs: Set<string> | undefined, reset: Record<string, unknown> | undefined;
  let trailSnap: Record<string, unknown> | undefined, trailErr: string | undefined;

  for (let i = 0; i < rows.length; i++) {
    const row = asRecord(rows[i]), step = steps[i]!, trailing = appendSnap && i === req.steps.length;
    if (!row || typeof row.success !== "boolean" || (row.index !== undefined && row.index !== i)) {
      throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid batch row");
    }
    if (!row.success) {
      const err = extractNativeError(row), msg = scrubSecretsInString(err.message, secrets);
      if (trailing) { trailErr = msg.slice(0, 500); break; }
      refs.clear();
      return {
        ...base, ok: false, data: { steps: done, failedStepIndex: i, failedAction: step.action },
        error: { code: err.code, message: `Step ${i} (${step.action}) failed: ${msg}`.slice(0, 2000) },
      };
    }
    if (!reset && ctx.onLifecycle) { const lc = asRecord(asRecord(row.result)?.lifecycle); if (lc) reset = await ctx.onLifecycle(lc); }
    if (step.action === "snapshot") {
      latestRefs = extractBrowserRefs(row.result);
      const scrubbed = cleanSnap(row.result, secrets);
      if (trailing) trailSnap = asRecord(scrubbed) ?? {};
      else done.push({ index: i, action: step.action, ok: true, data: scrubbed });
      continue;
    }
    if (!isRead(step.action)) latestRefs = undefined;
    let data: unknown;
    if (step.action === "get-url") data = scrubSecretsDeep(row.result, secrets);
    else if (step.action === "get-text") {
      const s = scrubSecretsDeep(row.result, secrets);
      if (typeof s === "string") { const [text, t] = trunc(s, AUTO_SNAPSHOT_MAX_CHARS); data = t ? { text, truncated: true } : text; }
      else data = asRecord(s) ? truncField(asRecord(s)!, "text", AUTO_SNAPSHOT_MAX_CHARS) : s;
    }
    done.push({ index: i, action: step.action, ok: true, ...defined({ data }) });
  }
  if (!trailErr && rows.length !== steps.length) throw new AgentCliError("CLI_INVALID_OUTPUT", "Incomplete batch response");
  if (reset || mutates) refs.clear();
  if (!reset && latestRefs) for (const r of latestRefs) refs.add(r);
  const tail = defined({ observationRequired: trailErr ? true : undefined, snapshotError: trailErr, sessionReset: reset });
  return { ...base, ok: true, data: { steps: done, ...(trailSnap ?? {}), ...tail } };
}

/** Strip browser-v2 fields for older remote Envs lacking `agent-browser-v2`. */
export function prepareComputerUseForTarget(
  request: ComputerUseRequest, mode: ExecutionTrustMode, caps: readonly string[], isLocal: boolean, platform: string,
) {
  const s = scopeComputerUseForTarget(request, mode, caps, isLocal);
  if (s.tool !== "browser" || isLocal || hasBrowserV2Capability(caps)) return { kind: "direct" as const, request: s, timeoutMs: computerUseRpcTimeoutMs(s) };
  if (s.action === "batch") {
    return {
      kind: "unsupported" as const,
      result: { tool: "browser" as const, action: "batch" as const, sessionId: s.sessionId, platform, ok: false as const, error: { code: "CAPABILITY_UNSUPPORTED", message: "Target Env lacks agent-browser-v2" } },
    };
  }
  if (s.action === "snapshot") {
    const { mode: _m, ...rest } = s;
    return { kind: "direct" as const, request: rest as ComputerUseRequest, timeoutMs: computerUseRpcTimeoutMs(rest as ComputerUseRequest) };
  }
  if (!LEGACY_SNAP.has(s.action)) return { kind: "direct" as const, request: s, timeoutMs: 45_000 };
  const wantsAuto = browserRequestWantsAutoSnapshot(s);
  const { returnSnapshot: _r, snapshotMode: _m, ...rest } = s as Record<string, unknown>;
  const primary = rest as ComputerUseRequest;
  if (!wantsAuto) return { kind: "direct" as const, request: primary, timeoutMs: 45_000 };
  return {
    kind: "emulate-auto-snapshot" as const, primary, primaryTimeoutMs: 45_000, envDeadlineMs: computerUseEnvDeadlineMs(s),
    followUpSnapshot: { tool: "browser" as const, action: "snapshot" as const, sessionId: (s as SessionReq).sessionId, ...defined({ executionMode: s.executionMode }) },
    inputSecrets: s.action === "fill" || s.action === "type" ? collectInputSecrets([s.text]) : [],
  };
}

export async function executeComputerUseWithCompat(opts: {
  closed?: boolean; descriptor?: Pick<EnvNodeDescriptor, "online" | "executionKind" | "platform" | "capabilities">;
  request: ComputerUseRequest; targetMode: ExecutionTrustMode; targetCapabilities?: readonly string[];
  isLocal: boolean; targetPlatform?: string; signal?: AbortSignal;
  sendRpc: (request: ComputerUseRequest, timeoutMs: number, signal?: AbortSignal) => Promise<ComputerUseResult>;
}): Promise<ComputerUseResult> {
  check(!opts.closed, "Env manager is closed");
  check(isComputerUseRequest(opts.request), "Invalid computer-use request");
  if (opts.signal?.aborted) throw Object.assign(new Error("Operation cancelled"), { name: "AbortError" });
  if (opts.descriptor !== undefined || (opts.targetCapabilities === undefined && opts.targetPlatform === undefined)) {
    const d = opts.descriptor;
    check(d?.online, "Computer-use device is offline");
    check(d.executionKind !== "native-device" && SUPPORTED_PLATFORMS.has(d.platform as NodeJS.Platform), "No supported computer-use driver");
    check(d.capabilities.includes(opts.request.tool === "browser" ? "agent-browser" : "agent-desktop"), `Computer-use ${opts.request.tool} not enabled`);
  }
  const prep = prepareComputerUseForTarget(
    opts.request, opts.targetMode, opts.targetCapabilities ?? opts.descriptor!.capabilities,
    opts.isLocal, opts.targetPlatform ?? opts.descriptor!.platform,
  );
  if (prep.kind === "unsupported") return prep.result;
  if (prep.kind === "direct") return opts.sendRpc(prep.request, prep.timeoutMs, opts.signal);
  const startedAt = Date.now(), primary = await opts.sendRpc(prep.primary, prep.primaryTimeoutMs, opts.signal);
  const restarted = prep.primary.action !== "open" && asRecord(asRecord(primary.data)?.sessionReset)?.unexpectedRestart === true;
  if (!primary.ok || restarted) return primary;
  const data = await guardedAutoSnap(
    primary.data, startedAt + prep.envDeadlineMs, prep.inputSecrets, () => Boolean(opts.signal?.aborted),
    async (ms) => { const s = await opts.sendRpc(prep.followUpSnapshot, ms, opts.signal); return s.ok ? { data: s.data } : { failure: s }; },
  );
  return { ...primary, data };
}
