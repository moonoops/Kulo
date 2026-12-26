import {
  BROWSER_BATCH_DEFAULT_WAIT_MS, browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs, computerUseRpcTimeoutMs,
  BROWSER_L0_CAPABILITY, isComputerUseRequest, type BrowserBatchStep, type BrowserSnapshotMode,
  type ComputerUseRequest, type ComputerUseResult, type EnvNodeDescriptor, type ExecutionTrustMode,
} from "@kulo/protocol";
import WebSocket from "ws";
import { AgentCliError } from "./agent-cli.js";
import { scopeComputerUseForTarget } from "./bridge-execution-env.js";
import { asRecord, check, defined, extractNativeError, hex, SUPPORTED_PLATFORMS } from "./computer-browser-host.js";

export const AUTO_SNAPSHOT_MAX_CHARS = 14_000;
export const AUTO_SNAPSHOT_MIN_REMAINING_MS = 8_000;
export const AUTO_SNAPSHOT_MAX_TIMEOUT_MS = 10_000;

type BatchReq = Extract<ComputerUseRequest, { tool: "browser"; action: "batch" }>;
type SessionReq = Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>;
const HANDOFF = { code: "HANDOFF_REQUIRED", message: "Credential field or unverified browser target. Hand control to the user." };
export const browserHandoff = { ok: false, error: HANDOFF, data: { handoffRequired: true } } as const;
const isRead = (a: string) => a === "get-url" || a === "get-text" || a === "read_all";

export const normalizeBrowserRef = (ref: string): string => ref.replace(/^@/, "");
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
    const ref = "ref" in s ? s.ref : "rootRef" in s ? s.rootRef : undefined;
    if (ref !== undefined) {
      if (barrier) return { ok: false, code: "REF_NOT_AUTHORIZED", message: `Step ${i} (${s.action}) cannot use ${ref} after barrier` };
      if (!refs.has(normalizeBrowserRef(ref))) return { ok: false, code: "REF_NOT_AUTHORIZED", message: "Take a fresh snapshot first" };
    }
    if (isBarrier(s)) barrier = true;
  }
  return { ok: true };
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
    if (s.failure?.error?.code === HANDOFF.code) return browserHandoff.data;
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
  const secrets = ctx.request.action === "fill" || ctx.request.action === "type" || ctx.request.action === "set-value" ? collectInputSecrets([ctx.request.text]) : [];
  const mode = "snapshotMode" in ctx.request ? ctx.request.snapshotMode : undefined;
  return guardedAutoSnap(
    ctx.mainData, ctx.deadlineAt, secrets, () => !ctx.active() || ctx.signal.aborted,
    (ms) => ctx.runSnapshot(mode, ms), (d) => ctx.onRefs(extractBrowserRefs(d)),
  );
}

export async function executeBrowserBatch(ctx: {
  request: BatchReq; sessionRefs: Set<string>; platform: string;
  runBatch: (steps: BrowserBatchStep[], ms: number) => Promise<unknown>;
  onLifecycle?: (lc: Record<string, unknown> | undefined) => Promise<Record<string, unknown> | undefined>;
}): Promise<ComputerUseResult> {
  const { request: req, sessionRefs: refs, platform } = ctx;
  const base = { tool: "browser" as const, action: "batch" as const, sessionId: req.sessionId, platform };
  const chk = validateBrowserBatchRefs(req.steps, refs);
  if (!chk.ok) return { ...base, ok: false, data: browserHandoff.data, error: { code: chk.code, message: chk.message } };

  const secrets = collectInputSecrets(req.steps.map((s) => (s.action === "fill" || s.action === "type" || s.action === "set-value" ? s.text : undefined)));
  const appendSnap = browserRequestWantsAutoSnapshot(req);
  const steps: BrowserBatchStep[] = appendSnap
    ? [...req.steps, { action: "snapshot", ...defined({ mode: req.snapshotMode }) }] : [...req.steps];
  const mutates = steps.some((s) => !isRead(s.action));
  if (mutates) refs.clear();

  let rows: unknown;
  try { rows = await ctx.runBatch(steps, computerUseEnvDeadlineMs(req)); }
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
      if (err.code === HANDOFF.code) { refs.clear(); return { ...base, ...browserHandoff }; }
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
    if (step.action === "read_all") {
      // Redact only returned cells. Never expand the byte budget or corrupt an opaque cursor.
      const page = asRecord(compactBrowserSnapshotData(row.result, { stripLifecycle: true }));
      if (!page || !Array.isArray(page.rows)) throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid read_all result");
      data = !secrets.length ? page : { ...page, rows: page.rows.map(r => Object.fromEntries(
        Object.entries(asRecord(r) ?? {}).map(([k, value]) =>
          [k, typeof value === "string" && secrets.some(s => value.includes(s)) ? "" : value]),
      )) };
    }
    else if (step.action === "get-url") data = scrubSecretsDeep(row.result, secrets);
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
  const caps = opts.targetCapabilities ?? opts.descriptor!.capabilities;
  const request = scopeComputerUseForTarget(opts.request, opts.targetMode, caps, opts.isLocal);
  if (!opts.isLocal && request.tool === "browser" && request.action !== "status" && request.action !== "close"
    && !caps.includes(BROWSER_L0_CAPABILITY)) {
    return { tool: "browser", action: request.action, sessionId: request.sessionId,
      platform: opts.targetPlatform ?? opts.descriptor!.platform, ...browserHandoff };
  }
  return opts.sendRpc(request, computerUseRpcTimeoutMs(request), opts.signal);
}

// Fixed function in a per-session isolated world. Arguments always travel by value,
// never as source. No page globals, arbitrary selectors, HTML or storage are exposed.
// The element identity, credential check and native setter share one synchronous task.
const DOM_OPERATION = String.raw`function (op, cursorId, byteBudget) {
  const blocked = { blocked: true };
  if (!document.body || !/^https?:$/.test(location.protocol)) return blocked;
  const attr = (e, k) => e.getAttribute(k) || "";
  const visible = e => e instanceof HTMLElement && e.getClientRects().length > 0 &&
    !e.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(e).visibility === "visible";
  const label = e => attr(e, "aria-label") || attr(e, "aria-labelledby").split(/\s+/)
    .map(id => id && document.getElementById(id)?.innerText).filter(Boolean).join(" ") ||
    (e.labels && Array.from(e.labels, el => el.innerText).join(" ")) || attr(e, "alt") || attr(e, "title") || "";
  const credential = e => {
    if (e.type === "password" || /(?:^|\s)(?:current-password|new-password|one-time-code|cc-csc|webauthn)(?:\s|$)/i.test(attr(e, "autocomplete"))) return true;
    // Hidden transport fields (for example CSRF markers) are not editable or
    // rendered. They are never addressed by refs and their values are never read.
    if (e instanceof HTMLInputElement && e.type === "hidden") return false;
    if (getComputedStyle(e).webkitTextSecurity && getComputedStyle(e).webkitTextSecurity !== "none") return true;
    const hint = ["id","name","title","aria-label","placeholder","data-testid","autocomplete"].map(k => attr(e,k))
      .concat(label(e)).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
    return /pass[ ]*(?:word|wd|phrase|code)|pwd|\bpw\b|otp|one[\s_-]*time|(?:verify|verification|security|auth|sms|login|2fa|mfa)[\s_-]*(?:code|token)|(?:api|access|secret|private|recovery|security|auth)[\s_-]*(?:key|token)|\b(?:pin|token|secret|cvv|cvc|totp|2fa|mfa)\b|密码|口令|验证码|校验码|动态码|身份验证|授权码|恢复码|密钥|秘钥|令牌|安全码/i.test(hint);
  };
  const controls = 'input,textarea,[contenteditable],[role="textbox" i],[role="searchbox" i],[autocomplete]';
  const safe = (root = document) => {
    for (const el of root.querySelectorAll(controls)) if (credential(el)) return false;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot && !safe(el.shadowRoot)) return false;
    return true;
  };
  if (!safe()) return blocked;
  if (["get-url","scroll","back","forward"].includes(op.action)) return { verified: true };

  const key = "__kuloBrowserState";
  if (!Object.hasOwn(globalThis, key)) {
    const refs = new Map(), pages = new Map();
    const invalidate = () => pages.clear();
    const observer = new MutationObserver(invalidate);
    observer.observe(document, { subtree:true, attributes:true, childList:true, characterData:true });
    addEventListener("pagehide", () => { invalidate(); refs.clear(); });
    addEventListener("hashchange", invalidate);
    addEventListener("popstate", invalidate);
    globalThis.navigation?.addEventListener("navigate", invalidate);
    Object.defineProperty(globalThis, key, { value: { refs, pages, observer, next: 0 } });
  }
  const state = globalThis[key], {refs, pages} = state;
  if (state.observer.takeRecords().length) pages.clear();
  const modal = Array.from(document.querySelectorAll('dialog[open],[aria-modal="true"]')).filter(visible).at(-1);
  const scope = modal || document.body;
  const ref = op.ref || op.rootRef;
  const node = ref ? refs.get(ref.replace(/^@/, "")) : scope;
  if (!node?.isConnected || !scope.contains(node) || (ref && !visible(node))) return blocked;
  const simple = { A:"link", BUTTON:"button", TEXTAREA:"textbox", SELECT:"combobox", OPTION:"option",
    TR:"row", LI:"listitem", ARTICLE:"article", TABLE:"table", UL:"list", OL:"list", TD:"cell",
    TH:"columnheader", H1:"heading", H2:"heading", H3:"heading", H4:"heading", H5:"heading", H6:"heading",
    IMG:"img", NAV:"navigation", MAIN:"main", FORM:"form", SECTION:"region", SUMMARY:"button" };
  const inputRole = { search:"searchbox", checkbox:"checkbox", radio:"radio", range:"slider",
    submit:"button", button:"button", reset:"button", number:"spinbutton" };
  const role = e => attr(e,"role").trim().toLowerCase().split(/\s+/)[0] ||
    (e.tagName === "INPUT" ? inputRole[e.type] || "textbox" : simple[e.tagName]) ||
    (e.isContentEditable ? "textbox" : e.tabIndex >= 0 ? "button" : "");
  const text = e => (e?.innerText || "").trim();
  if (op.action === "snapshot") {
    refs.clear();
    const out = { snapshot:"", refs:{}, origin: location.origin };
    const compact = op.mode === "compact";
    for (const el of scope.querySelectorAll("*")) {
      const r = role(el);
      if (!r || !visible(el) || (!compact && !/^(button|link|checkbox|radio|switch|tab|menuitem|option|textbox|searchbox|spinbutton|slider|combobox|listbox)$/.test(r))) continue;
      const id = "e" + (++state.next);
      const name = (label(el) || attr(el,"placeholder") || attr(el,"name") || (el.children.length < 8 ? text(el) : "")).slice(0,240);
      const line = "- " + r.slice(0,48) + " " + JSON.stringify(name) + " [ref=" + id + "]\n";
      if (out.snapshot.length + line.length > 13700 || refs.size >= 400) { out.truncated = true; break; }
      out.snapshot += line;
      refs.set(id, el);
      out.refs[id] = {};
    }
    if (compact) {
      const body = text(scope), space = 14000 - out.snapshot.length;
      out.snapshot += body.slice(0, space);
      if (body.length > space) out.truncated = true;
    }
    return out;
  }
  if (op.action === "get-text") return {text:text(scope).slice(0,48000)};
  if (op.action === "wait") return { ready: ref ? true : text(scope).includes(op.text) };
  if (op.action === "click") { node.click(); return { actionAccepted:true }; }
  if (["type", "fill", "set-value"].includes(op.action)) {
    const writable = () => (node instanceof HTMLTextAreaElement || (node instanceof HTMLInputElement &&
      ["text","search","url","email","tel","number"].includes(node.type))) &&
      !node.disabled && !node.readOnly && !credential(node);
    if (!writable()) return blocked;
    node.focus();
    if (!node.isConnected || !scope.contains(node) || !visible(node) || !safe() || !writable() ||
        document.activeElement !== node) return blocked;
    node.value = op.action === "type" ? node.value + op.text : op.text;
    node.dispatchEvent(new Event("input", { bubbles:true, composed:true }));
    node.dispatchEvent(new Event("change", { bubbles:true }));
    return { actionAccepted:true };
  }
  if (op.action !== "read_all") return blocked;
  const signature = JSON.stringify([location.href, op.rowRole, op.fields.map(f => [f.key,f.role,f.value])]);
  const current = pages.get(op.cursor);
  if (op.cursor && (current?.signature !== signature || current.root !== node)) return { invalidCursor:true };
  const offset = current?.next ?? 0, limit = op.limit ?? 100;
  const rows = [], bytes = x => new TextEncoder().encode(JSON.stringify(x)).length;
  const all = Array.from(node.querySelectorAll("*")).filter(e => role(e) === op.rowRole && visible(e));
  if (offset > all.length || (current && (current.size !== all.length || current.nextRow !== all[offset]))) return {invalidCursor:true};
  const cell = (row,f) => {
    const e = f.role ? Array.from(row.querySelectorAll("*")).find(n => role(n) === f.role && visible(n)) : row;
    if (!e) return null;
    if (f.value === "label") return label(e) || text(e) || null;
    if (f.value === "text") return text(e);
    if (!(e instanceof HTMLAnchorElement) || !e.hasAttribute("href")) return null;
    try {
      const u = new URL(e.href);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null;
    } catch { return null; }
  };
  let remaining = byteBudget - 160, clipped = false;
  for (let i = offset; i < all.length && rows.length < limit; i++) {
    const row = Object.fromEntries(op.fields.map(f => {
      const value = cell(all[i], f);
      return [f.key, typeof value === "string" ? value.slice(0, byteBudget) : value];
    }));
    let size = bytes(row) + 1;
    if (size > remaining) {
      if (rows.length) break;
      // One oversized row must make progress while preserving all declared keys.
      clipped = true;
      const overhead = bytes(Object.fromEntries(op.fields.map(f => [f.key, null]))) + 1;
      const chars = Math.max(0, Math.floor((remaining - overhead) / op.fields.length / 6));
      for (const key of Object.keys(row)) {
        const value = row[key];
        if (typeof value === "string") row[key] = value.slice(0, chars);
      }
      size = bytes(row) + 1;
      if (size > remaining) return { rowTooLarge:true };
    }
    rows.push(row);
    remaining -= size;
  }
  const next = offset + rows.length, more = next < all.length;
  if (more) {
    if (pages.size >= 32) pages.delete(pages.keys().next().value);
    pages.set(cursorId, { signature, next, root:node, size:all.length, nextRow:all[next] });
  }
  return { rows, truncated:clipped || more, ...(clipped ? {rowTruncated:true} : {}), ...(more ? { cursor:cursorId } : {}) };
}`;

type DriverCall = (args: string[], input?: string) => Promise<unknown>;
type DriverInput = {
  world: string; signal: AbortSignal; steps: BrowserBatchStep[]; batch: boolean;
  run: DriverCall; active: () => boolean; timeoutMs: number;
};

// Only the fixed operation’s DTO may leave the driver. Discard the entire result
// on an unknown shape rather than returning a partial or native diagnostic object.
function validateDomResult(op: BrowserBatchStep, result: Record<string, unknown>, budget: number): boolean {
  const only = (...keys: string[]) => Object.keys(result).every(k => keys.includes(k));
  if (op.action === "snapshot") {
    const refs = asRecord(result.refs);
    return only("snapshot", "origin", "refs", "truncated") && typeof result.snapshot === "string"
      && typeof result.origin === "string" && !!refs && Object.keys(refs).every(k => /^e[0-9]+$/.test(k));
  }
  if (op.action === "read_all") {
    if ((only("invalidCursor") && result.invalidCursor === true) || (only("rowTooLarge") && result.rowTooLarge === true)) return true;
    return only("rows", "cursor", "truncated", "rowTruncated") && typeof result.truncated === "boolean"
      && (result.cursor === undefined || (typeof result.cursor === "string" && /^[a-f0-9]{32}$/.test(result.cursor)))
      && (result.rowTruncated === undefined || result.rowTruncated === true)
      && Array.isArray(result.rows) && result.rows.length <= (op.limit ?? 100)
      && result.rows.every(row => asRecord(row) && Object.keys(row).length === op.fields.length
        && op.fields.every(f => Object.hasOwn(row, f.key) && (typeof row[f.key] === "string" || row[f.key] === null)))
      && Buffer.byteLength(JSON.stringify(result)) <= budget;
  }
  if (op.action === "wait") return only("ready") && typeof result.ready === "boolean";
  if (op.action === "get-text") return only("text") && typeof result.text === "string";
  if (["get-url", "back", "forward", "scroll"].includes(op.action)) return only("verified") && result.verified === true;
  return only("actionAccepted") && result.actionAccepted === true;
}

// agent-browser's snapshots do not carry trustworthy type/autocomplete metadata,
// and its stale-ref recovery can retarget by name. Use it only to identify the
// active local tab. Neither endpoint nor CDP errors cross the tool boundary.
async function domStep(
  op: BrowserBatchStep, { run, world, active }: DriverInput, signal: AbortSignal, budget: number,
): Promise<Record<string, unknown>> {
  const raw = await run(["batch", "--omit-command", "--bail"], JSON.stringify([["tab","list"],["get","cdp-url"]]));
  check(Array.isArray(raw) && raw.length === 2 && raw.every(r => r?.success === true), "Missing browser metadata");
  const tabs = raw[0].result?.tabs, endpoint = raw[1].result?.cdpUrl;
  const activeTabs = Array.isArray(tabs) ? tabs.filter(t => t?.active && t?.type === "page") : [];
  const targetId = activeTabs[0]?.targetId;
  check(activeTabs.length === 1 && typeof targetId === "string" && /^[a-f0-9]{32}$/i.test(targetId)
    && typeof endpoint === "string" && /^ws:\/\/127\.0\.0\.1:\d{1,5}\/devtools\/browser\/[a-f0-9-]+$/i.test(endpoint), "Invalid target");
  signal.throwIfAborted();
  const ws = new WebSocket(endpoint, { maxPayload: 1024 * 1024, perMessageDeflate: false });
  const contexts = new Map<number, { id: string; frame: string }>();
  let seq = 0, sessionId: string | undefined;
  let reject: (reason: Error) => void, resolve: (result: Record<string, unknown>) => void;
  const closed = () => reject(new Error("Browser connection closed"));
  const opened = new Promise<void>((done, fail) => { reject = fail; ws.once("open", () => done()); });
  ws.on("error", closed).on("close", closed).on("message", raw => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.executionContextCreated") {
        const ctx = msg.params.context;
        if (ctx.name === world && ctx.auxData?.type === "isolated" && ctx.uniqueId) {
          contexts.set(ctx.id, { id: ctx.uniqueId, frame: ctx.auxData.frameId });
        }
      }
      if (msg.id === seq) { if (msg.error) closed(); else resolve(msg.result); }
    } catch { closed(); }
  });
  signal.addEventListener("abort", closed, { once:true });
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((done, fail) => {
      signal.throwIfAborted();
      check(active() && ws.readyState === WebSocket.OPEN, "Browser unavailable");
      reject = fail; resolve = done;
      ws.send(JSON.stringify({ id: ++seq, method, params, sessionId }));
    });
  try {
    await opened;
    const attached = await call("Target.attachToTarget", { targetId, flatten:true });
    check(typeof attached.sessionId === "string", "No CDP session");
    sessionId = attached.sessionId;
    const tree = await call("Page.getFrameTree");
    const frameId = asRecord(asRecord(tree.frameTree)?.frame)?.id;
    check(typeof frameId === "string", "No active frame");
    if (op.action === "type" || op.action === "fill" || op.action === "set-value") {
      // Headless background tabs otherwise silently skip focus handlers which may
      // convert an ordinary text field to a credential field.
      await call("Emulation.setFocusEmulationEnabled", { enabled:true });
    }
    await call("Runtime.enable");
    const { executionContextId } = await call("Page.createIsolatedWorld", { frameId, worldName:world });
    const context = contexts.get(Number(executionContextId));
    check(context?.frame === frameId, "No isolated world");
    const until = Date.now() + (op.action === "wait" ? op.timeoutMs ?? BROWSER_BATCH_DEFAULT_WAIT_MS : 0);
    for (;;) {
      const reply = await call("Runtime.callFunctionOn", {
        uniqueContextId: context.id, functionDeclaration: DOM_OPERATION, returnByValue:true,
        arguments: [{ value: op }, { value: hex(16) }, { value: budget }], silent:true,
      });
      const result = asRecord(asRecord(reply.result)?.value);
      check(active() && result && !reply.exceptionDetails && validateDomResult(op, result, budget), HANDOFF.message);
      if (op.action !== "wait" || result.ready === true) {
        const lc = asRecord(raw[0].result.lifecycle);
        return { ...result, lifecycle: { launched: lc?.launched === true, reused: lc?.reused === true, relaunchedBrowser: lc?.relaunchedBrowser === true } };
      }
      if (Date.now() >= until) return { timedOut:true };
      await new Promise(r => setTimeout(r, 100));
    }
  } finally {
    signal.removeEventListener("abort", closed);
    ws.terminate();
  }
}

export async function runBrowserDriver(ctx: DriverInput): Promise<unknown> {
  const { steps, run } = ctx, rows = [];
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]);
  const budget = Math.floor(30 * 1024 / Math.max(1, steps.filter(s => s.action === "read_all").length));
  for (const [index, step] of steps.entries()) {
    signal.throwIfAborted();
    let reply: Record<string, unknown>;
    if (step.action === "back" || step.action === "forward" || step.action === "get-url" || step.action === "scroll") {
      if (ctx.batch) {
        try { await domStep(step, ctx, signal, budget); }
        catch {
          ctx.signal.throwIfAborted();
          rows.push({ index, success: false, error: HANDOFF });
          break;
        }
      }
      const cmd = step.action === "get-url" ? ["get", "url"] : step.action === "scroll"
        ? ["scroll", step.direction, String(step.amount ?? 500)] : [step.action];
      reply = asRecord(await run(cmd)) ?? {};
    } else {
      try {
        const data = await domStep(step, ctx, signal, budget);
        reply = data.invalidCursor ? { success:false, error:{ code:"INVALID_CURSOR", message:"Page or selection changed. Restart read_all." } }
          : data.timedOut ? { success:false, error:{ code:"WAIT_TIMEOUT", message:"Wait timed out." } }
          : data.rowTooLarge ? { success:false, error:{ code:"ROW_TOO_LARGE", message:"Use fewer fields." } }
          : { success:true, data };
      } catch {
        ctx.signal.throwIfAborted();
        reply = { success:false, error:HANDOFF };
      }
    }
    if (!ctx.active()) throw new AgentCliError("CLI_ABORTED", "Operation cancelled");
    if (!ctx.batch) return reply;
    rows.push({ index, success:reply.success, error: reply.error, result:reply.data });
    if (!reply.success) break;
  }
  return rows;
}
