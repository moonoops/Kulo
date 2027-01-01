import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isOwnerMismatch, tryJson, trySync } from "./platform-fs.js";

/** One private ACP run. The MCP request ID is unrelated to agy's tool call ID. */
export interface AgyMcpHook {
  bindSession(sessionId: string): void;
  authorize(toolCallId: string, rawInput: unknown): void;
  settle(toolCallId: string): void;
  claim(tool: string, rawArgs: unknown): string | undefined;
  wrap(tool: string, rawArgs: unknown, text: string, fallback: string, claimedId?: string): string;
  healthy(): boolean;
  close(): void;
}

const INLINE = 10 * 1024;
const MAX = 48 * 1024;
const RECEIPTS = ".kulo-post-tool-use";
const FIELD = "_kulo_text_v1";
const ttl = 30_000;
const sha = (input: string) => createHash("sha256").update(input).digest("hex");
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

// This self-contained function also runs in the bundled Node subprocess. Go
// and Node can serialize the same nested argument object in different orders.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  });
}

// Ship the reader inside Env, including the single-file peer. No import from
// the user's project and no path, plaintext, or per-run key in the command.
const READER = String.raw`
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const canonical = ${canonical.toString()};
const sha = text => createHash("sha256").update(text).digest("hex");
const privateNode = s => s.uid === process.getuid() && !(s.mode & 0o077);
const privateDir = p => {
  const s = fs.lstatSync(p);
  return s.isDirectory() && privateNode(s) && fs.realpathSync(p) === p;
};
function restore() {
  const data = JSON.parse(fs.readFileSync(0, "utf8"));
  const call = data.toolCall, input = call?.args;
  if (data.hookEventName !== "PostToolUse" || data.error || call?.name !== "call_mcp_tool"
      || !call.id || !data.conversationId || !input || typeof data.result !== "string"
      || Buffer.byteLength(data.result) > ${INLINE}) return;
  const page = JSON.parse(data.result);
  const receipt = page?.${FIELD};
  if (typeof receipt !== "string" || !/^[a-f0-9]{32}[.][a-f0-9]{48}[.][a-f0-9]{64}$/.test(receipt)) return;
  const [run,nonce,digest] = receipt.split(".");
  delete page.${FIELD};
  const agents = process.cwd(), workspace = path.dirname(agents);
  if (path.basename(agents) !== ".agents" || path.basename(workspace) !== "main-brain-workspace"
      || data.cwd !== workspace || !privateDir(workspace) || !privateDir(agents)) return;
  const profile = path.join(path.dirname(workspace), "main-brain-gemini");
  const root = path.join(profile, "${RECEIPTS}"), folder = path.join(root, run);
  if (!privateDir(profile) || !privateDir(root) || !privateDir(folder)) return;
  const args = sha(canonical([input.ServerName, input.ToolName, input.Arguments]));
  const key = sha(canonical([nonce, digest, data.conversationId, call.id, args, page]));
  const filename = path.join(folder, key);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!privateNode(stat) || !stat.isFile() || stat.nlink !== 1 || stat.size <= ${INLINE}
        || stat.size > ${MAX} || Date.now() - stat.mtimeMs > ${ttl}) return;
    const buf = Buffer.alloc(stat.size);
    if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length || sha(buf) !== digest) return;
    const after = fs.lstatSync(filename);
    if (after.ino !== stat.ino || after.dev !== stat.dev || !privateDir(folder)) return;
    // Exactly one racing reader can unlink this entry and emit the payload.
    fs.unlinkSync(filename);
    // Absence of the payload alone is not evidence that this hook read it.
    fs.writeFileSync(path.join(folder, sha("read:" + key)), "", { flag: "wx", mode: 0o600 });
    return buf.toString("utf8");
  } finally { fs.closeSync(fd); }
}
let result;
try { result = restore(); } catch { result = undefined; }
process.stdout.write(JSON.stringify(result === undefined ? {} : { overwriteResult: result }));
`;

function config() {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = quote(process.execPath) + " --input-type=module -e " + quote(READER);
  return JSON.stringify({ kulo: { PostToolUse: [{
    matcher: "^call_mcp_tool$", hooks: [{ type: "command", command, timeout: 8 }],
  }] } });
}

function privateDir(folder: string) {
  const stat = fs.lstatSync(folder);
  return stat.isDirectory() && !isOwnerMismatch(stat) && !(stat.mode & 0o077) && fs.realpathSync(folder) === folder;
}

function matchingFile(file: string, content: string): boolean {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return !!st && st.isFile() && !isOwnerMismatch(st) && !(st.mode & 0o077) && st.nlink === 1
    && st.size === Buffer.byteLength(content) && fs.readFileSync(file, "utf8") === content;
}

// A killed Env cannot run its timeout or close handler. Only expire our own
// regular payload files, never arbitrary paths found in a private profile.
function expireOrphans(root: string) {
  const expired = Date.now() - ttl;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (!privateDir(dir)) continue;
    const stamp = fs.statSync(dir).mtimeMs;
    for (const file of fs.readdirSync(dir)) {
      if (!/^[0-9a-f]{64}$/.test(file)) continue;
      const target = path.join(dir, file);
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (st?.isFile() && st.nlink === 1 && !isOwnerMismatch(st) && st.mtimeMs < expired) fs.unlinkSync(target);
    }
    if (stamp < expired && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
}

// Shared working directories may serve concurrent or warm sessions. The
// configuration is fixed, while every issued receipt lives in its own run.
const active = new Map<string, number>();
// Fail closed even on probes and unknown versions. A terminated Env can
// leave its own definition behind. Do not touch a concurrent run's hook.
export function checkPrivateAgyHooks(workspaceDir: string) {
  if (process.platform === "win32") return;
  const workspace = fs.realpathSync(workspaceDir);
  if (path.basename(workspace) !== "main-brain-workspace") throw new Error("Unsafe Antigravity MCP workspace");
  const agents = path.join(workspace, ".agents");
  if (!privateDir(agents)) throw new Error("Unsafe Antigravity MCP hook directory");
  const file = path.join(agents, "hooks.json");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  if (!matchingFile(file, config())) throw new Error("Unrecognized Antigravity MCP hook configuration");
  if (!active.has(file)) fs.unlinkSync(file);
}

export function prepareAgyMcpHook(opts: {
  workspaceDir: string; geminiDir: string; serverName: string;
}): AgyMcpHook | undefined {
  if (process.platform === "win32" || !["kulo-brain", "kulo-task"].includes(opts.serverName)
      || !path.isAbsolute(opts.workspaceDir) || !path.isAbsolute(opts.geminiDir)) return;
  const parent = fs.realpathSync(path.dirname(opts.workspaceDir));
  const workspace = path.join(parent, "main-brain-workspace");
  const profile = path.join(parent, "main-brain-gemini");
  const agents = path.join(workspace, ".agents");
  if (path.basename(opts.workspaceDir) !== path.basename(workspace)
      || path.basename(opts.geminiDir) !== path.basename(profile)
      || fs.realpathSync(path.dirname(opts.geminiDir)) !== parent) return;
  if (![workspace, profile, agents].every(privateDir)) throw new Error("Unsafe Antigravity MCP hook directory");
  const configPath = path.join(agents, "hooks.json");
  const contents = config();
  const existing = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (existing && !matchingFile(configPath, contents)) throw new Error("Unrecognized Antigravity MCP hook configuration");
  const root = path.join(profile, RECEIPTS);
  const run = randomBytes(16).toString("hex");
  const folder = path.join(root, run);
  const safeDirs = () => [workspace, agents, profile, root, folder].every(privateDir);
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!privateDir(root)) return;
    if (!active.has(configPath)) expireOrphans(root);
    fs.mkdirSync(folder, { mode: 0o700 });
    if (!existing) fs.writeFileSync(configPath, contents, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (trySync(safeDirs)) fs.rmdirSync(folder);
    if (fs.lstatSync(configPath, { throwIfNoEntry: false }) && !matchingFile(configPath, contents)) throw err;
    return;
  }
  active.set(configPath, (active.get(configPath) ?? 0) + 1);
  let session = "", closed = false, disabled = false;
  const approvals = new Map<string, string>();
  const claims = new Map<string, string>();
  const pending = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>();
  const healthy = () => !closed && !disabled && trySync(() => safeDirs() && matchingFile(configPath, contents), false);
  const keyFor = (tool: string, args: unknown) => sha(canonical([opts.serverName, tool, args]));
  function claim(tool: string, args: unknown) {
    if (!session || !healthy() || !record(args)) return;
    const key = keyFor(tool, args);
    const id = approvals.get(key);
    approvals.delete(key);
    if (!id) return;
    if (claims.size >= 128) claims.delete(claims.keys().next().value!);
    claims.set(id, key);
    return id;
  }
  function finishReceipt(file: string) {
    const entry = pending.get(file);
    if (!entry || closed) return;
    clearTimeout(entry.timer);
    pending.delete(file);
    if (!trySync(safeDirs)) { disabled = true; return; }
    const ack = path.join(folder, sha("read:" + path.basename(file)));
    if (!trySync(() => matchingFile(ack, ""), false)) disabled = true;
    trySync(() => fs.unlinkSync(ack));
    trySync(() => fs.unlinkSync(file));
  }
  return {
    bindSession(id) {
      if (!id || (session && session !== id)) disabled = true;
      else session = id;
    },
    authorize(callId, raw) {
      if (!session || !healthy() || !callId || !record(raw) || raw.ServerName !== opts.serverName
          || typeof raw.ToolName !== "string" || !record(raw.Arguments)) return;
      const key = keyFor(raw.ToolName, raw.Arguments);
      if (approvals.size >= 128) { disabled = true; return; }
      // Simultaneously approved identical arguments cannot be ordered safely.
      approvals.set(key, approvals.has(key) ? "" : callId);
    },
    settle(id) {
      if (closed || !id) return;
      claims.delete(id);
      for (const [key, call] of approvals) if (call === id) approvals.delete(key);
      for (const [file, entry] of pending) if (entry.id === id) finishReceipt(file);
    },
    claim, healthy,
    wrap(tool, args, text, fallback, claimedId) {
      const id = claimedId ?? claim(tool, args);
      const granted = id && claims.get(id);
      if (id) claims.delete(id);
      const size = Buffer.byteLength(text);
      if (size <= INLINE) return text;
      if (!id || !granted || granted !== keyFor(tool, args) || !healthy() || size > MAX
          || Buffer.byteLength(fallback) > INLINE - 256) return fallback;
      const parsed = tryJson(fallback);
      const page = record(parsed) ? parsed : { truncated: true, preview: fallback };
      if (Object.hasOwn(page, FIELD)) return fallback;
      const nonce = randomBytes(24).toString("hex"), digest = sha(text);
      const result = JSON.stringify({ ...page, [FIELD]: [run, nonce, digest].join(".") });
      if (Buffer.byteLength(result) > INLINE) return fallback;
      const key = sha(canonical([nonce, digest, session, id, granted, page]));
      const file = path.join(folder, key);
      try {
        fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
        const expiry = setTimeout(() => finishReceipt(file), ttl);
        pending.set(file, { id, timer: expiry.unref() });
        return result;
      } catch {
        disabled = true;
        return fallback;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      approvals.clear(); claims.clear();
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
      const left = (active.get(configPath) ?? 1) - 1;
      if (left) active.set(configPath, left);
      else active.delete(configPath);
      try {
        if (trySync(() => privateDir(profile) && privateDir(root) && privateDir(folder))) {
          fs.rmSync(folder, { recursive: true, force: true });
        }
        if (!left && trySync(() => privateDir(workspace) && privateDir(agents) && matchingFile(configPath, contents))) {
          fs.unlinkSync(configPath);
        }
      } catch {
        // Never prevent closure of the authenticated MCP listener.
        console.warn("Antigravity private MCP cleanup incomplete");
      }
    },
  };
}
