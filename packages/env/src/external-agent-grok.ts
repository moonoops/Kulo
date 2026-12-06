import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { ExternalAgentBinding, ExternalAgentCapabilities, ExternalAgentDetection } from "@kulo/protocol";
import type { ExternalDriver, ExternalDriverContext } from "./external-agent-drivers.js";
import * as R from "./external-agent-rpc.js";

const CAPS: ExternalAgentCapabilities = { resume: false, cancel: false, models: false, permissions: false, collaboration: false, terminalEvidence: "observed" };
const MAX_BYTES = 1024 * 1024;
const ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/;
const WS_RE = /^ws:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/devtools\/page\/[^/?#]+$/;

function validateBinding(b: ExternalAgentBinding): { origin: URL; id: string } {
  if (b.kind !== "grok-bot" || b.experimental !== true) throw new Error("Grok Bot requires experimental binding");
  if (!b.cdpUrl || !ORIGIN_RE.test(b.cdpUrl)) throw new Error("Grok Bot requires loopback HTTP CDP origin");
  const origin = new URL(b.cdpUrl);
  const id = b.agentRef;
  if (origin.port === "0") throw new Error("Invalid CDP port");
  if (!id || id.trim() !== id || id.length > 256 || R.CTRL_RE.test(id)) throw new Error("Grok Bot requires exact Bot ID");
  return { origin, id };
}

async function resolveTargetWs(origin: URL): Promise<string> {
  const res = await fetch(new URL("/json/list", origin), { redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!res.ok || !res.body) throw new Error("CDP metadata unavailable");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const value of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += value.length) > MAX_BYTES) throw new Error("CDP metadata too large");
    chunks.push(value);
  }
  const listing: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(listing)) throw new Error("Invalid CDP metadata");
  const pages = listing.map(R.asObj).filter((p) =>
    p.type === "page" && typeof p.url === "string" && /^file:\/\//.test(p.url) &&
    /app\.asar|\/renderer\/index\.html/.test(p.url) && /grok(?:[ -]|%20)*bot/i.test(`${p.url} ${typeof p.title === "string" ? p.title : ""}`));
  if (pages.length !== 1) throw new Error("Expected one Grok Bot renderer");
  const raw = pages[0]!.webSocketDebuggerUrl;
  if (typeof raw !== "string" || !WS_RE.test(raw)) throw new Error("Invalid CDP websocket");
  const ws = new URL(raw);
  if (ws.hostname !== origin.hostname || (ws.port || "80") !== (origin.port || "80")) throw new Error("CDP origin mismatch");
  return ws.href;
}

class GrokCdp {
  #calls = new R.PendingCalls<unknown>();
  private constructor(private ws: WebSocket) {
    ws.on("message", (d) => {
      const raw = R.parseJson(d.toString());
      if (raw === R.BAD_JSON) return void this.#calls.failAll(new Error("Invalid CDP JSON"));
      const msg = R.asObj(raw);
      if (typeof msg.id === "number") this.#calls.settle(msg.id, msg.result, msg.error ? new Error("CDP error") : undefined);
    });
    ws.on("error", () => this.#calls.failAll(new Error("CDP failed")));
    ws.on("close", () => this.#calls.failAll(new Error("CDP closed")));
  }
  static async open(url: string): Promise<GrokCdp> {
    const ws = new WebSocket(url, { maxPayload: MAX_BYTES, handshakeTimeout: 5000, followRedirects: false });
    const cdp = new GrokCdp(ws);
    await new Promise<void>((ok, rej) => {
      ws.once("open", ok);
      ws.once("error", () => rej(new Error("CDP connect failed")));
      ws.once("close", () => rej(new Error("CDP closed")));
    });
    return cdp;
  }
  call(method: string, params: Record<string, unknown> = {}, ms = 5000): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP closed"));
    return this.#calls.open(ms, "CDP timeout", (id) => {
      this.ws.send(JSON.stringify({ id, method, params }), (e) => { if (e) this.#calls.settle(id, undefined, new Error("CDP send failed")); });
    }, "CDP closed");
  }
  async eval(expression: string, ms = 5000): Promise<Record<string, unknown>> {
    const r = R.asObj(await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: ms }, ms));
    if (r.exceptionDetails) throw new Error("Grok Bot interface unavailable");
    return R.asObj(R.asObj(r.result).value);
  }
  close(): void {
    this.#calls.failAll(new Error("CDP stopped"));
    this.ws.close();
  }
}

const J = JSON.stringify;
const expr = {
  prepare: (key: string, id: string, waitMs: number) => `(async()=>{
const f={},seen=new Set();
for(const r of [document.body,...Array.from(document.querySelectorAll('[data-agent-id],button')).slice(0,32)]){
  if(!r)continue;const k=Object.getOwnPropertyNames(r).find(n=>n.startsWith('__reactFiber'));
  for(let n=k?r[k]:null,d=0;n&&d<256&&!seen.has(n);d++,n=n.return){seen.add(n);const v=n.memoizedProps&&n.memoizedProps.value;
    if(!v||typeof v!=='object')continue;
    for(const[a,b]of[['roster','createAgent'],['transcript','snapshotsFor'],['sendJournal','sendPrompt']])
      if(!f[a]&&v[a]&&typeof v[a][b]==='function')f[a]=v[a];}}
if(!f.roster||!f.transcript||!f.sendJournal)return{ok:false,code:'ui'};
const k=${J(key)},id=${J(id)},reg=window.__kuloGrokRuns||(window.__kuloGrokRuns=new Map());
if(!(reg instanceof Map)||reg.has(id))return{ok:false,code:'busy'};
const row=()=>f.roster.snapshots.get().agentsById.get(id);
const idle=r=>r&&r.id===id&&!r.isGroup&&!r.isRunning&&!r.isRunningTurn&&!r.isComposingMessage&&!(r.runningSessionIds&&r.runningSessionIds.length)&&r.awaitingUserResponse==null;
if(!idle(row()))return{ok:false,code:'busy'};
const st={id,...f,row,idle,rel:null,nonce:null,before:null};reg.set(id,k);window[k]=st;
try{st.rel=f.transcript.observeEntries(id,()=>{});if(typeof st.rel!=='function')throw 0;
  const sn=()=>f.transcript.snapshotsFor(id).get(),end=Date.now()+${waitMs};
  if(sn().loadState!=='ready')f.transcript.load(id);
  while(sn().loadState!=='ready'){if(sn().failure||Date.now()>=end)throw 0;await new Promise(r=>setTimeout(r,50));}
  if(!idle(row())||!Array.isArray(sn().entries))throw 0;st.before=sn().entries.map(e=>e.id);return{ok:true};
}catch{if(typeof st.rel==='function')st.rel();reg.delete(id);delete window[k];return{ok:false,code:'tx'};}})()`,
  send: (key: string, prompt: string) => `(async()=>{const st=window[${J(key)}];
if(!st||!st.idle(st.row()))return{ok:false,attempted:false};
const es=st.transcript.snapshotsFor(st.id).get().entries;
if(!Array.isArray(es)||es.length!==st.before.length||es.some((e,i)=>e.id!==st.before[i]))return{ok:false,attempted:false};
if(st.sent)return{ok:false,attempted:true};st.sent=true;
try{await st.sendJournal.sendPrompt({agentId:st.id,prompt:${J(prompt)},attachments:[],
  onNonceAssigned:v=>{if(v&&typeof v.nonce==='string'&&v.nonce.length&&v.nonce.length<=256&&!st.nonce)st.nonce=v.nonce;else st.bad=true;}});
  return{ok:!!st.nonce&&!st.bad,attempted:true,nonce:st.nonce};}catch{return{ok:false,attempted:true,nonce:st.nonce};}})()`,
  poll: (key: string, nonce: string, prompt: string) => `(()=>{const st=window[${J(key)}];
if(!st||st.nonce!==${J(nonce)}||st.bad)return{ok:false};
const row=st.row();if(!row||row.id!==st.id||row.isGroup||(row.runningSessionIds&&row.runningSessionIds.length>1))return{ok:false};
const es=st.transcript.snapshotsFor(st.id).get().entries;if(!Array.isArray(es))return{ok:false};
const idx=[];for(let i=0;i<es.length;i++)if(es[i].clientNonce===st.nonce)idx.push(i);
if(!idx.length)return{ok:true,anchored:false};if(idx.length!==1)return{ok:false};
const a=es[idx[0]];if(a.kind!=='message'||a.role!=='user'||a.content!==${J(prompt)}||st.before.includes(a.id))return{ok:false};
const after=es.slice(idx[0]+1);if(after.length>128||after.some(e=>e.kind==='user-attachment'||(e.kind==='message'&&e.role==='user')))return{ok:false};
const messages=[];let streaming=false,bytes=0;
for(const e of after){streaming=streaming||!!e.isStreaming;
  const t=e.kind==='message'&&e.role==='assistant'?e.content:e.kind==='send-message'&&e.message&&e.message.type==='text'?e.message.content:null;
  if(typeof t!=='string')continue;bytes+=t.length;if(typeof e.id!=='string'||bytes>262144)return{ok:false};
  if(!e.isStreaming&&t)messages.push({id:e.id,text:t});}
return{ok:true,anchored:true,messages,streaming,busy:!!(row.isRunning||row.isRunningTurn||row.isComposingMessage),needsInput:row.awaitingUserResponse!=null};})()`,
  cleanup: (key: string) => `(()=>{const k=${J(key)},st=window[k];if(st){if(typeof st.rel==='function')st.rel();
const r=window.__kuloGrokRuns;if(r instanceof Map&&r.get(st.id)===k)r.delete(st.id);delete window[k];}return{ok:true};})()`,
};

export async function detectGrok(binding: ExternalAgentBinding): Promise<ExternalAgentDetection> {
  let cdp: GrokCdp | undefined;
  try {
    cdp = await GrokCdp.open(await resolveTargetWs(validateBinding(binding).origin));
    await cdp.call("Runtime.getIsolateId");
    return { kind: "grok-bot", installed: true, authenticated: null, models: [], capabilities: { ...CAPS } };
  } catch (err) {
    return { kind: "grok-bot", installed: false, authenticated: null, models: [], capabilities: { ...CAPS }, error: R.errMsg(err, "Grok Bot detection failed") };
  } finally {
    cdp?.close();
  }
}

export async function connectGrok(ctx: ExternalDriverContext): Promise<ExternalDriver> {
  const { origin, id } = validateBinding(ctx.binding);
  if (ctx.sessionId || ctx.modelId || ctx.thinkingLevel) throw new Error(`Grok Bot ${ctx.sessionId ? "resume" : ctx.modelId ? "model selection" : "thinking level"} unsupported`);
  const prompt = [ctx.developerInstructions?.trim(), ctx.prompt.trim()].filter(Boolean).join("\n\n");
  if (!prompt || prompt.length > 65536 || !Number.isFinite(ctx.timeoutMs) || ctx.timeoutMs <= 0) throw new Error("Invalid Grok Bot prompt or timeout");
  const cdp = await GrokCdp.open(await resolveTargetWs(origin));
  const key = `__kuloGrokRun_${randomUUID().replaceAll("-", "")}`;
  const deadline = Date.now() + ctx.timeoutMs;
  const waiters = new Set<() => void>();
  const st = { closed: false, submitted: false, finished: false };
  const rem = () => Math.max(1, Math.min(10000, deadline - Date.now()));
  const close = () => {
    if (st.closed) return;
    st.closed = true;
    R.wakeAll(waiters);
    void cdp.eval(expr.cleanup(key), 1000).finally(() => cdp.close()).catch(() => {});
  };
  const finish = (s: "failed" | "uncertain", err: string) => {
    if (st.closed || st.finished) return;
    st.finished = true;
    ctx.complete(s, err);
    close();
  };
  const driver: ExternalDriver = {
    cancel: async () => { throw new Error("Grok Bot cancel requires Kulo-owned native session"); },
    close,
  };
  try {
    const prep = await cdp.eval(expr.prepare(key, id, rem()), rem());
    if (prep.ok !== true) throw new Error(`Could not select exact idle Bot (${String(prep.code ?? "ui")})`);
    ctx.event("state", "Grok Bot experimental observation");
    ctx.submitted();
    st.submitted = true;
    const sent = await cdp.eval(expr.send(key, prompt), rem());
    if (sent.ok !== true || typeof sent.nonce !== "string") {
      finish(sent.attempted === false ? "failed" : "uncertain", "Grok Bot correlation failed");
      return driver;
    }
    const nonce = sent.nonce;
    void (async () => {
      const seen = new Map<string, string>();
      const p = { settled: Date.now(), bytes: 0 };
      try {
        while (!st.closed && Date.now() < deadline) {
          const res = await cdp.eval(expr.poll(key, nonce, prompt), rem());
          if (st.closed) return;
          if (res.ok !== true) return finish("uncertain", "Grok Bot correlation lost");
          for (const m of R.arr(res.messages).map(R.asObj)) {
            if (typeof m.id !== "string" || typeof m.text !== "string") throw new Error("Invalid message");
            const prev = seen.get(m.id);
            if (prev !== undefined && prev !== m.text) throw new Error("Result mutated");
            if (prev !== undefined) continue;
            if ((p.bytes += Buffer.byteLength(m.text)) > MAX_BYTES) throw new Error("Result too large");
            seen.set(m.id, m.text);
            ctx.event("message", m.text);
            p.settled = Date.now();
          }
          if (res.needsInput === true) return finish("uncertain", "Grok Bot requires user input");
          if (res.busy === true || res.streaming === true || res.anchored !== true) p.settled = Date.now();
          else if (seen.size && Date.now() - p.settled >= 2000) return finish("uncertain", "Grok Bot observed without native terminal signal; main Agent acceptance required");
          await R.waitUntil(waiters, Math.min(250, Math.max(1, deadline - Date.now())), () => st.closed);
        }
        finish("uncertain", "Grok Bot observation timed out");
      } catch {
        finish("uncertain", "Grok Bot failed after submission");
      }
    })();
    return driver;
  } catch (err) {
    if (st.submitted) {
      finish("uncertain", "Grok Bot failed after submission");
      return driver;
    }
    close();
    throw err;
  }
}
