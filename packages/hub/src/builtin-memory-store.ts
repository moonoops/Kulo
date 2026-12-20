/**
 * Local-first built-in memory SQLite store (`memory.sqlite`, Node 22 `node:sqlite`)
 * plus tokenization, FTS5 query construction, vector math, and RRF ranking.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  BuiltinMemoryCategory, BuiltinMemoryDurability, BuiltinMemoryEvidenceLevel,
  BuiltinMemoryScopeKind, BuiltinMemorySource, BuiltinMemoryStatus, MemoryBank,
} from "@kulo/protocol";
import { stripStructuredQueryPrefixes } from "./builtin-memory-entries.js";
import { SerialQueue } from "./core/json-store.js";
import { SqliteDb } from "./core/sqlite-db.js";
import { compact } from "./core/validation.js";
import { matchesForgottenTerm } from "./personality.js";
import type { BuiltinMemoryRetainInput } from "./summary-source-doc.js";
export type { BuiltinMemoryRetainInput } from "./summary-source-doc.js";

const DAY_MS = 86_400_000, SCHEMA_VERSION = 1, MAX_ACTIVE_PER_BANK = 5_000;
const FTS_LIMIT = 36, EXACT_LIMIT = 24, VECTOR_LIMIT = 36, VECTOR_MIN_COSINE = 0.52, MAX_PER_REPLY_CHUNKS = 2;
const PURE_CHITCHAT_RE = /^(?:好|好的|好呀|好哒|行|行吧|可以|收到|明白|知道了|懂了|嗯|嗯嗯|哦|喔|继续|继续吧|开始吧|谢谢|感谢|多谢|辛苦了|没事|没问题|ok|okay|yes|yeah|yep|no|nope|sure|thanks|thank you|thx|got it|continue|go ahead|done|nice|great|cool)[.!?,。！？，、~～\s]*$/i;

export interface BuiltinMemoryRecallHit {
  id: string; mergedIds: string[]; sourceCount: number; bank: MemoryBank; scopeKind: BuiltinMemoryScopeKind;
  projectId?: string; topicId?: string; category: BuiltinMemoryCategory; durability: BuiltinMemoryDurability;
  evidenceLevel: BuiltinMemoryEvidenceLevel; content: string; score: number; exactHit: boolean; createdAt: number; updatedAt: number;
}
export interface ScorableMemoryRow {
  id: string; bank: MemoryBank; scope_kind: BuiltinMemoryScopeKind; project_id: string | null; topic_id: string | null;
  category: BuiltinMemoryCategory; durability: BuiltinMemoryDurability; evidence_level: BuiltinMemoryEvidenceLevel;
  importance: number; content: string; content_hash: string; embedding: Uint8Array | null; created_at: number; updated_at: number;
  conversation_id?: number | null; source_id?: string | null; source_entry_id?: number | null;
}

export const normalizeMemoryText = (raw: string): string => raw.normalize("NFKC").replace(/\s+/g, " ").trim();
export const computeMemoryContentHash = (content: string): string =>
  createHash("sha256").update(normalizeMemoryText(content).toLocaleLowerCase("en-US")).digest("hex");

export function tokenizeForMemoryFts(raw: string, maxTokens = 160): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const push = (tok: string) => {
    const clean = tok.replace(/["*:^()[\]{}]/g, "").trim();
    if (clean && !seen.has(clean) && out.length < maxTokens) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const [seg] of raw.normalize("NFKC").toLocaleLowerCase("en-US").matchAll(/[a-z0-9_]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    if (out.length >= maxTokens) break;
    if (/^[a-z0-9_]+$/.test(seg)) {
      push(seg);
      if (seg.includes("_")) seg.split("_").forEach((p) => { if (p.length >= 2) push(p); });
      continue;
    }
    const chars = [...seg];
    if (chars.length === 1) push(chars[0]!);
    else for (let i = 0; i < chars.length - 1; i++) push(chars[i]! + chars[i + 1]!);
  }
  return out;
}

export { stripStructuredQueryPrefixes } from "./builtin-memory-entries.js";

/** Bare calendar years (`1900..2099`), calendar dates, and clock times are temporal metadata, not exact identifiers. */
const TEMPORAL_TOKEN_RE = /^(?:(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])(?:[-/.](?:0?[1-9]|[12]\d|3[01]))?(?:t\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?|(?:0?[1-9]|[12]\d|3[01])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:19|20)\d{2}|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|(?:19|20)\d{2})$/;
export const isTemporalMemoryToken = (tok: string): boolean => TEMPORAL_TOKEN_RE.test(tok);

export function extractMemoryIdentifiers(raw: string, maxItems = 48): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const stripped = stripStructuredQueryPrefixes(raw);
  for (const [hit] of stripped.normalize("NFKC").toLocaleLowerCase("en-US").matchAll(/(?:[a-z0-9_.-]+\/[a-z0-9_./-]+|[a-z0-9_]+(?:[.:-][a-z0-9_]+)+|[a-z]+(?:\+\+|#)|\b\d{3,5}\b)/gi)) {
    if (out.length >= maxItems) break;
    const clean = hit.replace(/^[,.;:!?()[\]{}<>"'`]+|[,.;:!?()[\]{}<>"'`]+$/g, "");
    if (clean.length >= 2 && clean.length <= 160 && !seen.has(clean) && !TEMPORAL_TOKEN_RE.test(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const MEMORY_FTS_STOPWORDS = new Set([
  "am", "an", "and", "any", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "for", "from", "had", "has", "have", "he",
  "her", "here", "hers", "him", "his", "how", "if", "in", "into", "is", "it", "its",
  "just", "me", "might", "mine", "must", "my", "no", "not", "of", "on", "or", "our",
  "ours", "shall", "she", "should", "so", "some", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "those", "to", "too", "very",
  "was", "we", "were", "what", "when", "where", "which", "who", "whom", "why",
  "will", "with", "would", "you", "your", "yours",
]);

export function buildSafeFtsMatchQuery(query: string): string | null {
  const stripped = stripStructuredQueryPrefixes(query);
  const raw = tokenizeForMemoryFts(stripped, 48).map((t) => t.replace(/"/g, "").trim()).filter(Boolean);
  if (!raw.length) return null;
  const filtered = raw.filter((t) => !MEMORY_FTS_STOPWORDS.has(t));
  const tokens = (filtered.length ? filtered : raw).slice(0, 24);
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

export function l2Normalize(vec: Float32Array): Float32Array | null {
  let sum = 0;
  for (const v of vec) sum += v * v;
  if (!Number.isFinite(sum) || sum <= 1e-12) return null;
  const inv = 1 / Math.sqrt(sum);
  return Float32Array.from(vec, (v) => v * inv);
}

const float32ToBlob = (vec: Float32Array): Uint8Array => new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
const blobToFloat32 = (blob: Uint8Array): Float32Array | null =>
  blob.byteLength && blob.byteLength % 4 === 0 ? new Float32Array(new Uint8Array(blob).buffer) : null;
function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

export function isChitchatRecallQuery(raw: string): boolean {
  const clean = normalizeMemoryText(stripStructuredQueryPrefixes(raw));
  return !clean || PURE_CHITCHAT_RE.test(clean) || [...clean].length < 2
    || !/[a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/iu.test(clean);
}

const RE_ASSISTANT_PREFIX_RE = /^\(Re:\s*([^)\n]{1,200})\)\s*Assistant:/i;
const ASSISTANT_TURN_PREFIX_RE = /^(?:\(Re:[^)\n]*\)\s*)?Assistant:/i;
const CHUNK_SOURCE_ID_RE = /^(.+?)(?::(?:chunk|part|c)\d+|#\d+)$/i;

function assistantReplyDiversityKey(row: Pick<ScorableMemoryRow, "content" | "conversation_id" | "source_id" | "source_entry_id">): string | undefined {
  const trimmed = row.content.trimStart();
  const reHit = trimmed.match(RE_ASSISTANT_PREFIX_RE);
  if (reHit) return `re:${reHit[1]!.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US")}`;
  if (!ASSISTANT_TURN_PREFIX_RE.test(trimmed)) return undefined;
  if (row.source_entry_id != null && row.conversation_id != null) return `entry:${row.conversation_id}:${row.source_entry_id}`;
  const srcHit = row.source_id?.match(CHUNK_SOURCE_ID_RE);
  if (srcHit) return `src:${srcHit[1]!}`;
  return undefined;
}

export function rankAndFoldAuthorizedCandidates(input: {
  rows: Iterable<ScorableMemoryRow>;
  ftsRankMap: ReadonlyMap<string, number>; vecRankMap: ReadonlyMap<string, number>;
  exactHitIds: ReadonlySet<string>; effectiveProjectById: ReadonlyMap<string, string | undefined>;
  callerRole: "router" | "worker"; bank: MemoryBank; projectId?: string; topicId?: string; limit: number; now: number;
  onTotalMatched?: (total: number) => void;
}): BuiltinMemoryRecallHit[] {
  const scored = [...input.rows].map((row) => {
    const vecRank = input.vecRankMap.get(row.id), ftsRank = input.ftsRankMap.get(row.id);
    const exactHit = input.exactHitIds.has(row.id), effProj = input.effectiveProjectById.get(row.id);
    const rrf = (vecRank ? 0.55 / (60 + vecRank) : 0) + (ftsRank ? 0.45 / (60 + ftsRank) : 0);
    const boost = input.topicId && row.topic_id === input.topicId ? 1.2
      : input.projectId && effProj === input.projectId ? 1.15
      : row.scope_kind === "global" ? 1.0
      : input.bank === "private" && !input.projectId && !effProj && row.scope_kind === "topic" ? 0.92
      : input.bank === "private" && input.callerRole === "router" ? 0.75 : 1.0;
    const fresh = row.durability === "permanent" ? 1.0 : Math.max(0.55, Math.exp(-Math.max(0, (input.now - row.updated_at) / DAY_MS) / 45));
    return {
      row, exactHit, effProj, freshTopFts: row.embedding === null && ftsRank === 1,
      score: (rrf + (exactHit ? 0.012 : 0)) * boost * fresh * (0.8 + 0.2 * row.importance),
    };
  }).sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at);

  type OrderedHit = BuiltinMemoryRecallHit & { _g: boolean; _rk?: string };
  const byHash = new Map<string, OrderedHit>();
  const ordered: OrderedHit[] = [];
  for (const { row, exactHit, effProj, freshTopFts, score } of scored) {
    const cur = byHash.get(row.content_hash);
    if (cur) {
      cur.mergedIds.push(row.id);
      cur.sourceCount += 1;
      if (exactHit) cur.exactHit = true;
      if (exactHit || freshTopFts) cur._g = true;
      continue;
    }
    const hit: OrderedHit = compact({
      id: row.id, mergedIds: [row.id], sourceCount: 1, bank: row.bank, scopeKind: row.scope_kind,
      projectId: effProj, topicId: row.topic_id || undefined, category: row.category,
      durability: row.durability, evidenceLevel: row.evidence_level, content: row.content,
      score, exactHit, createdAt: row.created_at, updatedAt: row.updated_at,
      _g: exactHit || freshTopFts, _rk: assistantReplyDiversityKey(row),
    });
    byHash.set(row.content_hash, hit);
    ordered.push(hit);
  }
  input.onTotalMatched?.(ordered.length);
  const primary: OrderedHit[] = [], overflow: OrderedHit[] = [];
  const replyCounts = new Map<string, number>();
  for (const hit of ordered) {
    if (primary.length >= input.limit) { overflow.push(hit); continue; }
    if (hit._rk) {
      const cnt = replyCounts.get(hit._rk) ?? 0;
      if (cnt >= MAX_PER_REPLY_CHUNKS) { overflow.push(hit); continue; }
      replyCounts.set(hit._rk, cnt + 1);
    }
    primary.push(hit);
  }
  let selected = primary.length < input.limit ? [...primary, ...overflow.slice(0, input.limit - primary.length)] : primary;
  if (input.limit >= 1 && !selected.some((h) => h._g)) {
    const selectedIds = new Set(selected.map((h) => h.id));
    const g = ordered.find((h) => h._g && !selectedIds.has(h.id));
    if (g) selected = [...selected.slice(0, input.limit - 1), g];
  }
  return selected.map(({ _g: _, _rk: __, ...rest }) => rest);
}

type StoreErrCode = "FORBIDDEN" | "INVALID_ARGUMENT" | "BLOCKED" | "CLOSED" | "UNSUPPORTED_SCHEMA" | "EPOCH_MISMATCH";
export class BuiltinMemoryStoreError extends Error {
  constructor(readonly code: StoreErrCode, message: string) {
    super(message);
    this.name = "BuiltinMemoryStoreError";
  }
}
function fail(code: StoreErrCode, msg: string): never {
  throw new BuiltinMemoryStoreError(code, msg);
}

export interface BuiltinMemoryRetainResult { id: string; seq: number; inserted: boolean; bank: MemoryBank }
export interface BuiltinMemoryTopicLiveState { deleted: boolean; projectId?: string | null }
export interface BuiltinMemoryRecallScope {
  callerRole: "router" | "worker"; bank: MemoryBank; projectId?: string; topicId?: string;
  scopeFilter?: BuiltinMemoryScopeKind; limit?: number; afterMs?: number; beforeMs?: number;
  excludeIds?: ReadonlySet<string>; resolveTopicState?: (topicId: string) => BuiltinMemoryTopicLiveState | undefined;
  excludePrivate?: (content: string, sourceProjectId?: string) => boolean;
  queryVector?: Float32Array; embeddingModel?: string; minCosine?: number; relativeDrop?: number; now?: number;
  onRecallMeta?: (meta: { totalMatched: number; truncated: boolean }) => void;
}
export interface BuiltinMemoryStoreOptions { stateDir: string; fileName?: string }

interface MemoryRow extends ScorableMemoryRow {
  seq: number; conversation_id: number | null; ticket_id: string | null; source: BuiltinMemorySource;
  source_id: string; source_entry_id: number | null; status: BuiltinMemoryStatus; supersedes_id: string | null;
  tokens_text: string; identifiers_text: string; embedding_model: string | null; last_accessed_at: number; access_count: number;
}
interface VectorEntry { id: string; model: string; vector: Float32Array }

const INIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  bank TEXT NOT NULL CHECK (bank IN ('private','shared')),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global','project','topic')),
  project_id TEXT, topic_id TEXT, conversation_id INTEGER, ticket_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('flush','tool','worklog','external_report')),
  source_id TEXT NOT NULL UNIQUE, source_entry_id INTEGER,
  evidence_level TEXT NOT NULL CHECK (evidence_level IN ('user_decision','assistant_proposal','external_reference','ticket_outcome')),
  category TEXT NOT NULL CHECK (category IN ('commitment','decision','fact','worklog')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','resolved','superseded')),
  supersedes_id TEXT, durability TEXT NOT NULL CHECK (durability IN ('permanent','temporary')),
  importance REAL NOT NULL DEFAULT 0.6, content TEXT NOT NULL, tokens_text TEXT NOT NULL,
  identifiers_text TEXT NOT NULL DEFAULT '', content_hash TEXT NOT NULL, embedding BLOB, embedding_model TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, access_count INTEGER NOT NULL DEFAULT 0,
  CHECK ((bank='private' AND scope_kind IN ('global','project','topic')) OR (bank='shared' AND scope_kind='project' AND project_id IS NOT NULL AND length(project_id)>0)),
  CHECK (scope_kind!='topic' OR (topic_id IS NOT NULL AND length(topic_id)>0)),
  CHECK (scope_kind!='project' OR (project_id IS NOT NULL AND length(project_id)>0))
);
CREATE INDEX IF NOT EXISTS idx_memories_bank_active ON memories(bank,status,project_id,scope_kind,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_embed_queue ON memories(embedding_model,updated_at DESC) WHERE status='active';
CREATE INDEX IF NOT EXISTS idx_memories_source_purge ON memories(topic_id,project_id,conversation_id);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED,bank UNINDEXED,tokens_text,tokenize='unicode61 remove_diacritics 2');`;

const sharedNeedsProject = (s: BuiltinMemoryRecallScope) =>
  s.callerRole === "worker" || s.scopeFilter === "project" || (s.scopeFilter === undefined && Boolean(s.projectId));

export class BuiltinMemoryStore {
  readonly #sqlite: SqliteDb;
  readonly #queue = new SerialQueue();
  #closed = false;
  #onWrite?: () => void;
  #vectorCache: Record<MemoryBank, Map<string, VectorEntry> | null> = { private: null, shared: null };

  constructor(options: BuiltinMemoryStoreOptions) {
    this.#sqlite = new SqliteDb({
      filePath: path.join(path.resolve(options.stateDir), options.fileName ?? "memory.sqlite"),
      wal: true, synchronous: "NORMAL", busyTimeoutMs: 5000, secureDelete: true, foreignKeys: true,
      mode: 0o600, dirMode: 0o700, rejectSymlink: false, onOpen: (db) => this.#migrate(db),
    });
  }

  get dbPath(): string { return this.#sqlite.filePath; }
  setOnWrite(hook: (() => void) | undefined): void { this.#onWrite = hook; }
  #hasDb = () => this.#sqlite.isOpen || fs.existsSync(this.#sqlite.filePath);
  #clearCaches = () => { this.#vectorCache = { private: null, shared: null }; };
  #enqueue = <T>(work: () => Promise<T> | T): Promise<T> => this.#queue.run(() => {
    if (this.#closed) fail("CLOSED", "内置记忆库已关闭。");
    return work();
  });
  runExclusiveUnopened = <T>(work: () => Promise<T> | T): Promise<T> => this.#enqueue(() => {
    this.#sqlite.close();
    this.#clearCaches();
    return work();
  });

  #migrate(db: DatabaseSync): void {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    const current = this.#getMetaInt(db, "schema_version");
    if (current > SCHEMA_VERSION) fail("UNSUPPORTED_SCHEMA", `Unsupported memory.sqlite schema version ${current}`);
    if (current < 1) {
      db.exec(INIT_SCHEMA_SQL);
      const set = db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)");
      for (const [k, v] of [["schema_version", String(SCHEMA_VERSION)], ["applied_clear_epoch", "0"], ["embedding_model", ""], ["embedding_dim", "0"], ["last_applied_seq", "0"]] as const) {
        set.run(k, v);
      }
    }
    db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1);");
  }

  #getMetaInt(db: DatabaseSync, key: string): number {
    const n = Number((db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined)?.value ?? NaN);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  }
  #setMeta = (db: DatabaseSync, key: string, value: string) =>
    db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

  #syncFts(db: DatabaseSync, id: string, bank: MemoryBank, status: BuiltinMemoryStatus, tokensText: string): void {
    db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    if (status === "active" && tokensText) db.prepare("INSERT INTO memories_fts(memory_id, bank, tokens_text) VALUES(?, ?, ?)").run(id, bank, tokensText);
  }
  #deleteByIds(db: DatabaseSync, targets: ReadonlyArray<{ id: string; bank: MemoryBank }>): void {
    const delFts = db.prepare("DELETE FROM memories_fts WHERE memory_id = ?"), delMem = db.prepare("DELETE FROM memories WHERE id = ?");
    for (const t of targets) {
      delFts.run(t.id);
      delMem.run(t.id);
      this.#vectorCache[t.bank]?.delete(t.id);
    }
  }
  #deleteTargets(targets: ReadonlyArray<{ id: string; bank: MemoryBank }>): { removedRecords: number; removedIds: string[] } {
    if (!targets.length) return { removedRecords: 0, removedIds: [] };
    this.#sqlite.transaction((db) => this.#deleteByIds(db, targets));
    this.#onWrite?.();
    return { removedRecords: targets.length, removedIds: targets.map((t) => t.id) };
  }
  #execChange(sql: string, ...params: SQLInputValue[]): Promise<number> {
    return this.#enqueue(() => {
      if (!this.#hasDb()) return 0;
      const changed = Number(this.#sqlite.open().prepare(sql).run(...params).changes ?? 0);
      if (changed > 0) this.#onWrite?.();
      return changed;
    });
  }

  #ensureVectorCache(db: DatabaseSync, bank: MemoryBank): Map<string, VectorEntry> {
    if (this.#vectorCache[bank]) return this.#vectorCache[bank]!;
    const map = new Map<string, VectorEntry>();
    const rows = db.prepare("SELECT id, embedding, embedding_model FROM memories WHERE bank = ? AND status = 'active' AND embedding IS NOT NULL AND embedding_model IS NOT NULL")
      .all(bank) as Array<{ id: string; embedding: Uint8Array; embedding_model: string }>;
    for (const r of rows) {
      const v = blobToFloat32(r.embedding);
      if (v) map.set(r.id, { id: r.id, model: r.embedding_model, vector: v });
    }
    return (this.#vectorCache[bank] = map);
  }

  getMetaSnapshot(): Promise<{ appliedClearEpoch: number; lastAppliedSeq: number; activePrivate: number; activeShared: number }> {
    return this.#enqueue(() => {
      if (!this.#hasDb()) return { appliedClearEpoch: 0, lastAppliedSeq: 0, activePrivate: 0, activeShared: 0 };
      const db = this.#sqlite.open();
      const counts = db.prepare("SELECT bank, COUNT(*) AS cnt FROM memories WHERE status = 'active' GROUP BY bank").all() as Array<{ bank: MemoryBank; cnt: number }>;
      return {
        appliedClearEpoch: this.#getMetaInt(db, "applied_clear_epoch"),
        lastAppliedSeq: this.#getMetaInt(db, "last_applied_seq"),
        activePrivate: Number(counts.find((c) => c.bank === "private")?.cnt ?? 0),
        activeShared: Number(counts.find((c) => c.bank === "shared")?.cnt ?? 0),
      };
    });
  }

  async retain(input: BuiltinMemoryRetainInput): Promise<BuiltinMemoryRetainResult> {
    if (input.callerRole === "worker" && input.bank !== "shared") fail("FORBIDDEN", "Worker 禁止写入个人私有记忆库。");
    if (input.callerRole === "router" && input.bank !== "private") fail("FORBIDDEN", "主脑禁止向项目共享记忆库写入内容。");
    const projectId = input.projectId?.trim() || undefined, topicId = input.topicId?.trim() || undefined;
    if (input.bank === "shared" && (!projectId || input.scopeKind !== "project")) fail("FORBIDDEN", "项目共享记忆必须绑定具体项目。");
    if (input.scopeKind === "project" && !projectId) fail("INVALID_ARGUMENT", "项目级记忆缺少 projectId。");
    if (input.scopeKind === "topic" && !topicId) fail("INVALID_ARGUMENT", "话题级记忆缺少 topicId。");
    const content = normalizeMemoryText(input.content), sourceId = input.sourceId.trim();
    if (!content) fail("INVALID_ARGUMENT", "记忆内容不能为空。");
    if (!sourceId) fail("INVALID_ARGUMENT", "记忆来源标识不能为空。");

    const tokensText = tokenizeForMemoryFts(content).join(" "), identifiersText = extractMemoryIdentifiers(content).join(" ");
    const contentHash = computeMemoryContentHash(content);
    const durability: BuiltinMemoryDurability = input.durability ?? (input.category === "commitment" || input.category === "decision" || input.scopeKind === "global" ? "permanent" : "temporary");
    const importance = Math.min(1, Math.max(0.1, input.importance ?? (durability === "permanent" ? 0.75 : 0.55)));
    const status: BuiltinMemoryStatus = input.status ?? "active";
    const normVec = input.embedding ? l2Normalize(input.embedding) : null;
    const embBlob = normVec ? float32ToBlob(normVec) : null, embModel = normVec && input.embeddingModel ? input.embeddingModel : null;

    return this.#enqueue(() => {
      const now = input.now ?? Date.now();
      let recordId = "", seq = 0, inserted = false, clearedStaleEmb = false, mutated = false;
      this.#sqlite.transaction((db) => {
        if (input.expectedAppliedClearEpoch !== undefined && this.#getMetaInt(db, "applied_clear_epoch") !== input.expectedAppliedClearEpoch) {
          fail("EPOCH_MISMATCH", "内置记忆清空版本已变更，已放弃写入。");
        }
        const existing = db.prepare("SELECT id, seq, bank, content_hash, updated_at FROM memories WHERE source_id = ?").get(sourceId) as
          | { id: string; seq: number; bank: MemoryBank; content_hash: string; updated_at: number } | undefined;
        const findTargets = (rawId: string, excludeId?: string) => {
          const clean = rawId.trim();
          if (!clean) return [];
          const pfx = `flush:${clean}:`;
          const rows = db.prepare("SELECT id FROM memories WHERE bank = ? AND status = 'active' AND (id = ? OR source_id = ? OR substr(source_id, 1, ?) = ?)")
            .all(input.bank, clean, clean, pfx.length, pfx) as Array<{ id: string }>;
          return excludeId ? rows.filter((r) => r.id !== excludeId) : rows;
        };
        const markTargets = (targets: Array<{ id: string }>, nextStatus: BuiltinMemoryStatus) => {
          const upd = db.prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?");
          const del = db.prepare("DELETE FROM memories_fts WHERE memory_id = ?");
          for (const t of targets) {
            upd.run(nextStatus, now, t.id);
            del.run(t.id);
            this.#vectorCache[input.bank]?.delete(t.id);
          }
        };
        const scopeCols: SQLInputValue[] = [input.scopeKind, projectId ?? null, topicId ?? null, input.conversationId ?? null, input.ticketId ?? null];
        const bodyCols: SQLInputValue[] = [input.evidenceLevel, input.category, status, input.supersedesId ?? null, durability, importance, content, tokensText, identifiersText, contentHash];
        if (existing) {
          if (existing.bank !== input.bank) fail("FORBIDDEN", "禁止跨记忆库覆盖同源记忆记录。");
          recordId = existing.id;
          const changed = existing.content_hash !== contentHash;
          clearedStaleEmb = changed && !embBlob;
          const nextUpdatedAt = Math.max(existing.updated_at, now);
          db.prepare(`UPDATE memories SET scope_kind=?,project_id=?,topic_id=?,conversation_id=?,ticket_id=?,
            evidence_level=?,category=?,status=?,supersedes_id=?,durability=?,importance=?,content=?,tokens_text=?,identifiers_text=?,content_hash=?,
            embedding=CASE WHEN ? IS NOT NULL THEN ? WHEN ? THEN NULL ELSE embedding END,
            embedding_model=CASE WHEN ? IS NOT NULL THEN ? WHEN ? THEN NULL ELSE embedding_model END,
            updated_at=?,last_accessed_at=? WHERE id=?`).run(...scopeCols, ...bodyCols, embBlob, embBlob, changed ? 1 : 0, embModel, embModel, changed ? 1 : 0, nextUpdatedAt, nextUpdatedAt, recordId);
          this.#syncFts(db, recordId, input.bank, status, tokensText);
          seq = existing.seq;
          mutated = true;
        } else if (status === "resolved") {
          const targets = input.supersedesId ? findTargets(input.supersedesId) : [];
          markTargets(targets, "resolved");
          mutated = targets.length > 0;
          recordId = targets[0]?.id ?? "";
          seq = this.#getMetaInt(db, "last_applied_seq");
        } else {
          recordId = randomUUID();
          const info = db.prepare(`INSERT INTO memories (id,bank,scope_kind,project_id,topic_id,conversation_id,ticket_id,
            source,source_id,source_entry_id,evidence_level,category,status,supersedes_id,durability,importance,
            content,tokens_text,identifiers_text,content_hash,embedding,embedding_model,created_at,updated_at,last_accessed_at,access_count)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(recordId, input.bank, ...scopeCols, input.source, sourceId, input.sourceEntryId ?? null, ...bodyCols, embBlob, embModel, now, now, now);
          seq = Number(info.lastInsertRowid);
          inserted = true;
          mutated = true;
          this.#syncFts(db, recordId, input.bank, status, tokensText);
        }
        if (input.supersedesId && (existing || status !== "resolved")) {
          const targets = findTargets(input.supersedesId, recordId || undefined);
          if (targets.length) {
            markTargets(targets, status === "resolved" ? "resolved" : "superseded");
            mutated = true;
          }
        }
        const excess = Number((db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE bank = ? AND status = 'active'").get(input.bank) as { cnt: number }).cnt) - MAX_ACTIVE_PER_BANK;
        if (excess > 0) {
          const victims = db.prepare("SELECT id FROM memories WHERE bank = ? AND status = 'active' ORDER BY CASE durability WHEN 'temporary' THEN 0 ELSE 1 END ASC, access_count ASC, last_accessed_at ASC, updated_at ASC LIMIT ?")
            .all(input.bank, excess) as Array<{ id: string }>;
          this.#deleteByIds(db, victims.map((v) => ({ id: v.id, bank: input.bank })));
        }
        if (seq > 0) this.#setMeta(db, "last_applied_seq", String(Math.max(this.#getMetaInt(db, "last_applied_seq"), seq)));
      });
      const cache = this.#vectorCache[input.bank];
      if (cache && recordId) {
        if (status === "active" && normVec && embModel) cache.set(recordId, { id: recordId, model: embModel, vector: normVec });
        else if (status !== "active" || clearedStaleEmb) cache.delete(recordId);
      }
      if (mutated) this.#onWrite?.();
      return { id: recordId, seq, inserted, bank: input.bank };
    });
  }

  #isRowAuthorized(row: MemoryRow, scope: BuiltinMemoryRecallScope): { allowed: boolean; effectiveProjectId?: string } {
    if (row.bank !== scope.bank || row.status !== "active" || scope.excludeIds?.has(row.id)) return { allowed: false };
    if (row.bank === "shared") {
      if (!row.project_id || (sharedNeedsProject(scope) && (!scope.projectId || row.project_id !== scope.projectId))) return { allowed: false };
      return { allowed: true, effectiveProjectId: row.project_id };
    }
    let effProj = row.project_id ?? undefined;
    if (row.topic_id && scope.resolveTopicState) {
      const live = scope.resolveTopicState(row.topic_id);
      if (live?.deleted) return { allowed: false };
      if (live !== undefined) effProj = live.projectId ?? undefined;
    }
    const ok = scope.scopeFilter === "global" ? row.scope_kind === "global"
      : scope.scopeFilter === "topic" ? row.scope_kind === "topic" && Boolean(scope.topicId) && row.topic_id === scope.topicId
      : scope.scopeFilter === "project" ? row.scope_kind !== "global" && Boolean(scope.projectId) && effProj === scope.projectId
      : row.scope_kind === "global" || (!scope.projectId && !scope.topicId)
        || (!scope.projectId && row.scope_kind === "topic" && !effProj)
        || (row.scope_kind === "project" ? Boolean(scope.projectId) && effProj === scope.projectId : Boolean(scope.topicId) && row.topic_id === scope.topicId);
    // Filter before merging equal text so a revoked source cannot hide another
    // scope's independent copy, or count as corroboration for it.
    return ok && !scope.excludePrivate?.(row.content, effProj) ? { allowed: true, effectiveProjectId: effProj } : { allowed: false };
  }

  #buildAuthSql(scope: BuiltinMemoryRecallScope): { clause: string; params: Array<string | number>; impossible?: boolean } {
    const none = { clause: "1=0", params: [], impossible: true };
    if (scope.bank === "shared") {
      return sharedNeedsProject(scope)
        ? (scope.projectId ? { clause: "m.project_id = ?", params: [scope.projectId] } : none)
        : { clause: "m.project_id IS NOT NULL", params: [] };
    }
    if (scope.scopeFilter === "global") return { clause: "m.scope_kind = 'global'", params: [] };
    if (scope.scopeFilter === "topic") return scope.topicId ? { clause: "m.scope_kind = 'topic' AND m.topic_id = ?", params: [scope.topicId] } : none;
    if (scope.scopeFilter === "project") return scope.projectId ? { clause: "m.scope_kind IN ('project','topic') AND m.project_id = ?", params: [scope.projectId] } : none;
    if (!scope.projectId && !scope.topicId) return { clause: "1=1", params: [] };
    const branches: Array<[string, string?]> = [["m.scope_kind = 'global'"]];
    if (scope.projectId) {
      branches.push(["(m.scope_kind = 'project' AND m.project_id = ?)", scope.projectId]);
      if (scope.topicId) branches.push(["(m.scope_kind = 'topic' AND m.topic_id = ?)", scope.topicId]);
    } else {
      branches.push(["(m.scope_kind = 'topic' AND m.project_id IS NULL)"]);
      if (scope.topicId) branches.push(["(m.scope_kind = 'topic' AND m.topic_id = ?)", scope.topicId]);
    }
    return { clause: `(${branches.map((b) => b[0]).join(" OR ")})`, params: branches.flatMap((b) => (b[1] ? [b[1]] : [])) };
  }

  async recall(query: string, scope: BuiltinMemoryRecallScope): Promise<BuiltinMemoryRecallHit[]> {
    if (scope.callerRole === "worker" && scope.bank !== "shared") fail("FORBIDDEN", "Worker 禁止读取个人私有记忆库。");
    if (scope.callerRole === "worker" && !scope.projectId) fail("FORBIDDEN", "非项目独立任务禁止访问共享项目记忆库。");
    if (scope.bank === "shared" && scope.scopeFilter === "project" && !scope.projectId) fail("INVALID_ARGUMENT", "未绑定项目时不能按 project 作用域检索共享记忆。");
    const hasDateBounds = scope.afterMs !== undefined || scope.beforeMs !== undefined;
    if (scope.afterMs !== undefined && !Number.isFinite(scope.afterMs)) fail("INVALID_ARGUMENT", "afterMs 必须为有效时间戳。");
    if (scope.beforeMs !== undefined && !Number.isFinite(scope.beforeMs)) fail("INVALID_ARGUMENT", "beforeMs 必须为有效时间戳。");
    const cleanQuery = normalizeMemoryText(stripStructuredQueryPrefixes(query));
    if ((!cleanQuery && !hasDateBounds) || (scope.afterMs !== undefined && scope.beforeMs !== undefined && scope.afterMs > scope.beforeMs)) {
      return [];
    }
    const limit = Math.min(20, Math.max(1, scope.limit ?? 6));

    return this.#enqueue(() => {
      if (!this.#hasDb()) return [];
      const db = this.#sqlite.open(), now = scope.now ?? Date.now(), authSql = this.#buildAuthSql(scope);
      if (authSql.impossible) return [];

      const dateClauses: string[] = [], dateParams: number[] = [];
      if (scope.afterMs !== undefined) {
        dateClauses.push("m.updated_at >= ?");
        dateParams.push(scope.afterMs);
      }
      if (scope.beforeMs !== undefined) {
        dateClauses.push("m.updated_at <= ?");
        dateParams.push(scope.beforeMs);
      }
      const dateSql = dateClauses.length ? ` AND ${dateClauses.join(" AND ")}` : "";

      const ftsRankMap = new Map<string, number>(), vecRankMap = new Map<string, number>(), exactHitIds = new Set<string>();
      const rowById = new Map<string, MemoryRow>(), effectiveProjectById = new Map<string, string | undefined>();
      const accept = (row: MemoryRow): boolean => {
        const auth = this.#isRowAuthorized(row, scope);
        if (!auth.allowed) return false;
        rowById.set(row.id, row);
        effectiveProjectById.set(row.id, auth.effectiveProjectId);
        return true;
      };

      const ftsLimit = Math.max(FTS_LIMIT, limit * 4, 80);
      const ftsMatch = cleanQuery ? buildSafeFtsMatchQuery(cleanQuery) : null;
      if (ftsMatch) {
        const rows = db.prepare(`SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.memory_id WHERE memories_fts MATCH ? AND m.bank = ? AND m.status = 'active' AND ${authSql.clause}${dateSql} ORDER BY bm25(memories_fts) ASC LIMIT ?`)
          .all(ftsMatch, scope.bank, ...authSql.params, ...dateParams, ftsLimit * 2) as unknown as MemoryRow[];
        let rank = 0;
        for (const r of rows) {
          if (!accept(r)) continue;
          ftsRankMap.set(r.id, ++rank);
          if (rank >= ftsLimit) break;
        }
      }

      const idents = cleanQuery ? extractMemoryIdentifiers(cleanQuery, 12) : [];
      if (idents.length) {
        const clauses: string[] = [], params: Array<string | number> = [];
        for (const id of idents) {
          if (id.length >= 4) {
            clauses.push("(instr(' ' || m.identifiers_text || ' ', ?) > 0 OR instr(lower(m.content), ?) > 0)");
            params.push(` ${id} `, id);
          } else {
            clauses.push("instr(' ' || m.identifiers_text || ' ', ?) > 0");
            params.push(` ${id} `);
          }
        }
        const rows = db.prepare(`SELECT m.* FROM memories m WHERE m.bank = ? AND m.status = 'active' AND ${authSql.clause}${dateSql} AND (${clauses.join(" OR ")}) ORDER BY m.updated_at DESC LIMIT ?`)
          .all(scope.bank, ...authSql.params, ...dateParams, ...params, EXACT_LIMIT * 2) as unknown as MemoryRow[];
        let count = 0;
        for (const r of rows) {
          const idToks = r.identifiers_text ? new Set(r.identifiers_text.split(" ")) : undefined;
          const lower = r.content.toLocaleLowerCase("en-US");
          if (idents.some((id) => (idToks?.has(id) ?? false) || (id.length >= 4 && lower.includes(id))) && accept(r)) {
            exactHitIds.add(r.id);
            if (++count >= EXACT_LIMIT) break;
          }
        }
      }

      const normQ = scope.queryVector && scope.embeddingModel ? l2Normalize(scope.queryVector) : null;
      if (normQ && scope.embeddingModel) {
        const minCos = scope.minCosine ?? VECTOR_MIN_COSINE;
        const relDrop = scope.relativeDrop;
        const rawScored = [...this.#ensureVectorCache(db, scope.bank).values()]
          .filter((e) => e.model === scope.embeddingModel && !scope.excludeIds?.has(e.id))
          .map((e) => ({ id: e.id, score: dotProduct(normQ, e.vector) }))
          .filter((x) => Number.isFinite(x.score) && x.score >= minCos)
          .sort((a, b) => b.score - a.score);
        const fetchRow = db.prepare(`SELECT m.* FROM memories m WHERE m.id = ? AND m.bank = ? AND m.status = 'active'${dateSql}`);
        let rank = 0;
        let topAuthScore: number | undefined;
        for (const c of rawScored) {
          if (topAuthScore !== undefined && relDrop !== undefined && relDrop > 0 && c.score < Math.max(minCos, topAuthScore - relDrop)) {
            break;
          }
          if (!rowById.has(c.id)) {
            const fetched = fetchRow.get(c.id, scope.bank, ...dateParams) as unknown as MemoryRow | undefined;
            if (!fetched || !accept(fetched)) continue;
          }
          if (topAuthScore === undefined) topAuthScore = c.score;
          vecRankMap.set(c.id, ++rank);
          if (rank >= VECTOR_LIMIT) break;
        }
      }

      if (hasDateBounds && (!cleanQuery || rowById.size < limit)) {
        const rows = db.prepare(`SELECT m.* FROM memories m WHERE m.bank = ? AND m.status = 'active' AND ${authSql.clause}${dateSql} ORDER BY m.updated_at DESC LIMIT ?`)
          .all(scope.bank, ...authSql.params, ...dateParams, Math.max(limit * 4, 80)) as unknown as MemoryRow[];
        for (const r of rows) accept(r);
      }

      if (!rowById.size) {
        scope.onRecallMeta?.({ totalMatched: 0, truncated: false });
        return [];
      }
      let totalMatched = 0;
      const selected = rankAndFoldAuthorizedCandidates({
        rows: rowById.values(), ftsRankMap, vecRankMap, exactHitIds, effectiveProjectById,
        callerRole: scope.callerRole, bank: scope.bank, projectId: scope.projectId, topicId: scope.topicId, limit, now,
        onTotalMatched: (n) => { totalMatched = n; },
      });
      scope.onRecallMeta?.({ totalMatched, truncated: totalMatched > selected.length });
      const touch = db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?");
      for (const h of selected) touch.run(now, h.id);
      return selected;
    });
  }

  clearAll(targetEpoch: number): Promise<{ removedRecords: number; appliedClearEpoch: number }> {
    return this.#enqueue(() => {
      let removedRecords = 0;
      const appliedClearEpoch = this.#sqlite.transaction((db) => {
        removedRecords = Number((db.prepare("SELECT COUNT(*) AS cnt FROM memories").get() as { cnt: number }).cnt);
        db.exec("DELETE FROM memories_fts; DELETE FROM memories;");
        const nextEpoch = Math.max(this.#getMetaInt(db, "applied_clear_epoch"), targetEpoch);
        this.#setMeta(db, "applied_clear_epoch", String(nextEpoch));
        this.#setMeta(db, "last_applied_seq", "0");
        return nextEpoch;
      });
      this.#sqlite.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
      this.#clearCaches();
      this.#onWrite?.();
      return { removedRecords, appliedClearEpoch };
    });
  }

  #enqueueDelete(targets: (db: DatabaseSync) => Array<{ id: string; bank: MemoryBank }>) {
    return this.#enqueue(() => !this.#hasDb() ? { removedRecords: 0, removedIds: [] } : this.#deleteTargets(targets(this.#sqlite.open())));
  }
  forgetPrivateTerm(term: string, projectId?: string | null): Promise<{ removedRecords: number; removedIds: string[] }> {
    const filter = projectId === undefined ? "" : " AND project_id IS ?";
    return this.#enqueueDelete((db) => (db.prepare("SELECT id, content FROM memories WHERE bank = 'private'" + filter)
      .all(...(projectId === undefined ? [] : [projectId])) as Array<{ id: string; content: string }>)
      .filter((r) => matchesForgottenTerm(r.content, term)).map((r) => ({ id: r.id, bank: "private" as const })));
  }
  purgeScope(scope: { topicId?: string; projectId?: string; conversationIds?: readonly number[] }): Promise<{ removedRecords: number; removedIds: string[] }> {
    const parts: Array<[string, ...(string | number)[]]> = [
      ...(scope.topicId ? [["topic_id = ?", scope.topicId] as [string, string]] : []),
      ...(scope.projectId ? [["project_id = ?", scope.projectId] as [string, string]] : []),
      ...(scope.conversationIds?.length ? [[`conversation_id IN (${scope.conversationIds.map(() => "?").join(",")})`, ...scope.conversationIds] as [string, ...number[]]] : []),
    ];
    return parts.length
      ? this.#enqueueDelete((db) => db.prepare(`SELECT id, bank FROM memories WHERE ${parts.map((p) => p[0]).join(" OR ")}`).all(...parts.flatMap((p) => p.slice(1))) as Array<{ id: string; bank: MemoryBank }>)
      : Promise.resolve({ removedRecords: 0, removedIds: [] });
  }

  reassignTopicProject = (topicId: string, nextProjectId: string | null) =>
    this.#execChange("UPDATE memories SET project_id = ?, scope_kind = CASE WHEN ? IS NULL AND scope_kind = 'project' THEN 'topic' ELSE scope_kind END WHERE bank = 'private' AND topic_id = ?", nextProjectId, nextProjectId, topicId);
  rebindConversationTopic = (conversationId: number, fromTopicId: string, toTopicId: string) =>
    this.#execChange("UPDATE memories SET topic_id = ? WHERE conversation_id = ? AND topic_id = ?", toTopicId, conversationId, fromTopicId);
  backupTo = (destPath: string): Promise<boolean> => this.#enqueue(async () => {
    if (!this.#hasDb()) return false;
    await this.#sqlite.backupTo(destPath, { rate: 256 });
    return true;
  });

  pendingEmbeddings(modelKey: string, limit = 24): Promise<Array<{ id: string; bank: MemoryBank; content: string; contentHash: string }>> {
    return this.#enqueue(() => {
      if (!this.#hasDb()) return [];
      const rows = this.#sqlite.open().prepare(
        "SELECT id, bank, content, content_hash FROM memories WHERE status = 'active' AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model <> ?) ORDER BY updated_at DESC LIMIT ?",
      ).all(modelKey, limit) as Array<{ id: string; bank: MemoryBank; content: string; content_hash: string }>;
      return rows.map((r) => ({ id: r.id, bank: r.bank, content: r.content, contentHash: r.content_hash }));
    });
  }

  updateEmbeddings(
    modelKey: string,
    expectedAppliedClearEpoch: number,
    updates: ReadonlyArray<{ id: string; bank: MemoryBank; contentHash: string; vector: Float32Array }>,
  ): Promise<number> {
    if (!updates.length) return Promise.resolve(0);
    return this.#enqueue(() => {
      if (!this.#hasDb()) return 0;
      let written = 0;
      let dim = 0;
      const cacheUpdates: Array<{ id: string; bank: MemoryBank; vector: Float32Array }> = [];
      this.#sqlite.transaction((db) => {
        if (this.#getMetaInt(db, "applied_clear_epoch") !== expectedAppliedClearEpoch) return;
        const upd = db.prepare("UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND status = 'active' AND content_hash = ?");
        for (const item of updates) {
          const norm = l2Normalize(item.vector);
          if (!norm) continue;
          const res = upd.run(float32ToBlob(norm), modelKey, item.id, item.contentHash);
          if (Number(res.changes ?? 0) > 0) {
            written += 1;
            dim = norm.length;
            cacheUpdates.push({ id: item.id, bank: item.bank, vector: norm });
          }
        }
        if (written > 0) {
          this.#setMeta(db, "embedding_model", modelKey);
          this.#setMeta(db, "embedding_dim", String(dim));
        }
      });
      for (const u of cacheUpdates) {
        this.#vectorCache[u.bank]?.set(u.id, { id: u.id, model: modelKey, vector: u.vector });
      }
      if (written > 0) this.#onWrite?.();
      return written;
    });
  }

  getEmbeddingStats(modelKey?: string): Promise<{ totalMemories: number; indexedMemories: number }> {
    return this.#enqueue(() => {
      if (!this.#hasDb()) return { totalMemories: 0, indexedMemories: 0 };
      const db = this.#sqlite.open();
      const totalMemories = Number((db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'").get() as { cnt?: number } | undefined)?.cnt ?? 0);
      if (!modelKey) return { totalMemories, indexedMemories: 0 };
      const indexedMemories = Number((db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active' AND embedding IS NOT NULL AND embedding_model = ?").get(modelKey) as { cnt?: number } | undefined)?.cnt ?? 0);
      return { totalMemories, indexedMemories };
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue.drain();
    this.#sqlite.close();
    this.#clearCaches();
  }
}
