import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MCP_ARCHIVE_LINE_WIDTH, mcpTextBudget } from "@kulo/protocol";
import { ephemeralDatabaseLifetime, HUB_EPHEMERAL_DATABASES, isProtectedDatabase } from "./core/protected-sqlite.js";
import { SqliteDb } from "./core/sqlite-db.js";

const MiB = 1024 * 1024, CHUNK = 64 * 1024, TTL = 24 * 60 * 60 * 1000;
const ENTRY = 8 * MiB, SESSION = 32 * MiB, TOTAL = 256 * MiB;
const randomId = () => randomBytes(16).toString("base64url");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const present = (s: unknown): s is string => typeof s === "string" && s.length <= 512 && !!s.trim();

export interface ToolArchiveScope {
  conversationId: number;
  ticketId?: string;
  projectId?: string;
  runEpoch: number;
  authorityStamp: string;
  clearEpoch: number;
  nodeId?: string;
}
export interface ToolOutputReadArgs {
  archive_id?: string;
  tool_call_id?: string;
  start_line?: number;
  end_line?: number;
  max_bytes?: number;
}
export type ArchiveReadStatus = "ok" | "expired" | "unavailable_after_failover" | "revoked" | "unavailable";
export interface ReadResult {
  status: ArchiveReadStatus;
  hint?: string;
  archive_id?: string;
  text?: string;
  start_line?: number;
  end_line?: number;
  line_count?: number;
  source_line?: number;
  segment?: number;
  truncated?: boolean;
  next_line?: number;
}
interface Input {
  toolName: string; toolCallId: string; text: string; inputEntryId?: number; resultEntryId?: number;
}
interface Meta {
  archive_id: string; line_count: number; bytes: number; line_index: Buffer;
  tool_call_id: string; created_at: number; expires_at: number;
  scope_id: string; node_id: string; cache_epoch: string;
}
interface Chunk { first_line: number; byte_offset: number; payload: Buffer }
interface Pending extends Meta {
  input: Omit<Input, "text">; chunks: Chunk[]; conversationId: number;
}
const revoked = { status: "revoked" } as const;
const missing = { status: "unavailable" } as const;
const expired = { status: "expired" } as const;
const moved = { status: "unavailable_after_failover", hint: "原始输出未随主备切换保留，请按需重新读取。" } as const;

// Scope values come exclusively from the live caller, never the read arguments.
// The tag in the reference lets us reject a revoked scope even after a failover.
function scopeId(s: ToolArchiveScope) {
  if (!positive(s.conversationId) || !present(s.authorityStamp) || !Number.isSafeInteger(s.clearEpoch) || s.clearEpoch < 0 ||
      !Number.isSafeInteger(s.runEpoch) || s.runEpoch < 0 ||
      [s.projectId, s.ticketId, s.nodeId].some(id => id !== undefined && !present(id))) return;
  return digest([s.conversationId, s.ticketId, s.projectId, s.runEpoch, s.authorityStamp, s.clearEpoch]);
}

const schema = `
CREATE TABLE IF NOT EXISTS tool_outputs (
  archive_id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, input_entry_id INTEGER, result_entry_id INTEGER,
  tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, ticket_id TEXT, project_id TEXT, run_epoch INTEGER NOT NULL,
  authority_stamp TEXT NOT NULL, clear_epoch INTEGER NOT NULL, scope_id TEXT NOT NULL,
  node_id TEXT NOT NULL, cache_epoch TEXT NOT NULL, bytes INTEGER NOT NULL,
  line_count INTEGER NOT NULL, line_index BLOB NOT NULL,
  created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS by_call ON tool_outputs(conversation_id, tool_call_id, scope_id);
CREATE INDEX IF NOT EXISTS by_expiry ON tool_outputs(expires_at);
CREATE INDEX IF NOT EXISTS by_access ON tool_outputs(last_accessed_at);
CREATE TABLE IF NOT EXISTS tool_output_chunks (
  archive_id TEXT NOT NULL REFERENCES tool_outputs(archive_id) ON DELETE CASCADE,
  chunk_no INTEGER NOT NULL, first_line INTEGER NOT NULL, last_line INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(archive_id, chunk_no)
) WITHOUT ROWID;`;

// Count UTF-8 code points at leading bytes. A physical newline immediately
// following 240 points closes that line without adding a phantom segment.
function walkLines(
  data: Buffer, from: number, final: boolean,
  visit: (start: number, end: number, wrap: boolean) => boolean,
) {
  let start = from, width = 0;
  for (let i = from; i < data.length; i++) {
    const b = data[i]!;
    if (b === 10) {
      if (!visit(start, i > start && data[i - 1] === 13 ? i - 1 : i, false)) return;
      start = i + 1;
      width = 0;
    } else if ((b & 0xc0) !== 0x80 && !(b === 13 && data[i + 1] === 10)) {
      if (width === MCP_ARCHIVE_LINE_WIDTH) {
        if (!visit(start, i, true)) return;
        start = i;
        width = 0;
      }
      width++;
    }
  }
  if (final || start < data.length) visit(start, data.length, !final);
}

// Sparse checkpoints [virtual line, original line, segment, UTF-8 byte offset].
// Record every long-line split and at least every 256th line. Even 8 MiB of
// blank lines needs only 512 KiB of index. Chunks are views of a single buffer.
function layout(data: Buffer) {
  let line = 0, original = 1, segment = 1, chunkOffset = 0, chunkLine = 1;
  const chunks: Chunk[] = [], points: number[] = [];
  const cut = (end: number) => {
    chunks.push({ first_line: chunkLine, byte_offset: chunkOffset, payload: data.subarray(chunkOffset, end) });
    chunkOffset = end;
    chunkLine = line;
  };
  walkLines(data, 0, true, (start, _, wrap) => {
    line++;
    if (start - chunkOffset >= CHUNK && start < data.length) cut(start);
    if (segment > 1 || (line - 1) % 256 === 0) points.push(line, original, segment, start);
    if (wrap) segment++;
    else { original++; segment = 1; }
    return true;
  });
  cut(data.length);
  const index = Buffer.allocUnsafe(points.length * 4);
  points.forEach((n, i) => index.writeUInt32LE(n, i * 4));
  return { line_count: line, line_index: index, chunks };
}

function render(
  row: Meta, first: number, last: number, limit: number, load: (start: number) => Iterable<Chunk>,
  inlineBytes?: number,
): ReadResult {
  if (first > row.line_count) return missing;
  const idx = row.line_index;
  let left = 0, right = idx.length / 16;
  while (left + 1 < right) {
    const mid = (left + right) >>> 1;
    if (idx.readUInt32LE(mid * 16) <= first) left = mid;
    else right = mid;
  }
  const p = left * 16, offset = idx.readUInt32LE(p + 12);
  let line = idx.readUInt32LE(p), original = idx.readUInt32LE(p + 4), segment = idx.readUInt32LE(p + 8);
  const lines: string[] = [];
  let truncated = false;
  for (const chunk of load(line)) {
    const buf = chunk.payload;
    walkLines(buf, Math.max(0, offset - chunk.byte_offset), chunk.byte_offset + buf.length === row.bytes, (start, end, wrap) => {
      if (line >= first) {
        // Archive lines are bounded segments, not necessarily physical lines.
        // MCP continuation pages concatenate verbatim, including real CR/LF
        // separators but never adding newlines to the middle of long JSON.
        if (inlineBytes !== undefined) {
          if (!wrap && end < buf.length) end += buf[end] === 13 ? 2 : 1;
        } else if (lines.length) limit--;
        if (end - start > limit) {
          truncated = true;
          // A client paging by line cannot resume inside a partial first line.
          // Keep the historical byte-limited preview only for local callers.
          if (lines.length || inlineBytes !== undefined) return false;
          end = start + limit;
          while (end > start && (buf[end]! & 0xc0) === 0x80) end--;
        }
        lines.push(buf.toString("utf8", start, end));
        limit -= end - start;
      } else if (wrap) segment++;
      else { original++; segment = 1; }
      return !truncated && ++line <= last;
    });
    if (truncated || line > last) break;
  }
  if (!lines.length && !truncated) return missing;
  const page = (n: number): ReadResult => {
    const more = inlineBytes !== undefined && first + n <= row.line_count;
    return {
      status: "ok", archive_id: row.archive_id, text: lines.slice(0, n).join(inlineBytes === undefined ? "\n" : ""),
      start_line: first, end_line: first + n - 1, line_count: row.line_count,
      source_line: original, segment, truncated: truncated || more,
      ...(more && { next_line: first + n }),
    };
  };
  const full = page(lines.length);
  if (inlineBytes === undefined || (lines.length && Buffer.byteLength(JSON.stringify(full)) <= inlineBytes)) return full;
  // Bound the actual escaped page including the receipt, not just its text.
  let low = 0, high = lines.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (Buffer.byteLength(JSON.stringify(page(mid))) <= inlineBytes) low = mid;
    else high = mid;
  }
  return low ? page(low) : {
    status: "unavailable", truncated: true, hint: "No complete segment fits. Omit max_bytes or increase the read limit.",
  };
}

function nextAccess(db: DatabaseSync, now: number) {
  const last = db.prepare("SELECT max(last_accessed_at) AS last FROM tool_outputs").get()?.last;
  return typeof last === "number" ? Math.max(last + 1, now) : now;
}

function save(db: DatabaseSync, s: ToolArchiveScope, rows: Pending[], now: number) {
  db.prepare("DELETE FROM tool_outputs WHERE expires_at <= ?").run(now);
  const lastAccess = nextAccess(db, now);
  const meta = db.prepare(`INSERT INTO tool_outputs (
      archive_id, conversation_id, input_entry_id, result_entry_id, tool_call_id, tool_name,
      ticket_id, project_id, run_epoch, authority_stamp, clear_epoch, scope_id, node_id, cache_epoch,
      bytes, line_count, line_index, created_at, last_accessed_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const chunk = db.prepare("INSERT INTO tool_output_chunks VALUES (?, ?, ?, ?, ?, ?)");
  for (const row of rows) {
    const m = row.input;
    meta.run(row.archive_id, s.conversationId, m.inputEntryId ?? null, m.resultEntryId ?? null, row.tool_call_id, m.toolName,
      s.ticketId ?? null, s.projectId ?? null, s.runEpoch, s.authorityStamp, s.clearEpoch, row.scope_id, row.node_id, row.cache_epoch,
      row.bytes, row.line_count, row.line_index, row.created_at, lastAccess, row.expires_at);
    row.chunks.forEach((c, i, all) => chunk.run(row.archive_id, i, c.first_line,
      (all[i + 1]?.first_line ?? (row.line_count + 1)) - 1, c.byte_offset, c.payload));
  }
  // Evict whole results, oldest access first. Cascades erase all their chunks.
  for (const local of [true, false]) {
    db.prepare(`DELETE FROM tool_outputs WHERE archive_id IN (
      SELECT archive_id FROM (
        SELECT archive_id, sum(bytes) OVER (ORDER BY last_accessed_at DESC, rowid DESC) used
        FROM tool_outputs ${local ? "WHERE conversation_id = ?" : ""}
      ) WHERE used > ?
    )`).run(...(local ? [s.conversationId, SESSION] : [TOTAL]));
  }
}

function reference({ archive_id, line_count, bytes }: Meta) {
  return { archive_id, line_count, bytes };
}

class ToolOutputArchive {
  readonly #file: string;
  readonly #pending = new Map<string, Pending[]>();
  #epoch?: string;
  #published = false;
  #timer?: NodeJS.Timeout;
  #nextExpiry = Infinity;

  constructor(dir: string, private lifetime?: AbortSignal) {
    this.#file = join(dir, HUB_EPHEMERAL_DATABASES[0]);
    lifetime?.addEventListener("abort", () => {
      clearTimeout(this.#timer);
      for (const key of this.#pending.keys()) this.discard(key);
    }, { once: true });
    this.#published = existsSync(this.#file);
    if (lifetime && this.#published) this.#expireAt(Date.now());
  }

  #ready() {
    return this.lifetime && !this.lifetime.aborted && isProtectedDatabase(this.#file);
  }

  // Never hold a database handle past the end of a synchronous operation.
  // Data swap and standby promotion can then safely remove all local artifacts.
  #withDb<T>(write: boolean, run: (db: DatabaseSync) => T) {
    if (!this.#ready()) throw new Error("Archive locked.");
    const sqlite = new SqliteDb({ filePath: this.#file, secureDelete: true, wal: false, readOnly: !write, busyTimeoutMs: 100 });
    try {
      if (!write) return run(sqlite.db);
      sqlite.exec(schema);
      return sqlite.transaction(run);
    } finally { sqlite.close(); }
  }

  #generation() {
    if (this.#published && !existsSync(this.#file)) {
      for (const key of this.#pending.keys()) this.discard(key);
      this.#published = false;
      this.#epoch = undefined;
    }
    if (!this.#epoch) {
      const prior = existsSync(this.#file)
        ? this.#withDb(false, db => db.prepare("SELECT cache_epoch FROM tool_outputs LIMIT 1").get()?.cache_epoch)
        : undefined;
      this.#epoch = typeof prior === "string" ? prior : randomId();
    }
    return this.#epoch;
  }

  #expireAt(deadline: number) {
    if (deadline >= this.#nextExpiry) return;
    this.#nextExpiry = deadline;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#nextExpiry = Infinity;
      const now = Date.now();
      for (const [turnKey, rows] of this.#pending) {
        if (rows[0]!.expires_at <= now) this.discard(turnKey);
        else this.#expireAt(rows[0]!.expires_at);
      }
      if (!this.#ready() || !existsSync(this.#file)) return;
      try {
        const next = this.#withDb(true, db => {
          db.prepare("DELETE FROM tool_outputs WHERE expires_at <= ?").run(now);
          return db.prepare("SELECT min(expires_at) AS next FROM tool_outputs").get()?.next;
        });
        if (typeof next === "number") this.#expireAt(next);
      } catch { console.warn("Tool output expiration failed."); }
    }, Math.max(0, deadline - Date.now())).unref();
  }

  // Only the caller's verified, redacted text is accepted. No file, row or
  // SQLite transaction is created for the pending turn.
  stage(scope: ToolArchiveScope, turnKey: string, result: Input) {
    const tag = scopeId(scope);
    if (!this.#ready() || !present(turnKey)) return;
    const { text, toolName, toolCallId, inputEntryId, resultEntryId } = result;
    const input = { toolName, toolCallId, inputEntryId, resultEntryId };
    if (!tag || !present(input.toolCallId) || !present(input.toolName) ||
        "privateIds" in result || "privateContext" in result || "privateHealth" in result || "excludeFromMemory" in result ||
        /health|private|history|memory|credential|auth|login|password|secret|token|keychain|vault|cookie|session|pairing|tool_output_read|kulo_batch_read/i.test(input.toolName) ||
        /"(?:privateIds|privateContext|privateHealth|excludeFromMemory)\\?"\s*:/.test(text)) {
      this.discard(turnKey);
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (!bytes || bytes > ENTRY) return;
    let epoch: string;
    try { epoch = this.#generation(); }
    catch { console.warn("Tool output cache unavailable."); return; }
    const node = digest(scope.nodeId ?? epoch), now = Date.now();
    const batch = this.#pending.get(turnKey) ?? [];
    if (batch.some(r => r.scope_id !== tag || r.node_id !== node || r.cache_epoch !== epoch || r.expires_at <= now)) {
      this.discard(turnKey);
      return;
    }
    const repeated = batch.find(r => r.tool_call_id === input.toolCallId && r.input.inputEntryId === input.inputEntryId &&
      r.input.resultEntryId === input.resultEntryId && r.input.toolName === input.toolName);
    if (repeated) {
      if (repeated.bytes !== bytes) return;
      const check = Buffer.from(text);
      try {
        if (repeated.chunks.every(c => c.payload.equals(check.subarray(c.byte_offset, c.byte_offset + c.payload.length)))) {
          return reference(repeated);
        }
        return;
      } finally { check.fill(0); }
    }
    let session = bytes, total = bytes, count = 1;
    for (const rows of this.#pending.values()) for (const r of rows) {
      if (r.conversationId === scope.conversationId) session += r.bytes;
      total += r.bytes;
      count++;
    }
    if (session > SESSION || total > 2 * SESSION || count > 512) return;
    const row: Pending = {
      archive_id: ["to", tag, node, epoch, now + TTL, randomId()].join("."), input, tool_call_id: input.toolCallId,
      conversationId: scope.conversationId, scope_id: tag, node_id: node, cache_epoch: epoch, created_at: now,
      expires_at: now + TTL, bytes, ...layout(Buffer.from(text)),
    };
    batch.push(row);
    this.#pending.set(turnKey, batch);
    this.#expireAt(row.expires_at);
    return reference(row);
  }

  discard(turnKey: string) {
    for (const row of this.#pending.get(turnKey) ?? []) {
      for (const c of row.chunks) c.payload.fill(0);
      row.line_index.fill(0);
    }
    this.#pending.delete(turnKey);
  }

  finish(scope: ToolArchiveScope, turnKey: string, results?: ReadonlyMap<string, number>): number {
    const rows = this.#pending.get(turnKey);
    if (!rows) return 0;
    try {
      const now = Date.now(), tag = scopeId(scope);
      if (!this.#ready() || (this.#published && !existsSync(this.#file)) || rows.some(r => r.scope_id !== tag || r.cache_epoch !== this.#epoch ||
          r.node_id !== digest(scope.nodeId ?? this.#epoch) || r.expires_at <= now)) return 0;
      // Durable assigns result entry IDs only after the tool hook has
      // returned. Commit only references that actually reached this turn.
      if (results) {
        for (const row of rows) {
          const entryId = results.get(row.archive_id);
          if (!entryId || !positive(entryId)) return 0;
          row.input.resultEntryId = entryId;
        }
      }
      this.#withDb(true, db => save(db, scope, rows, now));
      this.#published = true;
      return rows.length;
    } catch { console.warn("Tool output cache write failed."); return 0; }
    finally { this.discard(turnKey); }
  }

  // One read-only lookup per pressured request. Only rows bound to the exact
  // Durable result can replace text. Never trust a tool's own marker,
  // refresh its TTL, or affect LRU order merely because it is still in history.
  references(scope: ToolArchiveScope, staged?: { turnKey: string; results: ReadonlyMap<string, number> }) {
    const tag = scopeId(scope);
    const refs = new Map<number, { archive_id: string; line_count: number; bytes: number; tool_call_id: string; tool_name: string }>();
    if (!tag || !this.#ready()) return refs;
    try {
      const epoch = this.#generation(), node = digest(scope.nodeId ?? epoch), now = Date.now();
      if (staged) for (const row of this.#pending.get(staged.turnKey) ?? []) {
        const entry = staged.results.get(row.archive_id);
        if (entry && row.scope_id === tag && row.node_id === node && row.cache_epoch === epoch && row.expires_at > now) {
          refs.set(entry, { ...reference(row), tool_call_id: row.tool_call_id, tool_name: row.input.toolName });
        }
      }
      if (!existsSync(this.#file)) return refs;
      this.#withDb(false, db => {
        const rows = db.prepare(`SELECT result_entry_id, archive_id, line_count, bytes, tool_call_id, tool_name
          FROM tool_outputs WHERE conversation_id=? AND scope_id=? AND node_id=? AND cache_epoch=?
          AND expires_at>? AND result_entry_id IS NOT NULL`).iterate(scope.conversationId, tag, node, epoch, now);
        for (const row of rows) {
          if (typeof row.result_entry_id === "number" && positive(row.result_entry_id)) refs.set(row.result_entry_id, {
            archive_id: String(row.archive_id), line_count: Number(row.line_count), bytes: Number(row.bytes),
            tool_call_id: String(row.tool_call_id), tool_name: String(row.tool_name),
          });
        }
      });
    } catch {
      refs.clear();
      console.warn("Tool output reference lookup failed.");
    }
    return refs;
  }

  read(scope: ToolArchiveScope, args: ToolOutputReadArgs, turnKey?: string, inlineBytes?: number): ReadResult {
    const tag = scopeId(scope);
    if (!tag) return revoked;
    // The storage block size only governs local reads. A negotiated MCP page
    // can span several indexed blocks, stopping at a complete virtual line.
    const budget = inlineBytes === undefined ? undefined : mcpTextBudget(inlineBytes);
    const { archive_id: id, tool_call_id: call, start_line: start = 1,
      end_line: end = budget === undefined ? start + 199 : Number.MAX_SAFE_INTEGER, max_bytes: max = budget ?? 16384 } = args;
    if (!positive(start) || !positive(end) || end < start || !positive(max) ||
        !(present(id) && call === undefined || present(call) && id === undefined)) return missing;
    const limit = Math.min(max, budget ?? CHUNK), now = Date.now();
    if (id && !/^to\.[\w-]{43}\.[\w-]{43}\.[\w-]{22}\.\d{1,16}\.[\w-]{22}$/.test(id)) return missing;
    const [, stamp, owner, generation, expiry] = id?.split(".") ?? [];
    if (id && stamp !== tag) return revoked;
    if (id && scope.nodeId && digest(scope.nodeId) !== owner) return moved;
    if (id && Number(expiry) <= now) return expired;
    if (id && (this.lifetime?.aborted || (!this.lifetime && !existsSync(this.#file)))) return moved;
    if (!this.#ready()) return missing;
    try {
      const epoch = this.#generation(), node = digest(scope.nodeId ?? epoch);
      if (id && (generation !== epoch || owner !== node)) return moved;
      const staged = (turnKey && this.#pending.get(turnKey) || []).filter(r => id ? r.archive_id === id : r.tool_call_id === call);
      if (staged.length > 1) return missing;
      const row = staged[0];
      if (row) {
        if (row.scope_id !== tag) return revoked;
        if (row.cache_epoch !== epoch || row.node_id !== node) return moved;
        if (row.expires_at <= now) return expired;
        return render(row, start, end, limit, line =>
          row.chunks.filter((_, i, all) => (all[i + 1]?.first_line ?? Infinity) > line), budget);
      }
      if (!existsSync(this.#file)) return missing;
      return this.#withDb(true, db => {
        const results = (id ? db.prepare("SELECT * FROM tool_outputs WHERE archive_id=?").all(id)
          : db.prepare("SELECT * FROM tool_outputs WHERE conversation_id=? AND tool_call_id=? ORDER BY scope_id=? DESC LIMIT 2")
            .all(scope.conversationId, call!, tag)) as unknown as Meta[];
        const item = results[0];
        if (!item || results[1]?.scope_id === tag) return missing;
        if (item.scope_id !== tag) return revoked;
        if (item.cache_epoch !== epoch || item.node_id !== node) return moved;
        if (item.expires_at <= now) return expired;
        const page = render(item, start, end, limit, line =>
          db.prepare(`SELECT byte_offset, first_line, payload FROM tool_output_chunks
            WHERE archive_id=? AND last_line>=? AND first_line<=? ORDER BY chunk_no`)
            .iterate(item.archive_id, line, end) as unknown as Iterable<Chunk>, budget);
        if (page.status === "ok") db.prepare("UPDATE tool_outputs SET last_accessed_at=? WHERE archive_id=?").run(nextAccess(db, now), item.archive_id);
        return page;
      });
    } catch { console.warn("Tool output cache read failed."); return missing; }
  }
}

const stores = new WeakMap<AbortSignal, ToolOutputArchive>();
function currentStore(dir: string) {
  const owner = ephemeralDatabaseLifetime(dir);
  if (!owner) return;
  let store = stores.get(owner);
  if (!store) { store = new ToolOutputArchive(dir, owner); stores.set(owner, store); }
  return store;
}

type Archive = Pick<ToolOutputArchive, "stage" | "discard" | "finish" | "read" | "references">;
export function toolOutputArchive(stateDir: string): Archive {
  const dir = resolve(stateDir);
  // Extensions may be constructed before unlock. Bind once when the key
  // becomes available, and never carry an old turn into a later registration.
  let owner = currentStore(dir);
  const bind = () => owner ??= currentStore(dir);
  return owner ?? {
    stage: (...args) => bind()?.stage(...args),
    discard: (...args) => bind()?.discard(...args),
    finish: (...args) => bind()?.finish(...args) ?? 0,
    references: (...args) => bind()?.references(...args) ?? new Map(),
    read: (...args) => (bind() ?? new ToolOutputArchive(dir)).read(...args),
  };
}
