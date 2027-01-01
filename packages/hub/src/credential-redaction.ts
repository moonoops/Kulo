import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
  CompactionTask, defineExtension, GenerationTask, hook, ToolTask,
  AssistantEntry, UserEntry, type AnyTask, type CompactionHooks, type DocumentId, type HookApi, type JsonObject, type Storage, type StorageWrite,
} from "@earendil-works/pi-durable";
import {
  inspectSensitiveText, isVerifiedImageBinaryPayload, isVerifiedImageContainerValue, isVisionImageMime,
  mayContainDeviceInvitation, redactDeviceInvitationText,
} from "@kulo/protocol";
import { containsSummary, createRedactedBeforeCompact, type CompactionDecision, type CompactionHookInput } from "./compaction-redaction.js";
import { invalidateDeviceInvitationSearchIndex } from "./conversation-history.js";
import { SerialQueue } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { nativeAssistantOpaqueFields, nativeWireOpaqueFields, type NativeOpaqueField } from "./model-native-tools.js";
import {
  BUILTIN_MEMORY_REDACTION_PENDING_FILE, checkScrubWatermarkFile, checkpointSqliteTruncate,
  isMissingOrEmptyFile, readDocRevisionsStmt, readScrubWatermark, recordScrubWatermark,
  replaySqliteDocRevisions, scrubBuiltinMemorySecrets, sqliteTableExists, withCheckedSqliteDb,
  type ScrubWatermarkOptions,
} from "./scrub-watermark.js";
import { correctPiInput, isPiInputRejection } from "./pi-tool-input-correction.js";
import { CoordinatorEventEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";

export { BUILTIN_MEMORY_REDACTION_PENDING_FILE, scrubBuiltinMemorySecrets };

const SECRET_FIELD = /^(?:password|passwd|passphrase|secret|token|api[_-]?key|(?:router|worker|sharedRead)ApiKey|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|proxy-authorization|cookie|set-cookie|密码|口令|密钥|私钥)$/i;
const STRUCTURAL_FIELDS = new Set("id type kind role status state api provider providerId modelId conversationId taskId entryId ticketId requestId commandId connectionId connectionIds secretFields toolCallId callId version scopeKind history fork".split(" "));
const REDACTED = "[已隐藏]";
const SETTINGS_SECRET_FIELD = /^(?:apiKey|routerApiKey|workerApiKey|sharedReadApiKey)$/;
const SEALED_PREFIX = "kulo-secret:";
const SEALED_REF_RE = /^durable-secret:[a-f0-9-]{36}$/;
const REF_VALUE_RE = /^(?:media|connection|durable-secret):[a-zA-Z0-9._:-]+$/;
const PAYLOAD_FIELDS = new Set(["payload", "data", "structuredOutput", "details", "kuloNativeContent"]);
const DYNAMIC_KEY_FIELDS = new Set(["payload", "structuredOutput", "details"]);
const CORRUPT_IMAGE_TEXT = "[图片数据不可用或已损坏，请重新读取]";
const READS = new Set("conversation scanConversations entry findLatestHeadMarker scanEntries task scanTasks submission scanSubmissions submissionByRequest findDocument document scanDocuments".split(" "));
const TRANSCRIPT_DOCS = new Set(["pi.live", "pi.inbox", "pi.tool.nested-call"]);
const RECORD_TABLES = ["conversations", "entries", "tasks", "submissions", "documents"] as const;
const DOC_CACHE_MAX = 64;
const [F_REF, F_PAYLOAD, F_DYN, F_IMG, F_BLK, F_ARR] = [1, 2, 4, 8, 16, 32] as const;

const isTranscriptDoc = (kind: string | undefined): boolean => Boolean(kind && (TRANSCRIPT_DOCS.has(kind) || kind.startsWith("pi.")));
const documentLeak = (): Error => Object.assign(new Error("凭据不能写入普通状态记录，请通过连接授权保存。"), { code: "credential_document_leak" });
const defineProp = (target: Record<string, unknown>, k: string, v: unknown) =>
  Object.defineProperty(target, k, { value: v, enumerable: true, writable: true, configurable: true });

const isTopLevelReadImageBlock = (v: unknown): v is { type: "image"; mimeType: string; data: string } => {
  if (!isRecord(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v)) || v.type !== "image") return false;
  const keys = Object.keys(v);
  return keys.length === 3 && keys.every((k) => k === "type" || k === "mimeType" || k === "data") && isVerifiedImageContainerValue(v, "data", v.data);
};
const isVerifiedImageMimeTag = (parent: unknown, key: string | undefined, value: string): boolean =>
  isRecord(parent) && (key === "mimeType" || key === "mime_type" || key === "media_type"
    ? isVisionImageMime(value) && isVerifiedImageContainerValue(parent, "data", parent.data)
    : key === "format" && parent.type === "image" && isVerifiedImageContainerValue(parent, "data_base64", parent.data_base64));

export function sanitizeCorruptImagesInMessages<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((msg) => {
    if (!isRecord(msg) || (msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) return msg;
    let cChg = false;
    const content = msg.content.map((b) => {
      if (!isRecord(b) || b.type !== "image") return b;
      const mime = b.mimeType ?? b.mime_type;
      if (typeof mime === "string" && isVerifiedImageBinaryPayload(b.data, mime)) return b;
      cChg = true;
      return { type: "text", text: CORRUPT_IMAGE_TEXT };
    });
    if (!cChg) return msg;
    changed = true;
    return { ...msg, content };
  });
  return (changed ? next : messages) as T;
}

export interface CredentialSealingOptions {
  isKnownSecret?: (text: string) => boolean;
  vault?: { get(ref: string): Promise<Record<string, string> | undefined>; set(ref: string, fields: Record<string, string>): Promise<void> };
  rememberSecrets?: (values: readonly string[]) => void;
  processUserText?: (text: string, requestId: string) => Promise<unknown>;
  onCommit?: () => void; watermark?: ScrubWatermarkOptions;
}
export interface RedactCredentialDataOptions {
  preserveSealedReferences?: boolean; nativeContent?: "records" | "messages" | "wire" | "live" | "toolResult"; isKnownSecret?: (text: string) => boolean;
}

type SecretSealer = (value: unknown, sealing: boolean) => Promise<JsonObject>;
function createSettingsSealer(
  options: CredentialSealingOptions & { vault: NonNullable<CredentialSealingOptions["vault"]> },
  withoutInvites?: (text: string) => string,
): SecretSealer {
  const refs = new Map<string, string>();
  const visit = async (value: unknown, sealing: boolean, field?: string): Promise<unknown> => {
    if (typeof value === "string" && field && SETTINGS_SECRET_FIELD.test(field) && value && value !== REDACTED) {
      let plain = value;
      let sealedRef: string | undefined;
      if (value.startsWith(SEALED_PREFIX)) {
        sealedRef = value.slice(SEALED_PREFIX.length);
        if (!SEALED_REF_RE.test(sealedRef)) throw new Error("Invalid settings credential reference");
        const stored = await options.vault.get(sealedRef);
        if (!stored || typeof stored.value !== "string" || !stored.value) throw new Error("Settings credential is unavailable");
        plain = stored.value;
      }
      if (withoutInvites && withoutInvites(plain) !== plain) return sealing ? "" : plain;
      options.rememberSecrets?.([plain]);
      if (sealedRef) {
        refs.set(plain, sealedRef);
        return sealing ? value : plain;
      }
      if (!sealing) return plain;
      let ref = refs.get(plain);
      if (!ref) {
        ref = `durable-secret:${randomUUID()}`;
        await options.vault.set(ref, { value: plain });
        refs.set(plain, ref);
      }
      return `${SEALED_PREFIX}${ref}`;
    }
    if (Array.isArray(value)) return Promise.all(value.map((item) => visit(item, sealing, field)));
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) defineProp(out, k, await visit(item, sealing, k));
    return out;
  };
  return (value, sealing) => visit(value, sealing) as Promise<JsonObject>;
}

const unsealIfSettings = (sealer: SecretSealer | undefined, kind: string | undefined, value: JsonObject) =>
  sealer && kind === "kulo.settings" ? sealer(value, false) : value;

function collectOpaqueFields(value: unknown, options: RedactCredentialDataOptions): Map<string, string> {
  const opaque = new Map<string, string>();
  const mode = options.nativeContent;
  const protect = (fields: NativeOpaqueField[], prefix: Array<string | number> = [], redactKnown = false) => {
    for (const { owner, field, path: p } of fields) {
      const v = owner[field];
      if (typeof v !== "string") continue;
      if (options.isKnownSecret?.(v)) {
        if (redactKnown) continue;
        throw documentLeak();
      }
      opaque.set(JSON.stringify([...prefix, ...p]), v);
    }
  };
  const protectLive = (live: unknown, prefix: Array<string | number> = []) => {
    if (isRecord(live) && isRecord(live.generation)) {
      protect(nativeAssistantOpaqueFields(live.generation.message), [...prefix, "generation", "message"], true);
    }
  };
  if (options.isKnownSecret && mode === "messages" && Array.isArray(value)) {
    value.forEach((m, i) => protect(nativeAssistantOpaqueFields(m), [i]));
  } else if (options.isKnownSecret && mode === "wire") protect(nativeWireOpaqueFields(value));
  else if (mode === "live") protectLive(value);
  else if (options.isKnownSecret && mode === "records") {
    const scan = (input: unknown, prefix: Array<string | number> = []): void => {
      if (Array.isArray(input)) return input.forEach((item, i) => scan(item, [...prefix, i]));
      if (!isRecord(input)) return;
      if (input.kind === AssistantEntry.kind && Array.isArray(input.model)) {
        input.model.forEach((m, i) => protect(nativeAssistantOpaqueFields(m), [...prefix, "model", i]));
      }
      if (isRecord(input.record) && input.record.kind === "pi.live") protectLive(input.value, [...prefix, "value"]);
      if (input.type === "entry") scan(input.value, [...prefix, "value"]);
      if (isRecord(input.entry)) scan(input.entry, [...prefix, "entry"]);
      if (Array.isArray(input.items)) scan(input.items, [...prefix, "items"]);
    };
    scan(value);
  }
  return opaque;
}

/** Preserve protocol identities while filtering free text and explicitly named secret fields (copy-on-write). */
export function redactCredentialDataTracked<T>(
  value: T, redact: (text: string) => string, options: RedactCredentialDataOptions = {},
): { value: T; changed: boolean } {
  const opaque = collectOpaqueFields(value, options);
  const mode = options.nativeContent;
  const trackPath = opaque.size > 0;
  const run = (eager: boolean): { value: T; changed: boolean; hitCycle: boolean } => {
    const seen = new WeakMap<object, unknown>();
    const active = new Set<object>();
    const pathStack: Array<string | number> = [];
    let mutated = false;
    let hitCycle = false;
    const visit = (input: unknown, field: string | undefined, fl: number, depth: number, parent?: unknown): unknown => {
      if (typeof input === "string") {
        if (trackPath && opaque.get(JSON.stringify(pathStack)) === input) return input;
        if ((fl & F_IMG) && !(fl & (F_DYN | F_BLK))
          && (isVerifiedImageContainerValue(parent, field, input) || isVerifiedImageMimeTag(parent, field, input))) return input;
        if (options.preserveSealedReferences && field && SETTINGS_SECRET_FIELD.test(field)
          && input.startsWith(SEALED_PREFIX) && SEALED_REF_RE.test(input.slice(SEALED_PREFIX.length))) return input;
        if (!((fl & F_REF) && REF_VALUE_RE.test(input))) {
          if (field && SECRET_FIELD.test(field)) {
            if (!input) return input;
            mutated = true;
            return REDACTED;
          }
          if (!(fl & F_PAYLOAD) && field && STRUCTURAL_FIELDS.has(field) && !(mode === "wire" && field === "state")) return input;
        }
        const out = redact(input);
        if (out !== input) mutated = true;
        return out;
      }
      if (input === null || typeof input !== "object" || ArrayBuffer.isView(input) || input instanceof ArrayBuffer) return input;
      if (seen.has(input)) return seen.get(input);
      if (!eager && active.has(input)) {
        hitCycle = true;
        return input;
      }
      if (Array.isArray(input)) {
        let res: unknown[] | undefined = eager ? [] : undefined;
        if (res) seen.set(input, res);
        else active.add(input);
        const itemField = field === "images" && (fl & F_ARR) ? undefined : field;
        for (let i = 0; i < input.length; i++) {
          if (trackPath) pathStack.push(i);
          const next = visit(input[i], itemField, fl | F_ARR, depth + 1, input);
          if (trackPath) pathStack.pop();
          if (res) res.push(next);
          else if (next !== input[i]) {
            mutated = true;
            res = input.slice(0, i);
            res.push(next);
          }
        }
        if (!eager) active.delete(input);
        seen.set(input, res ?? input);
        return res ?? input;
      }
      const proto = Object.getPrototypeOf(input);
      if (proto !== Object.prototype && proto !== null) return input;
      const obj = input as Record<string, unknown>;
      const entries = Object.entries(obj);
      let res: Record<string, unknown> | undefined = eager ? (Object.create(proto) as Record<string, unknown>) : undefined;
      if (res) seen.set(input, res);
      else active.add(input);
      const materialize = (upto: number) => {
        if (res) return res;
        res = Object.create(proto) as Record<string, unknown>;
        for (let j = 0; j < upto; j++) defineProp(res, entries[j]![0], entries[j]![1]);
        return res;
      };
      const nonTr = mode === "records" && !(fl & (F_PAYLOAD | F_DYN)) && isRecord(obj.record) && !isTranscriptDoc(obj.record.kind as string | undefined);
      const imgHost = (mode === "toolResult" && depth === 0)
        || (mode === "records" && !(fl & (F_PAYLOAD | F_DYN | F_BLK)) && typeof obj.taskId === "number" && typeof obj.isError === "boolean");
      for (let i = 0; i < entries.length; i++) {
        const [key, item] = entries[i]!;
        if (key === "structuredOutput" && imgHost && isTopLevelReadImageBlock(item)) {
          if (res) defineProp(res, key, { type: "image", mimeType: item.mimeType, data: item.data });
          continue;
        }
        let nextKey = (fl & F_DYN) ? redact(key) : key;
        const target = nextKey !== key ? materialize(i) : res;
        if (target) {
          let suffix = 1;
          while (Object.hasOwn(target, nextKey)) nextKey = `${REDACTED}:${suffix++}`;
        }
        const nPayload = Boolean(fl & F_PAYLOAD) || PAYLOAD_FIELDS.has(key);
        const nDyn = Boolean(fl & F_DYN) || DYNAMIC_KEY_FIELDS.has(key);
        const nBlk = Boolean(fl & F_BLK) || nDyn || key === "arguments" || (nonTr && key === "value")
          || (mode === "wire" && (key === "function" || (key === "input" && obj.type === "tool_use")
            || (key === "args" && typeof obj.name === "string") || obj.role === "assistant" || obj.role === "model"));
        const nImg = !nBlk && (mode === "wire" ? Boolean(fl & F_IMG)
          : mode === "messages" ? Boolean(fl & F_IMG) || (!(fl & F_PAYLOAD) && key === "content" && (obj.role === "user" || obj.role === "toolResult"))
          : mode === "toolResult" ? Boolean(fl & F_IMG) || (depth === 0 && key === "output" && Array.isArray(item))
          : mode === "records" ? Boolean(fl & F_IMG) || (!(fl & F_PAYLOAD) && key === "content" && (obj.role === "user" || obj.role === "toolResult" || obj.mode === "steer" || obj.mode === "followUp"))
          : false);
        const nFl = (field === "credentialRefs" ? F_REF : 0) | (nPayload ? F_PAYLOAD : 0) | (nDyn ? F_DYN : 0) | (nImg ? F_IMG : 0) | (nBlk ? F_BLK : 0);
        if (trackPath) pathStack.push(key);
        const nextVal = visit(item, key, nFl, depth + 1, input);
        if (trackPath) pathStack.pop();
        if (nextVal !== item || nextKey !== key) {
          mutated = true;
          defineProp(materialize(i), nextKey, nextVal);
        } else if (res) defineProp(res, nextKey, nextVal);
      }
      if (!eager) active.delete(input);
      seen.set(input, res ?? input);
      return res ?? input;
    };
    return { value: visit(value, undefined, mode === "wire" ? F_IMG : 0, 0) as T, changed: mutated, hitCycle };
  };
  const first = run(false);
  const res = first.hitCycle && first.changed ? run(true) : first;
  return { value: res.value, changed: res.changed };
}

export const redactCredentialData = <T>(value: T, redact: (text: string) => string, options: RedactCredentialDataOptions = {}): T =>
  redactCredentialDataTracked(value, redact, options).value;

type CachedDoc = { kind: string; value: JsonObject; raw: boolean };

/** The last disk boundary; callers must also filter live views because Session adopts its original records. */
export function wrapRedactedStorage(storage: Storage, redact: (text: string) => string, options: CredentialSealingOptions = {}): Storage {
  const sealer = options.vault ? createSettingsSealer({ ...options, vault: options.vault }) : undefined;
  const redactRec = <T>(v: T) => redactCredentialData(v, redact, { nativeContent: "records", isKnownSecret: options.isKnownSecret });
  const cache = new Map<DocumentId, CachedDoc>();
  const queue = new SerialQueue();
  const putCache = (id: DocumentId, doc: CachedDoc) => {
    cache.delete(id);
    cache.set(id, doc);
    const clean = [...cache].filter(([, e]) => !e.raw);
    if (clean.length > DOC_CACHE_MAX) cache.delete(clean[0]![0]);
  };
  const commit: Storage["commit"] = (batches, receive, context) => queue.run(async () => {
    const loaded = new Map<DocumentId, CachedDoc>();
    const working = new Map<DocumentId, CachedDoc | null>();
    const afterBatch: Array<Map<DocumentId, CachedDoc | null>> = [];
    const peek = (id: DocumentId): CachedDoc | undefined =>
      (working.has(id) ? (working.get(id) ?? undefined) : (cache.get(id) ?? loaded.get(id)));
    const load = async (id: DocumentId): Promise<CachedDoc> => {
      const hit = peek(id);
      if (hit) return hit;
      const stored = await storage.document(id, "current", context);
      if (!stored) throw new Error("Conversation document is unavailable");
      const entry: CachedDoc = { kind: stored.record.kind, value: await unsealIfSettings(sealer, stored.record.kind, stored.value), raw: false };
      loaded.set(id, entry);
      return entry;
    };
    const safeBatches: StorageWrite[][] = [];
    for (const batch of batches) {
      const safeBatch: StorageWrite[] = [];
      for (const write of batch) {
        if (write.type === "document.copy") {
          const mem = write.source.at === "current" ? peek(write.source.id) : undefined;
          const src = mem ? undefined : await storage.document(write.source.id, write.source.at, context);
          const val = mem?.value ?? (src && await unsealIfSettings(sealer, src.record.kind, src.value));
          if (!val) throw new Error("Conversation document copy is unavailable");
          working.set(write.record.id, { kind: write.record.kind, value: val, raw: Boolean(mem?.raw) });
          safeBatch.push(write);
        } else if (write.type === "document.retire") {
          working.set(write.id, null);
          safeBatch.push(write);
        } else if (write.type === "document.create" || write.type === "document.change") {
          const id = write.type === "document.create" ? write.record.id : write.id;
          const prev = write.type === "document.create" ? undefined : await load(id);
          const kind = write.type === "document.create" ? write.record.kind : prev!.kind;
          const val = write.content.kind === "base" ? write.content.value : applyImmutable(prev!.value, write.content.ops);
          if (isTranscriptDoc(kind)) {
            const { value: sanitized, changed } = redactCredentialDataTracked(val, redact, { nativeContent: kind === "pi.live" ? "live" : "records", isKnownSecret: options.isKnownSecret });
            working.set(id, { kind, value: val, raw: changed });
            safeBatch.push(changed || (Boolean(prev?.raw) && write.content.kind === "delta") ? { ...write, content: { kind: "base", version: write.content.version, value: sanitized } } : write);
          } else {
            const sealed = sealer && kind === "kulo.settings" ? await sealer(val, true) : val;
            if (redactCredentialDataTracked(sealed, redact, { preserveSealedReferences: Boolean(sealer) }).changed) throw documentLeak();
            working.set(id, { kind, value: val, raw: false });
            safeBatch.push(sealed === val ? write : { ...write, content: { kind: "base", version: write.content.version, value: sealed } });
          }
        } else {
          safeBatch.push(redactRec(write));
        }
      }
      safeBatches.push(safeBatch);
      afterBatch.push(new Map(working));
    }
    const result = await storage.commit(safeBatches, receive, context);
    if (result.stored > 0 && afterBatch.length > 0) {
      for (const [id, doc] of afterBatch[Math.min(result.stored, afterBatch.length) - 1]!) {
        if (doc === null) cache.delete(id);
        else putCache(id, doc);
      }
      try {
        options.onCommit?.();
      } catch { /* best-effort */ }
    }
    return result;
  });

  return new Proxy(storage, {
    get(target, property) {
      if (property === "commit") return commit;
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== "function") return member;
      if (property === "document") {
        return async (...args: Parameters<Storage["document"]>) => {
          if (args[1] === "current") cache.delete(args[0]);
          const stored = await storage.document(...args);
          return sealer && stored?.record.kind === "kulo.settings"
            ? { ...stored, value: await sealer(stored.value, false) } : redactRec(stored);
        };
      }
      if (property === "close") {
        return async (...args: Parameters<Storage["close"]>) => {
          cache.clear();
          return storage.close(...args);
        };
      }
      if (typeof property === "string" && READS.has(property)) {
        return async (...args: unknown[]) => redactRec(await Reflect.apply(member, target, args));
      }
      return member.bind(target);
    },
  });
}

export function createCredentialRedactionExtension(
  redact: (text: string) => string,
  options: Pick<CredentialSealingOptions, "isKnownSecret"> & {
    getRedactionRevision?: () => number;
    onCompactionDeclined?: (conversationId: number, reasonCode: "unredacted_in_memory_secret") => void;
    redactedCompactionTask?: AnyTask;
    beforeCompact?: CompactionHooks["beforeCompact"];
    guardBaseline?: (api: HookApi, ctx: Context) => void;
    summarizeRedacted?: (input: CompactionHookInput, api: HookApi, context: Context) => Promise<CompactionDecision>;
  } = {},
) {
  const redactMessages = <T>(messages: T): T => redactCredentialData(messages, redact, { nativeContent: "messages", isKnownSecret: options.isKnownSecret });
  const msgCache = new WeakMap<object, { rev: number; out: unknown }>();
  const redactRequestMessages = <T>(messages: T): T => {
    if (!options.getRedactionRevision || !Array.isArray(messages)) return redactMessages(sanitizeCorruptImagesInMessages(messages));
    const rev = options.getRedactionRevision();
    let changed = false;
    const out = messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;
      const hit = msgCache.get(msg);
      if (hit && hit.rev === rev) {
        if (hit.out !== msg) changed = true;
        return hit.out;
      }
      const redacted = redactMessages(sanitizeCorruptImagesInMessages([msg])[0]);
      const entry = { rev, out: redacted };
      msgCache.set(msg, entry);
      if (redacted && typeof redacted === "object" && redacted !== msg) msgCache.set(redacted as object, entry);
      if (redacted !== msg) changed = true;
      return redacted;
    });
    return (changed ? out : messages) as T;
  };
  return defineExtension({
    name: "kulo-credential-redaction",
    ...(options.redactedCompactionTask ? { tasks: [options.redactedCompactionTask] } : {}),
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (req, api, ctx) => {
          if (containsSummary(req.messages)) options.guardBaseline?.(api, ctx);
          return { messages: redactRequestMessages(req.messages) };
        },
        beforeProviderRequest: (req) => ({ payload: redactCredentialData(req.payload, redact, { nativeContent: "wire", isKnownSecret: options.isKnownSecret }) }),
      }),
      hook(ToolTask, {
        beforeTool: (call) => ({ arguments: redactCredentialData(call.arguments, redact) as unknown as JsonObject }),
        afterTool: (call, res, api, ctx) => {
          const sanitize = (result: typeof res) => redactCredentialData(result, redact, { nativeContent: "toolResult", isKnownSecret: options.isKnownSecret });
          return isPiInputRejection(call, res) ? correctPiInput(call, res, api, ctx).then(sanitize) : sanitize(res);
        },
      }),
      hook(CompactionTask, {
        beforeCompact: options.beforeCompact ?? createRedactedBeforeCompact({
          redact, sanitizeMessages: redactMessages, summarizeRedacted: options.summarizeRedacted, onCompactionDeclined: options.onCompactionDeclined,
        }),
      }),
    ],
  });
}

async function prepareRevisionCleanup(db: DatabaseSync, redact: (text: string) => string, sealer?: SecretSealer, options: CredentialSealingOptions = {}) {
  if (!sqliteTableExists(db, "document_revisions")) return [];
  const ids = db.prepare("SELECT DISTINCT document_id FROM document_revisions").all() as Array<{ document_id: number }>;
  const read = readDocRevisionsStmt(db);
  const docKinds = new Map<number, string>();
  if (sqliteTableExists(db, "documents")) {
    for (const row of db.prepare("SELECT id, record FROM documents").iterate() as Iterable<{ id: number; record: string }>) {
      const kind = (JSON.parse(row.record) as { kind?: string }).kind;
      if (kind) docKinds.set(row.id, kind);
    }
    if (sealer) {
      for (const [id, kind] of docKinds) {
        if (kind === "kulo.settings") await replaySqliteDocRevisions(read, id, async (v) => ({ nextVal: await sealer(v, false) }));
      }
    }
  }
  const changes: Array<{ documentId: number; seq: number; content: string }> = [];
  for (const { document_id: id } of ids) {
    const kind = docKinds.get(id);
    const isSettings = Boolean(sealer && kind === "kulo.settings");
    const redactOpts: RedactCredentialDataOptions = {
      preserveSealedReferences: Boolean(sealer),
      ...(kind === "pi.live" ? { nativeContent: "live" as const, isKnownSecret: options.isKnownSecret }
        : isTranscriptDoc(kind) ? { nativeContent: "records" as const, isKnownSecret: options.isKnownSecret } : {}),
    };
    let dirty = false;
    const pending: Array<{ seq: number; value: unknown }> = [];
    await replaySqliteDocRevisions(read, id, async (v, rev, parsed) => {
      const unsealed = isSettings ? await sealer!(v, false) : v;
      const sealed = isSettings ? await sealer!(unsealed, true) : unsealed;
      const { value: nextVal, changed } = redactCredentialDataTracked(sealed, redact, redactOpts);
      if (changed || (isSettings && (rev.kind !== "base" || JSON.stringify(nextVal) !== JSON.stringify(parsed)))) dirty = true;
      pending.push({ seq: rev.seq, value: nextVal });
      return isSettings ? { nextVal: unsealed } : undefined;
    });
    if (dirty) for (const p of pending) changes.push({ documentId: id, seq: p.seq, content: JSON.stringify(p.value) });
  }
  return changes;
}

async function scrubDatabase(filename: string, redact: (text: string) => string, sealer?: SecretSealer, options: CredentialSealingOptions = {}): Promise<number> {
  const pendingFile = `${filename}.redaction-pending`;
  if (fs.existsSync(pendingFile) && !fs.lstatSync(pendingFile).isFile()) throw new Error("Conversation cleanup marker is invalid");
  return withCheckedSqliteDb(filename, "Conversation storage", { busyTimeoutMs: 0, secureDelete: true }, async (sqlite, db) => {
    checkpointSqliteTruncate(db);
    const dataVer = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const ver = dataVer();
    const revisions = await prepareRevisionCleanup(db, redact, sealer, options);
    const records: Array<{ table: (typeof RECORD_TABLES)[number]; id: number; record: string }> = [];
    for (const table of RECORD_TABLES) {
      if (!sqliteTableExists(db, table)) continue;
      for (const row of db.prepare(`SELECT id, record FROM ${table}`).iterate() as Iterable<{ id: number; record: string }>) {
        const { value: next, changed } = redactCredentialDataTracked(JSON.parse(row.record), redact, { nativeContent: "records", isKnownSecret: options.isKnownSecret });
        if (changed) records.push({ table, id: row.id, record: JSON.stringify(next) });
      }
    }
    const rows = sqlite.transaction((txDb) => {
      if (dataVer() !== ver) throw new Error("Conversation storage changed during cleanup");
      if (revisions.length) {
        const updRev = txDb.prepare("UPDATE document_revisions SET kind = 'base', content = ? WHERE document_id = ? AND seq = ?");
        for (const r of revisions) updRev.run(r.content, r.documentId, r.seq);
      }
      for (const table of RECORD_TABLES) {
        const subset = records.filter((r) => r.table === table);
        if (!subset.length) continue;
        const upd = txDb.prepare(`UPDATE ${table} SET record = ? WHERE id = ?`);
        for (const r of subset) upd.run(r.record, r.id);
      }
      const total = revisions.length + records.length;
      if (total > 0 && !fs.existsSync(pendingFile)) fs.writeFileSync(pendingFile, "1\n", { flag: "wx", mode: 0o600 });
      return total;
    }, "EXCLUSIVE");
    if (rows > 0 || fs.existsSync(pendingFile)) {
      checkpointSqliteTruncate(db);
      sqlite.exec("VACUUM");
      checkpointSqliteTruncate(db);
      fs.rmSync(pendingFile);
    }
    return rows;
  });
}

function historicalUserText(value: unknown): { conversationId: number; text: string } | undefined {
  if (!isRecord(value) || (value.kind !== UserEntry.kind && value.kind !== KuloUserEntry.kind && value.kind !== CoordinatorEventEntry.kind)) return undefined;
  if (!Number.isSafeInteger(value.conversationId) || Number(value.conversationId) < 1) throw new Error("Invalid historical user conversation");
  const cid = Number(value.conversationId);
  const data = isRecord(value.data) ? value.data : undefined;
  if (value.kind === CoordinatorEventEntry.kind) {
    return data?.eventKind === "user_task_instruction" && typeof data.manualText === "string" && data.manualText ? { conversationId: cid, text: data.manualText } : undefined;
  }
  if (value.kind === KuloUserEntry.kind && typeof data?.text === "string") return { conversationId: cid, text: data.text };
  const msgs = Array.isArray(value.model) ? value.model as Array<{ role?: unknown; content?: unknown }> : [];
  const text = msgs.filter((m) => m.role === "user").flatMap((m) =>
    typeof m.content === "string" ? [m.content]
      : Array.isArray(m.content) ? m.content.flatMap((b: unknown) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [])) : [],
  ).join("\n");
  return text ? { conversationId: cid, text } : undefined;
}

async function collectHistoricalCredentials(files: readonly string[], archiveRequested: boolean) {
  const requests: Array<{ text: string; requestId: string }> = [];
  const inviteTokens = new Set<string>();
  const remember = (tokens: readonly string[]) => {
    for (const t of tokens) inviteTokens.add(t);
  };
  const discover = (val: unknown): void => {
    if (typeof val === "string") redactDeviceInvitationText(val, remember);
    else if (val && typeof val === "object") {
      for (const child of Object.values(val)) discover(child);
    }
  };
  for (const filename of files) {
    if (isMissingOrEmptyFile(filename)) continue;
    await withCheckedSqliteDb(filename, "Conversation storage", { readOnly: true }, async (_s, db) => {
      for (const table of RECORD_TABLES) {
        if (!sqliteTableExists(db, table)) continue;
        for (const row of db.prepare(`SELECT id, record FROM ${table} ORDER BY id`).iterate()) {
          const raw = String(row.record);
          const hasInv = mayContainDeviceInvitation(raw);
          if (!hasInv && (!archiveRequested || table !== "entries")) continue;
          const rec: unknown = JSON.parse(raw);
          if (hasInv) discover(rec);
          if (!archiveRequested || table !== "entries") continue;
          const user = historicalUserText(rec);
          const insp = user ? inspectSensitiveText(user.text) : undefined;
          if (!user || !insp?.saveRequested || !insp.secrets.length) continue;
          if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1) throw new Error("Invalid historical user entry");
          requests.push({ text: user.text, requestId: `history:${user.conversationId}:${row.id}` });
        }
      }
      if (sqliteTableExists(db, "document_revisions")) {
        const candidates = new Set<number>();
        for (const row of db.prepare("SELECT document_id, content FROM document_revisions").iterate()) {
          if (mayContainDeviceInvitation(String(row.content))) candidates.add(Number(row.document_id));
        }
        const read = readDocRevisionsStmt(db);
        for (const id of candidates) await replaySqliteDocRevisions(read, id, (v) => discover(v));
      }
    });
  }
  return { requests, inviteTokens };
}

function historicalInvitePatterns(inviteTokens: Set<string>): RegExp[] {
  const values = new Set<string>();
  for (const token of inviteTokens) {
    const b = Buffer.from(token);
    const b64 = b.toString("base64");
    const enc = encodeURIComponent(b64);
    for (const f of [token, b64, b.toString("base64url"), enc, enc.replace(/%[\dA-F]{2}/g, (p) => p.toLowerCase())]) values.add(f);
  }
  const literals = [...values].sort((a, b) => b.length - a.length).map((v) => v.replaceAll("+", "\\+"));
  const patterns: RegExp[] = [];
  for (let i = 0; i < literals.length; i += 256) patterns.push(new RegExp(literals.slice(i, i + 256).join("|"), "g"));
  return patterns;
}

/** Run before opening Durable; remove recognized secrets from stored records and Kulo-owned migration backups. */
export async function scrubStoredConversationSecrets(
  stateDir: string, redact: (text: string) => string, options: CredentialSealingOptions = {},
): Promise<{ databases: number; rows: number }> {
  const files = [path.join(stateDir, "kulo.sqlite")];
  const backups = path.join(stateDir, "backups");
  if (fs.existsSync(backups)) {
    if (!fs.lstatSync(backups).isDirectory()) throw new Error("Conversation backup directory is invalid");
    for (const entry of fs.readdirSync(backups)) {
      if (/^kulo-[a-zA-Z0-9_.-]+\.sqlite$/.test(entry)
        || /^kulo-before-state-v[234]\.sqlite\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(entry)) {
        files.push(path.join(backups, entry));
      }
    }
  }
  let databases = 0;
  let rows = 0;
  try {
    const digest = options.watermark?.secretsDigest;
    const cleanFiles: string[] = [];
    let scanFiles: string[] = files;
    if (digest) {
      const doc = readScrubWatermark(stateDir);
      scanFiles = [];
      for (const f of files) {
        const s = checkScrubWatermarkFile(stateDir, f, doc, digest);
        if (s === "clean") cleanFiles.push(f);
        else if (s === "dirty") scanFiles.push(f);
      }
      if (!scanFiles.length) return { databases: cleanFiles.length, rows: 0 };
    }
    const { requests, inviteTokens } = await collectHistoricalCredentials(scanFiles, Boolean(options.processUserText));
    const knownInvites = historicalInvitePatterns(inviteTokens);
    const withoutInvites = (text: string): string => knownInvites.reduce((s, p) => s.replace(p, REDACTED), redactDeviceInvitationText(text));
    let discoveredSecrets = false;
    const trackedOpts: CredentialSealingOptions = digest && options.rememberSecrets ? {
      ...options,
      rememberSecrets: (vals) => {
        if (vals.length) discoveredSecrets = true;
        options.rememberSecrets!(vals);
      },
    } : options;
    const cleanupOpts = knownInvites.length
      ? { ...trackedOpts, isKnownSecret: (t: string) => knownInvites.some((p) => t.search(p) >= 0) || Boolean(trackedOpts.isKnownSecret?.(t)) }
      : trackedOpts;
    const sealer = trackedOpts.vault ? createSettingsSealer({ ...trackedOpts, vault: trackedOpts.vault }, withoutInvites) : undefined;
    if (options.processUserText) {
      const toArchive = new Map<string, string>();
      for (const req of requests) {
        const text = withoutInvites(req.text);
        if (text !== req.text) {
          const insp = inspectSensitiveText(text);
          if (!insp.saveRequested || !insp.secrets.length) continue;
        }
        const prev = toArchive.get(req.requestId);
        if (prev !== undefined && prev !== text) throw new Error("Conflicting historical user entries");
        toArchive.set(req.requestId, text);
      }
      for (const [reqId, text] of toArchive) await options.processUserText(text, reqId);
    }
    if (inviteTokens.size) invalidateDeviceInvitationSearchIndex(stateDir);
    const scrubTargets = digest && (inviteTokens.size > 0 || requests.length > 0) ? files : scanFiles;
    const scrubbed = new Set<string>();
    const scrubList = async (list: readonly string[]) => {
      for (const f of list) {
        if (scrubbed.has(f) || isMissingOrEmptyFile(f)) continue;
        rows += await scrubDatabase(f, (t) => redact(withoutInvites(t)), sealer, cleanupOpts);
        scrubbed.add(f);
        databases++;
      }
    };
    await scrubList(scrubTargets);
    if (digest && discoveredSecrets && scrubTargets !== files) await scrubList(cleanFiles);
    if (digest) recordScrubWatermark(stateDir, [...cleanFiles, ...scrubbed], digest);
    return { databases: databases + cleanFiles.filter((f) => !scrubbed.has(f)).length, rows };
  } catch { throw Object.assign(new Error("未能安全清理对话中的凭据，请确认没有其他 Kulo 进程占用本地记录。"), { code: "credential_history_unavailable" }); }
}
