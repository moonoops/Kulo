import type { BrowserReadAll } from "@kulo/protocol";
import WebSocket from "ws";
import { asRecord, check, hex } from "./computer-browser-host.js";

// Fixed isolated-world function for structured read_all pagination.
// Arguments always travel by value. No credential scanning or page blocking.
const READ_ALL_OPERATION = String.raw`function (op, rootHint, cursorId, byteBudget) {
  if (!document.body) return { unavailable: true };
  const attr = (e, k) => e.getAttribute(k) || "";
  const visible = e => e instanceof HTMLElement && e.getClientRects().length > 0 &&
    !e.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(e).visibility === "visible";
  const label = e => attr(e, "aria-label") || attr(e, "aria-labelledby").split(/\s+/)
    .map(id => id && document.getElementById(id)?.innerText).filter(Boolean).join(" ") ||
    (e.labels && Array.from(e.labels, el => el.innerText).join(" ")) || attr(e, "alt") || attr(e, "title") || "";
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

  const key = "__kuloReadAllState";
  if (!Object.hasOwn(globalThis, key)) {
    const pages = new Map();
    const invalidate = () => pages.clear();
    const observer = new MutationObserver(invalidate);
    observer.observe(document, { subtree:true, attributes:true, childList:true, characterData:true });
    addEventListener("pagehide", invalidate);
    addEventListener("hashchange", invalidate);
    addEventListener("popstate", invalidate);
    globalThis.navigation?.addEventListener("navigate", invalidate);
    Object.defineProperty(globalThis, key, { value: { pages, observer } });
  }
  const state = globalThis[key], { pages } = state;
  if (state.observer.takeRecords().length) pages.clear();

  const modal = Array.from(document.querySelectorAll('dialog[open],[aria-modal="true"]')).filter(visible).at(-1);
  const scope = modal || document.body;
  let node = scope;
  if (rootHint && rootHint.box) {
    const b = rootHint.box;
    let best = null, bestScore = Infinity;
    for (const el of scope.querySelectorAll("*")) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const diff = Math.abs(r.left - b.x) + Math.abs(r.top - b.y) + Math.abs(r.width - b.width) + Math.abs(r.height - b.height);
      if (diff > 8) continue;
      const roleMatch = !rootHint.role || role(el) === rootHint.role;
      const score = diff + (roleMatch ? 0 : 100);
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (!best) return { rootNotFound: true };
    node = best;
  }

  const signature = JSON.stringify([location.href, op.rowRole, op.fields.map(f => [f.key, f.role, f.value])]);
  const current = pages.get(op.cursor);
  if (op.cursor && (current?.signature !== signature || current.root !== node)) return { invalidCursor: true };
  const offset = current?.next ?? 0, limit = op.limit ?? 100;
  const rows = [], bytes = x => new TextEncoder().encode(JSON.stringify(x)).length;
  const all = Array.from(node.querySelectorAll("*")).filter(e => role(e) === op.rowRole && visible(e));
  if (offset > all.length || (current && (current.size !== all.length || current.nextRow !== all[offset]))) return { invalidCursor: true };
  const cell = (row, f) => {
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
      clipped = true;
      const overhead = bytes(Object.fromEntries(op.fields.map(f => [f.key, null]))) + 1;
      const chars = Math.max(0, Math.floor((remaining - overhead) / op.fields.length / 6));
      for (const k of Object.keys(row)) {
        const value = row[k];
        if (typeof value === "string") row[k] = value.slice(0, chars);
      }
      size = bytes(row) + 1;
      if (size > remaining) return { rowTooLarge: true };
    }
    rows.push(row);
    remaining -= size;
  }
  const next = offset + rows.length, more = next < all.length;
  if (more) {
    if (pages.size >= 32) pages.delete(pages.keys().next().value);
    pages.set(cursorId, { signature, next, root: node, size: all.length, nextRow: all[next] });
  }
  return { rows, truncated: clipped || more, ...(clipped ? { rowTruncated: true } : {}), ...(more ? { cursor: cursorId } : {}) };
}`;

function validateReadAllResult(op: BrowserReadAll, result: Record<string, unknown>, budget: number): boolean {
  const only = (...keys: string[]) => Object.keys(result).every((k) => keys.includes(k));
  if ((only("invalidCursor") && result.invalidCursor === true)
    || (only("rowTooLarge") && result.rowTooLarge === true)
    || (only("rootNotFound") && result.rootNotFound === true)
    || (only("unavailable") && result.unavailable === true)) return true;
  return only("rows", "cursor", "truncated", "rowTruncated") && typeof result.truncated === "boolean"
    && (result.cursor === undefined || (typeof result.cursor === "string" && /^[a-f0-9]{32}$/.test(result.cursor)))
    && (result.rowTruncated === undefined || result.rowTruncated === true)
    && Array.isArray(result.rows) && result.rows.length <= (op.limit ?? 100)
    && result.rows.every((row) => asRecord(row) && Object.keys(row).length === op.fields.length
      && op.fields.every((f) => Object.hasOwn(row, f.key) && (typeof row[f.key] === "string" || row[f.key] === null)))
    && Buffer.byteLength(JSON.stringify(result)) <= budget;
}

export interface ReadAllDriverInput {
  op: BrowserReadAll;
  world: string;
  signal: AbortSignal;
  budget: number;
  active: () => boolean;
  rootHint?: { box: { x: number; y: number; width: number; height: number }; role?: string; name?: string };
  run: (args: string[], input?: string) => Promise<unknown>;
}

const CDP_LOCAL_RE = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/devtools\/browser\/[a-f0-9-]+$/i;

export async function runReadAllIsolated(ctx: ReadAllDriverInput): Promise<Record<string, unknown>> {
  const { op, run, world, active, signal, budget } = ctx;
  const raw = await run(["batch", "--omit-command", "--bail"], JSON.stringify([["tab", "list"], ["get", "cdp-url"]]));
  check(Array.isArray(raw) && raw.length === 2 && raw.every((r) => asRecord(r)?.success === true), "Missing browser metadata");
  const tabs = asRecord(asRecord(raw[0])?.result)?.tabs;
  const endpoint = asRecord(asRecord(raw[1])?.result)?.cdpUrl;
  const pageTabs = Array.isArray(tabs) ? tabs.filter((t) => asRecord(t)?.type === "page") : [];
  const activeTab = pageTabs.find((t) => asRecord(t)?.active === true) ?? pageTabs[0];
  const targetId = asRecord(activeTab)?.targetId;
  check(typeof targetId === "string" && /^[a-f0-9]{32}$/i.test(targetId)
    && typeof endpoint === "string" && CDP_LOCAL_RE.test(endpoint), "Invalid CDP target for read_all");
  signal.throwIfAborted();

  const ws = new WebSocket(endpoint, { maxPayload: 1024 * 1024, perMessageDeflate: false });
  const contexts = new Map<number, { id: string; frame: string }>();
  let seq = 0, sessionId: string | undefined;
  let reject!: (reason: Error) => void, resolve!: (result: Record<string, unknown>) => void;
  const closed = () => reject(new Error("Browser connection closed"));
  const opened = new Promise<void>((done, fail) => { reject = fail; ws.once("open", () => done()); });
  ws.on("error", closed).on("close", closed).on("message", (buf) => {
    try {
      const msg = JSON.parse(buf.toString());
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.executionContextCreated") {
        const c = msg.params?.context;
        if (c?.name === world && c.auxData?.type === "isolated" && c.uniqueId) {
          contexts.set(c.id, { id: c.uniqueId, frame: c.auxData.frameId });
        }
      }
      if (msg.id === seq) { if (msg.error) closed(); else resolve(msg.result); }
    } catch { closed(); }
  });
  signal.addEventListener("abort", closed, { once: true });
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((done, fail) => {
      signal.throwIfAborted();
      check(active() && ws.readyState === WebSocket.OPEN, "Browser unavailable");
      reject = fail; resolve = done;
      ws.send(JSON.stringify({ id: ++seq, method, params, sessionId }));
    });
  try {
    await opened;
    const attached = await call("Target.attachToTarget", { targetId, flatten: true });
    check(typeof attached.sessionId === "string", "No CDP session");
    sessionId = attached.sessionId;
    const tree = await call("Page.getFrameTree");
    const frameId = asRecord(asRecord(tree.frameTree)?.frame)?.id;
    check(typeof frameId === "string", "No active frame");
    await call("Runtime.enable");
    const { executionContextId } = await call("Page.createIsolatedWorld", { frameId, worldName: world });
    const context = contexts.get(Number(executionContextId));
    check(context?.frame === frameId, "No isolated world");
    const reply = await call("Runtime.callFunctionOn", {
      uniqueContextId: context.id, functionDeclaration: READ_ALL_OPERATION, returnByValue: true,
      arguments: [{ value: op }, { value: ctx.rootHint ?? null }, { value: hex(16) }, { value: budget }], silent: true,
    });
    const result = asRecord(asRecord(reply.result)?.value);
    check(active() && result && !reply.exceptionDetails && validateReadAllResult(op, result, budget), "Invalid read_all result");
    const lc = asRecord(asRecord(asRecord(raw[0])?.result)?.lifecycle);
    return { ...result, lifecycle: { launched: lc?.launched === true, reused: lc?.reused === true, relaunchedBrowser: lc?.relaunchedBrowser === true } };
  } finally {
    signal.removeEventListener("abort", closed);
    ws.terminate();
  }
}
