import fs from "node:fs";
import path from "node:path";
import { devNull } from "node:os";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type {
  ProjectDirectoryGrant, WorkspaceCheckpoint, WorkspaceCheckpointRequest as Request,
  WorkspaceCheckpointResult as Result, WorkspaceRestored, WorkspaceWriter,
} from "@kulo/protocol";
import type { ProjectDirectoryRegistry } from "./project-directories.js";
import { ensurePrivateDir, isWithinCanonicalDir as inside, readPrivateJson, writePrivateJsonAtomic } from "./platform-fs.js";
import { canonicalDefaultProtectedPaths } from "./isolation.js";
import { KULO_CORE_STATE_SENSITIVE_NAMES } from "./trusted-execution.js";
import { hasOrphanedExecution } from "./worker-supervisor.js";

type Entry = WorkspaceCheckpoint & { beforeTree: string; afterTree?: string };
type Tree = Map<string, string>;
interface State {
  projectId: string; grantRevision: number; epoch: number; entries: Entry[];
  journal?: { undo: Entry; checkpointId: string; digest: string };
  restored?: WorkspaceRestored; digest?: string; undoId?: string;
}
const MiB = 1024 ** 2, PROJECT = 2048 * MiB, TOTAL = 8192 * MiB, TTL = 30 * 86400000;
const hex = /^[a-f0-9]{40}$/;
const secrets = new Set(KULO_CORE_STATE_SENSITIVE_NAMES.map(n => path.basename(n).toLowerCase()));
const reserved = /^(?:\.git|\.kulo(?:-env|-state)?|\.env.*|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|p12|pfx|key|jks)|(?:credentials?|secrets?|tokens?|auth)\..*)$/i;
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const oid = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const list = (b: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b).split("\0").filter(Boolean);
const summary = ({ beforeTree, afterTree, ...rest }: Entry): WorkspaceCheckpoint => rest;
function fail(message: string): never { throw new Error(message); }
const busy = (s: State) => s.entries.some(e => e.state === "open");
const base = (registry: ProjectDirectoryRegistry) => path.join(registry.privateDirectory, "checkpoints");

function git(cwd: string, dir?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, LC_ALL: "C", SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_LITERAL_PATHSPECS: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
  };
  if (dir) Object.assign(env, { GIT_DIR: path.join(dir, "git"), GIT_INDEX_FILE: path.join(dir, "index"), GIT_WORK_TREE: cwd });
  const args = ["-c", "core.hooksPath=" + devNull, "-c", "core.fsmonitor=false", "-c", "gc.auto=0",
    "-c", "maintenance.auto=false", "-c", "core.autocrlf=false", "-c", "core.untrackedCache=false"];
  return (argv: string[], input = "") => new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", [...args, ...argv], {
      cwd, env: argv[0] === "check-ignore" ? { ...env, GIT_LITERAL_PATHSPECS: "0" } : env,
      encoding: "buffer", maxBuffer: 128 * MiB, timeout: 90_000, windowsHide: true,
    }, (error, out) => error && !(argv[0] === "check-ignore" && error.code === 1) ? reject(Object.assign(new Error(`checkpoint_git_failed: ${argv[0]}`), { code: error.code })) : resolve(out));
    child.stdin!.on("error", reject).end(input);
  });
}
type Git = ReturnType<typeof git>;

async function writeTree(run: Git, files: Tree) {
  await run(["read-tree", "--empty"]);
  if (files.size) await run(["update-index", "-z", "--index-info"], [...files].map(([n, v]) => `${v}\t${n}\0`).join(""));
  return (await run(["write-tree"])).toString().trim();
}
async function readTree(run: Git, id: string): Promise<Tree> {
  if (!hex.test(id)) fail("checkpoint_invalid_tree");
  const files: Tree = new Map();
  for (const row of list(await run(["ls-tree", "-rz", id]))) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([\s\S]+)$/.exec(row);
    if (!match) fail("checkpoint_invalid_entry");
    files.set(match[3]!, match[1] + " " + match[2]);
  }
  const names = [id, ...new Set([...files.values()].map(v => v.slice(7)))];
  const checks = (await run(["cat-file", "--batch-check"], names.join("\n") + "\n")).toString().split("\n");
  if (names.some((n, i) => !checks[i]?.startsWith(n + (i ? " blob " : " tree ")))) fail("checkpoint_missing_object");
  return files;
}

function disk(root: string, protectedPaths: string[]) {
  function locate(name: string, create = false) {
    const parts = name.split("/");
    let file = root;
    for (const [i, part] of parts.entries()) {
      if (!part || part === ".." || part === "." || reserved.test(part) || secrets.has(part.toLowerCase())
        || (process.platform === "win32" && /[:\\]|[. ]$/.test(part))) fail("checkpoint_unsafe_path");
      file = path.join(file, part);
      if (protectedPaths.some(p => inside(file, p))) fail("checkpoint_protected_path");
      if (i < parts.length - 1) {
        if (create && !stat(file)) fs.mkdirSync(file);
        const st = stat(file);
        if (st && (!st.isDirectory() || stat(path.join(file, ".git")))) fail("checkpoint_unsafe_parent");
      }
    }
    return file;
  }
  function read(name: string, untracked = false) {
    const file = locate(name), st = stat(file);
    if (!st) return;
    if (!st.isFile() || st.nlink > 1 || st.size > 128 * MiB || (untracked && st.size > 8 * MiB)) fail("checkpoint_unsupported_file");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || actual.nlink > 1 || actual.ino !== st.ino || actual.dev !== st.dev || actual.size !== st.size) fail("checkpoint_file_changed");
      const data = fs.readFileSync(fd), hash = oid(data);
      if (data.length !== actual.size || fs.fstatSync(fd).ctimeMs !== actual.ctimeMs) fail("checkpoint_file_changed");
      return { data, hash, mode: st.mode, value: (st.mode & 0o100 ? "100755 " : "100644 ") + hash };
    } finally { fs.closeSync(fd); }
  }
  return { locate, read };
}
type Disk = ReturnType<typeof disk>;

// Git only opens private copies of new blobs. Neither attributed paths nor
// worktree symlinks are resolved by hash-object.
async function capture(source: Git, run: Git, dir: string, live: Disk, validate: () => void) {
  const tracked = list(await source(["ls-files", "-z", "--cached"]));
  const ignored = new Set(list(await source(["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"])));
  const others = list(await source(["ls-files", "-z", "--others", "--exclude-standard"]));
  validate();
  const files: Tree = new Map(), pending = new Map<string, string>();
  let excludedCount = 0, n = 0, bytes = 0;
  const tmp = path.join(dir, "incoming");
  fs.rmSync(tmp, { recursive: true, force: true });
  ensurePrivateDir(tmp);
  async function flush() {
    if (!pending.size) return;
    const out = await run(["hash-object", "-w", "--no-filters", "--", ...pending.values()]);
    if (out.toString().trim() !== [...pending.keys()].join("\n")) fail("checkpoint_blob_changed");
    validate();
    for (const file of pending.values()) fs.unlinkSync(file);
    pending.clear();
  }
  try {
    for (const group of [tracked, others]) for (const name of group) {
      if (ignored.has(name) || name.split("/").some(p => reserved.test(p) || secrets.has(p.toLowerCase()))) continue;
      if (group === others && ++n > 20_000) { excludedCount++; continue; }
      let item;
      try { item = live.read(name, group === others); }
      catch (e) {
        if (!(e instanceof Error && /^checkpoint_(unsupported|unsafe|protected)_/.test(e.message))) throw e;
        excludedCount++; continue;
      }
      if (!item) continue;
      if ((bytes += item.data.length) > PROJECT) { excludedCount++; continue; }
      files.set(name, item.value);
      const h = item.hash;
      if (!pending.has(h) && !stat(path.join(dir, "git/objects", h.slice(0, 2), h.slice(2)))) {
        const copy = path.join(tmp, h);
        fs.writeFileSync(copy, item.data, { flag: "wx", mode: 0o600 });
        pending.set(h, copy);
      }
      if (pending.size >= 96) await flush();
      if (files.size % 256 === 0) { await new Promise(resolve => setImmediate(resolve)); validate(); }
    }
    await flush();
    return { tree: await writeTree(run, files), files, excludedCount };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function diff(a: Tree, b: Tree) {
  return [...new Set([...a.keys(), ...b.keys()])].filter(n => a.get(n) !== b.get(n)).sort();
}
async function plan(run: Git, source: Git, live: Disk, entries: Entry[], epoch: number, validate: () => void) {
  const before: Tree = new Map(), after: Tree = new Map(), paths = new Set<string>(), conflicts = new Set<string>();
  let previous: Tree | undefined;
  const gaps = new Set<string>();
  for (const entry of entries) {
    const a = await readTree(run, entry.beforeTree), b = await readTree(run, entry.afterTree!);
    if (previous) for (const name of diff(previous, a)) gaps.add(name);
    for (const name of diff(a, b)) {
      if (!paths.has(name) && a.has(name)) before.set(name, a.get(name)!);
      paths.add(name);
      if (b.has(name)) after.set(name, b.get(name)!); else after.delete(name);
    }
    previous = b;
  }
  validate();
  const changes: NonNullable<Result["changes"]> = [], current: Tree = new Map();
  for (const name of [...paths].sort()) {
    const a = before.get(name), b = after.get(name);
    if (gaps.has(name)) conflicts.add(name);
    if (a === b) continue;
    let c;
    try { c = live.read(name)?.value; }
    catch { conflicts.add(name); continue; }
    if (c) current.set(name, c);
    if (c !== b && c !== a) conflicts.add(name);
    changes.push({ path: name, action: c === a ? "skip" : !a ? "remove" : !c ? "create" : "replace" });
  }
  // check-ignore rejects the literal magic bit. Prefix every stdin name with
  // ./ so leading colons are literal, including in newly ignored deletions.
  if (changes.length && !conflicts.size) {
    const ignored = await source(["check-ignore", "--no-index", "-z", "--stdin"], changes.map(c => "./" + c.path + "\0").join(""));
    for (const name of list(ignored)) conflicts.add(name.slice(2));
  }
  const digest = createHash("sha256").update(JSON.stringify([epoch, entries, changes, [...current]])).digest("hex");
  return { changes, conflicts: [...conflicts], digest, before, current };
}

async function apply(run: Git, live: Disk, undo: Entry, validate: () => void) {
  const start = await readTree(run, undo.beforeTree), end = await readTree(run, undo.afterTree!);
  const paths = diff(start, end);
  validate();
  for (const name of paths) {
    const value = live.read(name)?.value;
    if (value !== start.get(name) && value !== end.get(name)) fail("checkpoint_conflict");
  }
  for (const name of paths) {
    validate();
    const target = end.get(name);
    const data = target && await run(["cat-file", "blob", target.slice(7)]);
    if (data && oid(data) !== target!.slice(7)) fail("checkpoint_corrupt_object");
    validate();
    const old = live.read(name);
    if (old?.value === target) continue;
    if (old?.value !== start.get(name)) fail("checkpoint_conflict");
    const file = live.locate(name, true);
    if (!data) fs.unlinkSync(file);
    else {
      const temp = path.join(path.dirname(file), ".kulo-restore-" + randomUUID());
      try {
        const fd = fs.openSync(temp, "wx", 0o600);
        try {
          fs.writeFileSync(fd, data);
          const mode = (old?.mode ?? 0o600) & 0o666;
          fs.fchmodSync(fd, mode | (target!.startsWith("100755") ? 0o100 | ((mode & 0o044) >> 2) : 0));
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        if (live.read(name)?.value !== old?.value) fail("checkpoint_conflict");
        if (old) fs.renameSync(temp, file); else fs.linkSync(temp, file);
      } finally { fs.rmSync(temp, { force: true }); }
    }
    if (live.read(name)?.value !== target) fail("checkpoint_verify_failed");
  }
  return paths.length;
}

// No lock spans an Agent run. Open entries are durable directory writer leases.
// Only metadata, Git index and store-wide quota updates need serialization.
const queues = new Map<string, Promise<void>>();
function exclusive<T>(root: string, op: () => Promise<T>): Promise<T> {
  const result = (queues.get(root) ?? Promise.resolve()).then(op);
  const tail = result.then(() => {}, () => {});
  queues.set(root, tail);
  void tail.then(() => { if (queues.get(root) === tail) queues.delete(root); });
  return result;
}
const stateFile = (dir: string) => path.join(dir, "state.json");
function load(dir: string) {
  if (stat(dir)?.isSymbolicLink() || stat(path.join(dir, "git"))?.isSymbolicLink()) fail("checkpoint_unsafe_store");
  return readPrivateJson<State>(stateFile(dir), { checkOwner: true });
}
function save(dir: string, state: State) {
  writePrivateJsonAtomic(stateFile(dir), state, { pretty: false });
}
export function dropShadowCheckpoints(registry: ProjectDirectoryRegistry, grant: ProjectDirectoryGrant) {
  const root = base(registry);
  if (!/^[0-9a-f]{64}$/.test(grant.directoryId) || !stat(root)?.isDirectory()) return;
  const dir = path.join(root, grant.directoryId);
  const current = load(dir);
  if (current && (current.projectId !== grant.projectId || current.grantRevision !== grant.revision)) return;
  fs.rmSync(dir, { recursive: true, force: true });
}
async function usage(dir: string) {
  const out = (await git(dir, dir)(["count-objects", "-v"])).toString();
  const kib = Number(/^size: (\d+)/m.exec(out)?.[1]) + Number(/^size-pack: (\d+)/m.exec(out)?.[1]);
  if (!Number.isFinite(kib)) fail("checkpoint_disk_usage_unavailable");
  return kib * 1024 + (stat(path.join(dir, "index"))?.size ?? 0) + (stat(stateFile(dir))?.size ?? 0);
}
async function prune(dir: string, state: State, entries: Entry[]) {
  if (!stat(dir)) return 0;
  state.entries = entries;
  save(dir, state);
  fs.rmSync(path.join(dir, "index"), { force: true });
  const ids = new Set(entries.flatMap(e => [e.beforeTree, e.afterTree].filter((id): id is string => !!id && hex.test(id))));
  await git(dir, dir)(["prune", "--expire=now", ...ids]);
  return usage(dir);
}
async function maintain(root: string) {
  if (!stat(root)?.isDirectory()) return 0;
  const stores = [];
  let total = 0;
  for (const id of fs.readdirSync(root)) {
    if (!/^[0-9a-f]{64}$/.test(id)) continue;
    const dir = path.join(root, id), s = load(dir);
    if (!s || !stat(path.join(dir, "git/HEAD"))) continue;
    // Serialized with capture, so only a crashed process can have left copies here.
    const incoming = path.join(dir, "incoming"), interrupted = !!stat(incoming);
    if (interrupted) fs.rmSync(incoming, { recursive: true, force: true });
    let size = await usage(dir);
    if (!s.journal) {
      const keep = s.entries.filter(e => e.state === "open" || e.createdAt > Date.now() - TTL);
      if (interrupted || keep.length !== s.entries.length) size = await prune(dir, s, keep);
      while (size > PROJECT && s.entries.some(e => e.state !== "open")) {
        let remove = Math.ceil(s.entries.length / 4);
        size = await prune(dir, s, s.entries.filter(e => e.state === "open" || --remove < 0));
      }
      if (!busy(s) && s.entries.length) stores.push({ dir, s, size, last: s.entries.at(-1)!.createdAt });
    }
    total += size;
  }
  for (const { dir, s, size } of stores.sort((a, b) => a.last - b.last)) {
    if (total <= TOTAL) break;
    total -= size - await prune(dir, s, []);
  }
  return total;
}
export function maintainShadowCheckpoints(registry: ProjectDirectoryRegistry) {
  return exclusive(base(registry), () => maintain(base(registry)));
}

async function execute(registry: ProjectDirectoryRegistry, r: Request): Promise<Result> {
  const { projectId, workspaceDir, directoryId, grantRevision, workspaceEpoch } = r;
  function validate() {
    const g = registry.validate(projectId, workspaceDir, grantRevision);
    if ((!registry.checkpointsEnabled() && r.action !== "checkpoint_seal") || workspaceDir !== g.workspaceDir || directoryId !== g.directoryId
      || grantRevision !== g.revision || !Number.isSafeInteger(workspaceEpoch) || workspaceEpoch < 0) fail("checkpoint_scope_changed");
  }
  validate();
  const root = base(registry), dir = path.join(root, directoryId);
  const source = git(workspaceDir), run = git(workspaceDir, dir);
  const result: Result = { directoryId, grantRevision, workspaceEpoch };
  try {
    if ((await source(["rev-parse", "--is-inside-work-tree"])).toString().trim() !== "true") return { ...result, code: "checkpoint_unsupported_non_git" };
  } catch (e) {
    return { ...result, code: (e as NodeJS.ErrnoException).code === "ENOENT" ? "checkpoint_unsupported_git" : "checkpoint_unsupported_non_git" };
  }
  validate();
  if (inside(root, workspaceDir) || inside(fs.realpathSync(registry.privateDirectory), workspaceDir)) fail("checkpoint_unsafe_store");
  ensurePrivateDir(root);
  ensurePrivateDir(dir);
  const state: State = load(dir) ?? { projectId, grantRevision, epoch: workspaceEpoch, entries: [] };
  if (state.projectId !== projectId || state.grantRevision !== grantRevision) fail("checkpoint_scope_changed");
  const persist = () => { validate(); save(dir, state); };
  const gd = path.join(dir, "git");
  if ([gd, "index", "git/objects", "git/config", "git/info", "git/info/attributes", "git/commondir"]
    .some(n => stat(path.resolve(dir, n))?.isSymbolicLink()) || stat(path.join(gd, "commondir"))) fail("checkpoint_unsafe_store");
  if (r.action === "checkpoint_seal" && !state.entries.some(e => e.requestId === r.requestId && e.state === "open")) {
    const prior = state.entries.find(e => e.requestId === r.requestId);
    return { ...result, workspaceEpoch: state.epoch, checkpoint: prior && summary(prior) };
  }
  if (!stat(path.join(gd, "HEAD"))) {
    persist();
    await run(["init", "-q", "--template=", "--object-format=sha1"]);
    validate();
  }
  if (!stat(gd)?.isDirectory() || stat(path.join(gd, "objects/info/alternates"))) fail("checkpoint_unsafe_store");
  const info = ensurePrivateDir(path.join(gd, "info"));
  fs.writeFileSync(path.join(info, "attributes"), "* -text -ident -filter -working-tree-encoding -eol\n", { mode: 0o600 });
  fs.rmSync(path.join(dir, "index.lock"), { force: true });
  const live = disk(workspaceDir, [...canonicalDefaultProtectedPaths(), ...registry.checkpointProtectedPaths(projectId)]);
  const snapshot = async () => {
    validate();
    try { return await capture(source, run, dir, live, validate); }
    catch (err) {
      if (stat(dir) && !state.journal) await prune(dir, state, state.entries);
      throw err;
    }
  };
  const idle = () => !busy(state) && !hasOrphanedExecution(path.join(registry.privateDirectory, "executions"), workspaceDir);
  const finish = async () => {
    const { undo, checkpointId, digest } = state.journal!;
    if (!idle()) fail("checkpoint_busy");
    const changedFiles = await apply(run, live, undo, validate);
    state.entries.push(undo);
    state.restored = { kind: "workspace_restored", checkpointId, changedFiles, workspaceEpoch: ++state.epoch, previousVerificationInvalidated: true };
    state.digest = digest;
    state.undoId = undo.checkpointId;
    delete state.journal;
    persist();
  };
  if (state.journal) {
    if (r.action !== "checkpoint_list" && !(r.action === "checkpoint_restore" && state.journal.digest === r.expectedDigest)) {
      fail("checkpoint_recovery_pending");
    }
    await finish();
  }
  result.workspaceEpoch = state.epoch;
  result.restored = state.restored;
  if (r.action === "checkpoint_list") return { ...result, checkpoints: state.entries.map(summary) };
  if (r.action === "checkpoint_restore" && state.digest && state.digest === r.expectedDigest && r.checkpointId === state.restored?.checkpointId)
    return { ...result, digest: state.digest, undoId: state.undoId };
  if (workspaceEpoch !== state.epoch && r.action !== "checkpoint_seal") fail("checkpoint_stale_epoch");

  if (r.action === "checkpoint_begin" || r.action === "checkpoint_seal") {
    const { requestId } = r;
    if (!requestId || typeof requestId !== "string" || requestId.length > 512) fail("checkpoint_invalid_request");
    const found = state.entries.find(e => e.requestId === requestId);
    if (r.action === "checkpoint_seal") {
      if (found?.state === "open") {
        try {
          const after = await snapshot();
          found.afterTree = after.tree;
          found.state = "sealed";
          found.excludedCount += after.excludedCount;
          if (found.excludedCount) found.coverage = "partial";
          for (const e of state.entries) if (e.state === "open" && e.parentRequestId === requestId) found.mixed = e.mixed = true;
        } catch (error) { found.state = "unavailable"; throw error; }
        finally { persist(); }
      }
      return { ...result, checkpoint: found && summary(found) };
    }
    if (found) {
      if (found.workspaceEpoch !== workspaceEpoch || found.ticketId !== r.ticketId || found.runEpoch !== r.runEpoch
        || found.conversationId !== r.conversationId || found.parentRequestId !== r.parentRequestId) fail("checkpoint_request_mismatch");
      return { ...result, checkpoint: summary(found) };
    }
    const { parentRequestId, conversationId, ticketId, runEpoch } = r;
    if ([ticketId, parentRequestId].some(v => v !== undefined && (typeof v !== "string" || !v.length || v.length > 512))
      || [runEpoch, conversationId].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) fail("checkpoint_invalid_writer");
    const before = await snapshot();
    const entry: Entry = {
      requestId, parentRequestId, workspaceEpoch, conversationId, ticketId, runEpoch, checkpointId: randomUUID(),
      beforeTree: before.tree, state: "open", createdAt: Date.now(),
      coverage: before.excludedCount ? "partial" : "complete", excludedCount: before.excludedCount,
    };
    const writers = state.entries.filter(e => e.state === "open");
    if (writers.length && !(writers.length === 1 && parentRequestId === writers[0]!.requestId && !writers[0]!.mixed)) {
      for (const e of [...writers, entry]) e.mixed = true;
    }
    state.entries.push(entry);
    persist();
    const total = await maintain(root);
    if (total > TOTAL || await usage(dir) > PROJECT) {
      validate();
      const latest = load(dir)!;
      await prune(dir, latest, latest.entries.filter(e => e.requestId !== requestId));
      fail("checkpoint_quota_exceeded");
    }
    validate();
    return { ...result, checkpoint: summary(entry) };
  }
  if (!idle()) return { ...result, code: "checkpoint_busy" };
  const start = state.entries.findIndex(e => e.checkpointId === r.checkpointId);
  const last = r.throughId ? state.entries.findIndex(e => e.checkpointId === r.throughId) : start;
  if (start < 0 || last < start) fail("checkpoint_not_found");
  const entries = state.entries.slice(start, last + 1);
  if (entries.some(e => e.mixed || !e.afterTree)) return { ...result, code: "checkpoint_mixed" };
  const { changes, conflicts, digest, before, current } = await plan(run, source, live, entries, state.epoch, validate);
  Object.assign(result, { changes, conflicts, digest });
  if (conflicts.length) return { ...result, code: "checkpoint_conflict" };
  if (entries.some(e => e.coverage === "partial")) return { ...result, code: "checkpoint_partial" };
  if (r.action === "checkpoint_preview") return result;
  if (r.action !== "checkpoint_restore" || digest !== r.expectedDigest) fail("checkpoint_preview_changed");
  if (!changes.some(item => item.action !== "skip")) return result;
  const c = await snapshot();
  const abandon = async (code: "checkpoint_partial" | "checkpoint_conflict") => {
    validate();
    await prune(dir, state, state.entries);
    return { ...result, code };
  };
  if (c.excludedCount) return abandon("checkpoint_partial");
  for (const { path: name } of changes) {
    if (c.files.get(name) !== current.get(name)) conflicts.push(name);
    if (before.has(name)) c.files.set(name, before.get(name)!); else c.files.delete(name);
  }
  if (conflicts.length) return abandon("checkpoint_conflict");
  const undo: Entry = {
    state: "undo", requestId: "undo:" + digest, workspaceEpoch: state.epoch + 1, checkpointId: randomUUID(),
    createdAt: Date.now(), beforeTree: c.tree, afterTree: await writeTree(run, c.files), coverage: "complete", excludedCount: 0,
  };
  validate();
  for (const { path: name } of changes) if (live.read(name)?.value !== current.get(name)) conflicts.push(name);
  if (conflicts.length) return abandon("checkpoint_conflict");
  if (await usage(dir) > PROJECT) {
    validate();
    await prune(dir, state, state.entries);
    fail("checkpoint_quota_exceeded");
  }
  state.journal = { undo, digest, checkpointId: r.checkpointId };
  persist();
  await finish();
  return { ...result, workspaceEpoch: state.epoch, restored: state.restored, undoId: undo.checkpointId };
}

export function runShadowCheckpoint(registry: ProjectDirectoryRegistry, req: Request): Promise<Result> {
  const root = base(registry);
  return exclusive(root, async () => {
    if (req.action === "checkpoint_list" || req.action === "checkpoint_restore" || req.action === "checkpoint_preview") {
      if (!registry.checkpointsEnabled()) fail("checkpoint_trust_required");
      await maintain(root);
    }
    const result = await execute(registry, req);
    if ((req.action === "checkpoint_seal" && result.checkpoint) || result.undoId) await maintain(root);
    return result;
  });
}
function scope(g: ProjectDirectoryGrant) {
  return { projectId: g.projectId, workspaceDir: g.workspaceDir, directoryId: g.directoryId, grantRevision: g.revision };
}
export async function sealShadowWriter(registry: ProjectDirectoryRegistry, grant: ProjectDirectoryGrant, requestId: string) {
  if (!registry.isCurrentGrant(grant) || !stat(path.join(base(registry), grant.directoryId))) return;
  await runShadowCheckpoint(registry, { ...scope(grant), action: "checkpoint_seal", workspaceEpoch: 0, requestId });
}
export async function beginShadowWriter(registry: ProjectDirectoryRegistry, grant: ProjectDirectoryGrant, input: WorkspaceWriter) {
  const result = await runShadowCheckpoint(registry, { ...scope(grant), action: "checkpoint_begin", ...input });
  if (result.checkpoint && result.checkpoint.state !== "open") fail("checkpoint_writer_finished");
  return async () => { if (result.checkpoint) await sealShadowWriter(registry, grant, input.requestId); };
}
