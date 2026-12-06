import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { apply, applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  CompactionTask, defineExtension, GenerationTask, hook, ToolTask,
  AssistantEntry, UserEntry, type AnyTask, type DocumentId, type HookApi, type JsonObject, type Storage, type StorageWrite,
} from "@earendil-works/pi-durable";
import {
  inspectSensitiveText, isVerifiedImageBinaryPayload, isVerifiedImageContainerValue, isVisionImageMime,
  mayContainDeviceInvitation, redactDeviceInvitationText, redactSensitiveText,
} from "@kulo/protocol";
import { createRedactedBeforeCompact, type CompactionHookInput } from "./compaction-redaction.js";
import { invalidateDeviceInvitationSearchIndex } from "./conversation-history.js";
import { SerialQueue } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { nativeAssistantOpaqueFields, nativeWireOpaqueFields, type NativeOpaqueField } from "./model-native-replay.js";
import { checkScrubWatermarkFile, readScrubWatermark, recordScrubWatermark, type ScrubWatermarkOptions } from "./scrub-watermark.js";
import { CoordinatorEventEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";

const SECRET_FIELD = /^(?:password|passwd|passphrase|secret|token|api[_-]?key|(?:router|worker|sharedRead)ApiKey|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|proxy-authorization|cookie|set-cookie|密码|口令|密钥|私钥)$/i;
const STRUCTURAL_FIELDS = new Set([
  "id", "type", "kind", "role", "status", "state", "api", "provider", "providerId", "modelId",
  "conversationId", "taskId", "entryId", "ticketId", "requestId", "commandId", "connectionId",
  "connectionIds", "secretFields", "toolCallId", "callId", "version", "scopeKind", "history", "fork",
]);
const REDACTED = "[已隐藏]";
const SETTINGS_SECRET_FIELD = /^(?:apiKey|routerApiKey|workerApiKey|sharedReadApiKey)$/;
const SEALED_PREFIX = "kulo-secret:";
const REF_VALUE_RE = /^(?:memory-service|media|connection|durable-secret):[a-zA-Z0-9._:-]+$/;
const PAYLOAD_FIELDS = new Set(["payload", "data", "structuredOutput", "details", "kuloNativeContent"]);
const DYNAMIC_KEY_FIELDS = new Set(["payload", "structuredOutput", "details"]);
const CORRUPT_IMAGE_PLACEHOLDER_TEXT = "[图片数据不可用或已损坏，请重新读取]";
const READS = new Set([
  "conversation", "scanConversations", "entry", "findLatestHeadMarker", "scanEntries", "task", "scanTasks",
  "submission", "scanSubmissions", "submissionByRequest", "findDocument", "document", "scanDocuments",
]);
const TRANSCRIPT_DOCUMENTS = new Set(["pi.live", "pi.inbox", "pi.tool.nested-call"]);
const RECORD_TABLES = ["conversations", "entries", "tasks", "submissions", "documents"] as const;
const DOC_CACHE_MAX = 64;

const isTranscriptDoc = (kind: string | undefined): boolean => Boolean(kind && (TRANSCRIPT_DOCUMENTS.has(kind) || kind.startsWith("pi.")));
const documentLeak = (): Error => Object.assign(new Error("凭据不能写入普通状态记录，请通过连接授权保存。"), { code: "credential_document_leak" });
const defineProp = (target: Record<string, unknown>, k: string, v: unknown) =>
  Object.defineProperty(target, k, { value: v, enumerable: true, writable: true, configurable: true });
const isMissingOrEmpty = (file: string): boolean => !fs.existsSync(file) || fs.statSync(file).size === 0;
const assertRegularFile = (file: string, label: string): void => {
  if (!fs.lstatSync(file).isFile()) throw new Error(`${label} must be a regular file`);
};
const tableExists = (db: DatabaseSync, name: string): boolean => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
const readRevisionsStmt = (db: DatabaseSync) => db.prepare("SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq");
const assertIntegrity = (db: DatabaseSync, label: string): void => {
  if ((db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check !== "ok") throw new Error(`${label} integrity check failed`);
};
const checkpoint = (db: DatabaseSync): void => {
  if ((db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy !== 0) throw new Error("Conversation storage is in use");
};

function isTopLevelReadImageBlock(v: unknown): v is { type: "image"; mimeType: string; data: string } {
  if (!isRecord(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v)) || v.type !== "image") return false;
  const keys = Object.keys(v);
  return keys.length === 3 && keys.every((k) => k === "type" || k === "mimeType" || k === "data") && isVerifiedImageContainerValue(v, "data", v.data);
}
function isVerifiedImageMimeTag(parent: unknown, key: string | undefined, value: string): boolean {
  if (!isRecord(parent)) return false;
  if (key === "mimeType" || key === "mime_type" || key === "media_type") return isVisionImageMime(value) && isVerifiedImageContainerValue(parent, "data", parent.data);
  return key === "format" && parent.type === "image" && isVerifiedImageContainerValue(parent, "data_base64", parent.data_base64);
}

export function sanitizeCorruptImagesInMessages<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((msg) => {
    if (!isRecord(msg) || (msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) return msg;
    let contentChanged = false;
    const nextContent = msg.content.map((b) => {
      if (!isRecord(b) || b.type !== "image") return b;
      const mime = b.mimeType ?? b.mime_type;
      if (typeof mime === "string" && isVerifiedImageBinaryPayload(b.data, mime)) return b;
      contentChanged = true;
      return { type: "text", text: CORRUPT_IMAGE_PLACEHOLDER_TEXT };
    });
    if (!contentChanged) return msg;
    changed = true;
    return { ...msg, content: nextContent };
  });
  return (changed ? next : messages) as T;
}

export interface CredentialSealingOptions {
  isKnownSecret?: (text: string) => boolean;
  vault?: { get(ref: string): Promise<Record<string, string> | undefined>; set(ref: string, fields: Record<string, string>): Promise<void> };
  rememberSecrets?: (values: readonly string[]) => void;
  processUserText?: (text: string, requestId: string) => Promise<unknown>;
  onCommit?: () => void;
  watermark?: ScrubWatermarkOptions;
}
export interface RedactCredentialDataOptions {
  preserveSealedReferences?: boolean;
  nativeContent?: "records" | "messages" | "wire" | "live" | "toolResult";
  isKnownSecret?: (text: string) => boolean;
}

class SettingsSecretSealer {
  readonly #refs = new Map<string, string>();
  constructor(
    readonly options: CredentialSealingOptions & { vault: NonNullable<CredentialSealingOptions["vault"]> },
    readonly withoutInvites?: (text: string) => string,
  ) {}
  async #visit(value: unknown, sealing: boolean, field?: string): Promise<unknown> {
    if (typeof value === "string" && field && SETTINGS_SECRET_FIELD.test(field) && value && value !== REDACTED) {
      let plain = value;
      if (value.startsWith(SEALED_PREFIX)) {
        const ref = value.slice(SEALED_PREFIX.length);
        if (!/^durable-secret:[a-f0-9-]{36}$/.test(ref)) throw new Error("Invalid settings credential reference");
        const stored = await this.options.vault.get(ref);
        if (!stored || typeof stored.value !== "string" || !stored.value) throw new Error("Settings credential is unavailable");
        plain = stored.value;
        if (this.withoutInvites && this.withoutInvites(plain) !== plain) return sealing ? "" : plain;
        this.#refs.set(plain, ref);
        this.options.rememberSecrets?.([plain]);
        return sealing ? value : plain;
      }
      if (this.withoutInvites && this.withoutInvites(plain) !== plain) return sealing ? "" : plain;
      this.options.rememberSecrets?.([plain]);
      if (!sealing) return plain;
      let ref = this.#refs.get(plain);
      if (!ref) {
        ref = `durable-secret:${randomUUID()}`;
        await this.options.vault.set(ref, { value: plain });
        this.#refs.set(plain, ref);
      }
      return `${SEALED_PREFIX}${ref}`;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) out.push(await this.#visit(item, sealing, field));
      return out;
    }
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) defineProp(out, k, await this.#visit(item, sealing, k));
    return out;
  }
  async seal(value: unknown): Promise<JsonObject> { return await this.#visit(value, true) as JsonObject; }
  async unseal(value: unknown): Promise<JsonObject> { return await this.#visit(value, false) as JsonObject; }
}

const unsealIfSettings = (sealer: SettingsSecretSealer | undefined, kind: string | undefined, value: JsonObject) =>
  sealer && kind === "kulo.settings" ? sealer.unseal(value) : value;

/** Preserve protocol identities while filtering free text and explicitly named secret fields (copy-on-write). */
export function redactCredentialDataTracked<T>(value: T, redact: (text: string) => string, options: RedactCredentialDataOptions = {}): { value: T; changed: boolean } {
  const opaqueFields = new Map<string, string>();
  const mode = options.nativeContent;
  const protect = (fields: NativeOpaqueField[], prefix: Array<string | number> = [], redactKnown = false) => {
    for (const { owner, field, path: p } of fields) {
      const v = owner[field];
      if (typeof v !== "string") continue;
      if (options.isKnownSecret?.(v)) {
        if (redactKnown) continue;
        throw documentLeak();
      }
      opaqueFields.set(JSON.stringify([...prefix, ...p]), v);
    }
  };
  const protectLive = (live: unknown, prefix: Array<string | number> = []) => {
    if (isRecord(live) && isRecord(live.generation)) {
      protect(nativeAssistantOpaqueFields(live.generation.message), [...prefix, "generation", "message"], true);
    }
  };
  if (options.isKnownSecret && mode === "messages" && Array.isArray(value)) {
    for (const [i, m] of value.entries()) protect(nativeAssistantOpaqueFields(m), [i]);
  } else if (options.isKnownSecret && mode === "wire") protect(nativeWireOpaqueFields(value));
  else if (mode === "live") protectLive(value);
  else if (options.isKnownSecret && mode === "records") {
    const scanRec = (input: unknown, prefix: Array<string | number> = []): void => {
      if (Array.isArray(input)) { for (const [i, item] of input.entries()) scanRec(item, [...prefix, i]); return; }
      if (!isRecord(input)) return;
      if (input.kind === AssistantEntry.kind && Array.isArray(input.model)) {
        for (const [i, m] of input.model.entries()) protect(nativeAssistantOpaqueFields(m), [...prefix, "model", i]);
      }
      if (isRecord(input.record) && input.record.kind === "pi.live") protectLive(input.value, [...prefix, "value"]);
      if (input.type === "entry") scanRec(input.value, [...prefix, "value"]);
      if (isRecord(input.entry)) scanRec(input.entry, [...prefix, "entry"]);
      if (Array.isArray(input.items)) scanRec(input.items, [...prefix, "items"]);
    };
    scanRec(value);
  }
  const trackPath = opaqueFields.size > 0;
  const run = (eager: boolean): { value: T; changed: boolean; hitCycle: boolean } => {
    const seen = new WeakMap<object, unknown>(), active = new Set<object>(), pathStack: Array<string | number> = [];
    let mutated = false, hitCycle = false;
    const visit = (
      input: unknown, field?: string, referenceMap = false, payload = false, dynamicKeys = false,
      depth = 0, imageChannel = mode === "wire", blockedImg = false, parentObj?: unknown, inArray = false,
    ): unknown => {
      if (typeof input === "string") {
        if (trackPath && opaqueFields.get(JSON.stringify(pathStack)) === input) return input;
        if (imageChannel && !dynamicKeys && !blockedImg
          && (isVerifiedImageContainerValue(parentObj, field, input) || isVerifiedImageMimeTag(parentObj, field, input))) return input;
        if (options.preserveSealedReferences && field && SETTINGS_SECRET_FIELD.test(field) && /^kulo-secret:durable-secret:[a-f0-9-]{36}$/.test(input)) return input;
        if (!(referenceMap && REF_VALUE_RE.test(input))) {
          if (field && SECRET_FIELD.test(field)) {
            if (!input) return input;
            mutated = true;
            return REDACTED;
          }
          if (!payload && field && STRUCTURAL_FIELDS.has(field) && !(mode === "wire" && field === "state")) return input;
        }
        const out = redact(input);
        if (out !== input) mutated = true;
        return out;
      }
      if (input === null || typeof input !== "object" || ArrayBuffer.isView(input) || input instanceof ArrayBuffer) return input;
      if (seen.has(input)) return seen.get(input);
      if (!eager && active.has(input)) { hitCycle = true; return input; }
      if (Array.isArray(input)) {
        const itemField = field === "images" && inArray ? undefined : field;
        let res: unknown[] | undefined = eager ? [] : undefined;
        if (res) seen.set(input, res); else active.add(input);
        for (let i = 0; i < input.length; i++) {
          if (trackPath) pathStack.push(i);
          const item = input[i], next = visit(item, itemField, referenceMap, payload, dynamicKeys, depth + 1, imageChannel, blockedImg, input, true);
          if (trackPath) pathStack.pop();
          if (res) res.push(next);
          else if (next !== item) {
            mutated = true;
            res = input.slice(0, i);
            res.push(next);
          }
        }
        if (!eager) active.delete(input);
        const out = res ?? input;
        seen.set(input, out);
        return out;
      }
      const proto = Object.getPrototypeOf(input);
      if (proto !== Object.prototype && proto !== null) return input;
      const obj = input as Record<string, unknown>, entries = Object.entries(obj);
      let res: Record<string, unknown> | undefined = eager ? (Object.create(proto) as Record<string, unknown>) : undefined;
      if (res) seen.set(input, res); else active.add(input);
      const materialize = (upto: number) => {
        if (res) return res;
        res = Object.create(proto) as Record<string, unknown>;
        for (let j = 0; j < upto; j++) defineProp(res, entries[j]![0], entries[j]![1]);
        return res;
      };
      const isNonTranscriptDoc = mode === "records" && !payload && !dynamicKeys && isRecord(obj.record) && !isTranscriptDoc(obj.record.kind as string | undefined);
      const isReadImgHost = (mode === "toolResult" && depth === 0)
        || (mode === "records" && !payload && !dynamicKeys && !blockedImg && typeof obj.taskId === "number" && typeof obj.isError === "boolean");
      for (let i = 0; i < entries.length; i++) {
        const [key, item] = entries[i]!;
        if (key === "structuredOutput" && isReadImgHost && isTopLevelReadImageBlock(item)) {
          if (res) defineProp(res, key, { type: "image", mimeType: item.mimeType, data: item.data });
          continue;
        }
        let nextKey = dynamicKeys ? redact(key) : key;
        const target = nextKey !== key ? (mutated = true, materialize(i)) : res;
        if (target) {
          let suffix = 1;
          while (Object.hasOwn(target, nextKey)) nextKey = `${REDACTED}:${suffix++}`;
          if (nextKey !== key) mutated = true;
        }
        const nextPayload = payload || PAYLOAD_FIELDS.has(key), nextDynamic = dynamicKeys || DYNAMIC_KEY_FIELDS.has(key);
        const nextBlocked = blockedImg || nextDynamic || key === "arguments"
          || (isNonTranscriptDoc && key === "value")
          || (mode === "wire" && (key === "function" || (key === "input" && obj.type === "tool_use")
            || (key === "args" && typeof obj.name === "string") || obj.role === "assistant" || obj.role === "model"));
        const nextImg = !nextBlocked && (mode === "wire" ? imageChannel
          : mode === "messages" ? imageChannel || (!payload && key === "content" && (obj.role === "user" || obj.role === "toolResult"))
          : mode === "toolResult" ? imageChannel || (depth === 0 && key === "output" && Array.isArray(item))
          : mode === "records" ? imageChannel || (!payload && key === "content" && (obj.role === "user" || obj.role === "toolResult" || obj.mode === "steer" || obj.mode === "followUp"))
          : false);
        if (trackPath) pathStack.push(key);
        const nextVal = visit(item, key, field === "credentialRefs", nextPayload, nextDynamic, depth + 1, nextImg, nextBlocked, input, false);
        if (trackPath) pathStack.pop();
        if (nextVal !== item || nextKey !== key) { mutated = true; defineProp(materialize(i), nextKey, nextVal); }
        else if (res) defineProp(res, nextKey, nextVal);
      }
      if (!eager) active.delete(input);
      const out = res ?? input;
      seen.set(input, out);
      return out;
    };
    return { value: visit(value) as T, changed: mutated, hitCycle };
  };
  const first = run(false);
  const res = first.hitCycle && first.changed ? run(true) : first;
  return { value: res.value, changed: res.changed };
}

export const redactCredentialData = <T>(value: T, redact: (text: string) => string, options: RedactCredentialDataOptions = {}): T =>
  redactCredentialDataTracked(value, redact, options).value;

type CachedDoc = { kind: string; value: JsonObject };

/** The last disk boundary; callers must also filter live views because Session adopts its original records. */
export function wrapRedactedStorage(storage: Storage, redact: (text: string) => string, options: CredentialSealingOptions = {}): Storage {
  const sealer = options.vault ? new SettingsSecretSealer({ ...options, vault: options.vault }) : undefined;
  const redactRec = <T>(v: T) => redactCredentialData(v, redact, { nativeContent: "records", isKnownSecret: options.isKnownSecret });
  const rawDocs = new Map<DocumentId, CachedDoc>(), docCache = new Map<DocumentId, CachedDoc>();
  const queue = new SerialQueue();
  const setDocCache = (id: DocumentId, entry: CachedDoc) => {
    docCache.delete(id);
    docCache.set(id, entry);
    if (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value!);
  };
  const commit: Storage["commit"] = (batches, receive, context) => queue.run(async () => {
    const values = new Map<DocumentId, JsonObject>(), kinds = new Map<DocumentId, string>();
    const stagedRaw = new Map<DocumentId, CachedDoc | null>(), stagedDocs = new Map<DocumentId, CachedDoc | null>();
    const getRaw = (id: DocumentId) => (stagedRaw.has(id) ? (stagedRaw.get(id) ?? undefined) : rawDocs.get(id));
    const getCached = (id: DocumentId) => (stagedDocs.has(id) ? (stagedDocs.get(id) ?? undefined) : docCache.get(id));
    const stage = (id: DocumentId, kind: string, value: JsonObject, raw?: boolean) => {
      values.set(id, value);
      kinds.set(id, kind);
      stagedDocs.set(id, { kind, value });
      if (raw !== undefined) stagedRaw.set(id, raw ? { kind, value } : null);
    };
    const load = async (id: DocumentId) => {
      const hit = values.get(id);
      if (hit) return hit;
      const mem = getRaw(id) ?? getCached(id);
      if (mem) { kinds.set(id, mem.kind); values.set(id, mem.value); return mem.value; }
      const stored = await storage.document(id, "current", context);
      if (!stored) throw new Error("Conversation document is unavailable");
      const val = await unsealIfSettings(sealer, stored.record.kind, stored.value);
      stage(id, stored.record.kind, val);
      return val;
    };
    const safeBatches: StorageWrite[][] = [];
    for (const batch of batches) {
      const safeBatch: StorageWrite[] = [];
      for (const write of batch) {
        if (write.type === "document.copy") {
          const rawSrc = write.source.at === "current" ? getRaw(write.source.id) : undefined;
          const memSrc = rawSrc ?? (write.source.at === "current" ? getCached(write.source.id) : undefined);
          const src = memSrc ? undefined : await storage.document(write.source.id, write.source.at, context);
          const val = values.get(write.source.id) ?? memSrc?.value ?? (src && await unsealIfSettings(sealer, src.record.kind, src.value));
          if (!val) throw new Error("Conversation document copy is unavailable");
          stage(write.record.id, write.record.kind, val, Boolean(rawSrc));
          safeBatch.push(write);
        } else if (write.type === "document.retire") {
          values.delete(write.id);
          stagedRaw.set(write.id, null);
          stagedDocs.set(write.id, null);
          safeBatch.push(write);
        } else if (write.type === "document.create" || write.type === "document.change") {
          const id = write.type === "document.create" ? write.record.id : write.id;
          if (write.type === "document.create") kinds.set(id, write.record.kind);
          const val = write.content.kind === "base" ? write.content.value : applyImmutable(await load(id), write.content.ops);
          if (!kinds.has(id)) await load(id);
          const kind = kinds.get(id)!;
          if (isTranscriptDoc(kind)) {
            const { value: sanitized, changed } = redactCredentialDataTracked(val, redact, { nativeContent: kind === "pi.live" ? "live" : "records", isKnownSecret: options.isKnownSecret });
            const hadRaw = getRaw(id) !== undefined;
            stage(id, kind, val, changed);
            safeBatch.push(changed || (hadRaw && write.content.kind === "delta") ? { ...write, content: { kind: "base", version: write.content.version, value: sanitized } } : write);
          } else {
            const sealed = sealer && kind === "kulo.settings" ? await sealer.seal(val) : val;
            if (redactCredentialDataTracked(sealed, redact, { preserveSealedReferences: Boolean(sealer) }).changed) throw documentLeak();
            stage(id, kind, val);
            safeBatch.push(sealed === val ? write : { ...write, content: { kind: "base", version: write.content.version, value: sealed } });
          }
        } else safeBatch.push(redactRec(write));
      }
      safeBatches.push(safeBatch);
    }
    const result = await storage.commit(safeBatches, receive, context);
    for (const [id, raw] of stagedRaw) if (raw === null) rawDocs.delete(id); else rawDocs.set(id, raw);
    for (const [id, doc] of stagedDocs) if (doc === null) docCache.delete(id); else setDocCache(id, doc);
    try { options.onCommit?.(); } catch {}
    return result;
  });

  return new Proxy(storage, {
    get(target, property) {
      if (property === "commit") return commit;
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== "function") return member;
      if (property === "document") return async (...args: Parameters<Storage["document"]>) => {
        if (args[1] === "current") { rawDocs.delete(args[0]); docCache.delete(args[0]); }
        const stored = await storage.document(...args);
        if (sealer && stored?.record.kind === "kulo.settings") return { ...stored, value: await sealer.unseal(stored.value) };
        return redactRec(stored);
      };
      if (property === "close") return async (...args: Parameters<Storage["close"]>) => {
        rawDocs.clear();
        docCache.clear();
        return storage.close(...args);
      };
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
    summarizeRedacted?: (input: CompactionHookInput, api: HookApi, context: Context) => Promise<{ summary: string } | { decline: true }>;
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
      if (hit && hit.rev === rev) { if (hit.out !== msg) changed = true; return hit.out; }
      const redacted = redactMessages(sanitizeCorruptImagesInMessages([msg])[0]), entry = { rev, out: redacted };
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
        beforeRequest: (req) => ({ messages: redactRequestMessages(req.messages) }),
        beforeProviderRequest: (req) => ({ payload: redactCredentialData(req.payload, redact, { nativeContent: "wire", isKnownSecret: options.isKnownSecret }) }),
      }),
      hook(ToolTask, {
        beforeTool: (call) => ({ arguments: redactCredentialData(call.arguments, redact) as unknown as JsonObject }),
        afterTool: (_call, res) => redactCredentialData(res, redact, { nativeContent: "toolResult", isKnownSecret: options.isKnownSecret }),
      }),
      hook(CompactionTask, {
        beforeCompact: createRedactedBeforeCompact({ redact, sanitizeMessages: redactMessages, summarizeRedacted: options.summarizeRedacted, onCompactionDeclined: options.onCompactionDeclined }),
      }),
    ],
  });
}

type RevisionRow = { seq: number; kind: string; version: number; content: string };
async function replayRevisions(
  stmt: ReturnType<DatabaseSync["prepare"]>, id: number,
  visit: (val: unknown, rev: RevisionRow, parsed: unknown) => Promise<{ nextVal?: unknown; stop?: boolean } | void> | { nextVal?: unknown; stop?: boolean } | void,
): Promise<void> {
  let val: unknown, ver: number | undefined;
  for (const rev of stmt.iterate(id) as Iterable<RevisionRow>) {
    const parsed: unknown = JSON.parse(rev.content);
    if (rev.kind === "base") val = parsed;
    else if (rev.kind === "delta" && val !== undefined && ver === rev.version && Array.isArray(parsed)) val = apply(val, parsed as Op[]);
    else throw new Error("Invalid conversation document revision");
    ver = rev.version;
    const res = await visit(val, rev, parsed);
    if (res && "nextVal" in res) val = res.nextVal;
    if (res?.stop) break;
  }
}

async function prepareRevisionCleanup(db: DatabaseSync, redact: (text: string) => string, sealer?: SettingsSecretSealer, options: CredentialSealingOptions = {}) {
  if (!tableExists(db, "document_revisions")) return [];
  const ids = db.prepare("SELECT DISTINCT document_id FROM document_revisions").all() as Array<{ document_id: number }>;
  const read = readRevisionsStmt(db);
  const settingsIds = new Set<number>(), liveIds = new Set<number>(), transcriptIds = new Set<number>();
  if (tableExists(db, "documents")) {
    for (const row of db.prepare("SELECT id, record FROM documents").iterate() as Iterable<{ id: number; record: string }>) {
      const kind = (JSON.parse(row.record) as { kind?: string }).kind;
      if (sealer && kind === "kulo.settings") settingsIds.add(row.id);
      if (kind === "pi.live") liveIds.add(row.id);
      else if (isTranscriptDoc(kind)) transcriptIds.add(row.id);
    }
    if (sealer) for (const id of settingsIds) await replayRevisions(read, id, async (v) => ({ nextVal: await sealer.unseal(v) }));
  }
  const changes: Array<{ documentId: number; seq: number; content: string }> = [];
  for (const { document_id: id } of ids) {
    const isSettings = Boolean(sealer && settingsIds.has(id));
    const redactOpts: RedactCredentialDataOptions = {
      preserveSealedReferences: Boolean(sealer),
      ...(liveIds.has(id) ? { nativeContent: "live" as const, isKnownSecret: options.isKnownSecret }
        : transcriptIds.has(id) ? { nativeContent: "records" as const, isKnownSecret: options.isKnownSecret } : {}),
    };
    let dirty = false;
    await replayRevisions(read, id, async (v, rev, parsed) => {
      if (isSettings) {
        const unsealed = await sealer!.unseal(v), sealed = await sealer!.seal(unsealed);
        const { value: nextVal, changed } = redactCredentialDataTracked(sealed, redact, redactOpts);
        if (rev.kind !== "base" || changed || JSON.stringify(nextVal) !== JSON.stringify(parsed)) { dirty = true; return { stop: true }; }
        return { nextVal: unsealed };
      }
      if (redactCredentialDataTracked(v, redact, redactOpts).changed) { dirty = true; return { stop: true }; }
    });
    if (!dirty) continue;
    await replayRevisions(read, id, async (v, rev) => {
      const unsealed = isSettings ? await sealer!.unseal(v) : v;
      const sealed = isSettings ? await sealer!.seal(unsealed) : unsealed;
      changes.push({ documentId: id, seq: rev.seq, content: JSON.stringify(redactCredentialData(sealed, redact, redactOpts)) });
      return { nextVal: unsealed };
    });
  }
  return changes;
}

async function scrubDatabase(filename: string, redact: (text: string) => string, sealer?: SettingsSecretSealer, options: CredentialSealingOptions = {}): Promise<number> {
  assertRegularFile(filename, "Conversation storage");
  const pendingFile = `${filename}.redaction-pending`;
  if (fs.existsSync(pendingFile) && !fs.lstatSync(pendingFile).isFile()) throw new Error("Conversation cleanup marker is invalid");
  const db = new DatabaseSync(filename);
  let inTx = false;
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA secure_delete = ON");
    assertIntegrity(db, "Conversation storage");
    checkpoint(db);
    const dataVer = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const ver = dataVer();
    const revisions = await prepareRevisionCleanup(db, redact, sealer, options);
    const records: Array<{ table: (typeof RECORD_TABLES)[number]; id: number; record: string }> = [];
    for (const table of RECORD_TABLES) {
      if (!tableExists(db, table)) continue;
      for (const row of db.prepare(`SELECT id, record FROM ${table}`).iterate() as Iterable<{ id: number; record: string }>) {
        const { value: next, changed } = redactCredentialDataTracked(JSON.parse(row.record), redact, { nativeContent: "records", isKnownSecret: options.isKnownSecret });
        if (changed) records.push({ table, id: row.id, record: JSON.stringify(next) });
      }
    }
    db.exec("BEGIN EXCLUSIVE");
    inTx = true;
    if (dataVer() !== ver) throw new Error("Conversation storage changed during cleanup");
    if (revisions.length) {
      const updRev = db.prepare("UPDATE document_revisions SET kind = 'base', content = ? WHERE document_id = ? AND seq = ?");
      for (const r of revisions) updRev.run(r.content, r.documentId, r.seq);
    }
    for (const table of RECORD_TABLES) {
      const subset = records.filter((r) => r.table === table);
      if (!subset.length) continue;
      const upd = db.prepare(`UPDATE ${table} SET record = ? WHERE id = ?`);
      for (const r of subset) upd.run(r.record, r.id);
    }
    const rows = revisions.length + records.length;
    if (rows > 0 && !fs.existsSync(pendingFile)) fs.writeFileSync(pendingFile, "1\n", { flag: "wx", mode: 0o600 });
    db.exec("COMMIT");
    inTx = false;
    if (rows > 0 || fs.existsSync(pendingFile)) {
      checkpoint(db);
      db.exec("VACUUM");
      checkpoint(db);
      fs.rmSync(pendingFile);
    }
    return rows;
  } finally {
    if (inTx) db.exec("ROLLBACK");
    db.close();
  }
}

function historicalUserText(value: unknown): { conversationId: number; text: string } | undefined {
  if (!isRecord(value) || (value.kind !== UserEntry.kind && value.kind !== KuloUserEntry.kind && value.kind !== CoordinatorEventEntry.kind)) return undefined;
  if (!Number.isSafeInteger(value.conversationId) || Number(value.conversationId) < 1) throw new Error("Invalid historical user conversation");
  const cid = Number(value.conversationId);
  if (value.kind === CoordinatorEventEntry.kind) {
    const d = value.data as { eventKind?: unknown; manualText?: unknown } | undefined;
    return d?.eventKind === "user_task_instruction" && typeof d.manualText === "string" && d.manualText ? { conversationId: cid, text: d.manualText } : undefined;
  }
  if (value.kind === KuloUserEntry.kind && typeof (value.data as { text?: unknown } | undefined)?.text === "string") {
    return { conversationId: cid, text: (value.data as { text: string }).text };
  }
  const messages = Array.isArray(value.model) ? value.model as Array<{ role?: unknown; content?: unknown }> : [];
  const text = messages.filter((m) => m.role === "user").flatMap((m) =>
    typeof m.content === "string" ? [m.content]
      : Array.isArray(m.content) ? m.content.flatMap((b: unknown) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [])) : [],
  ).join("\n");
  return text ? { conversationId: cid, text } : undefined;
}

async function collectHistoricalCredentials(files: readonly string[], archiveRequested: boolean) {
  const requests: Array<{ text: string; requestId: string }> = [], inviteTokens = new Set<string>();
  const remember = (tokens: readonly string[]) => { for (const t of tokens) inviteTokens.add(t); };
  const discoverInvites = (val: unknown): void => {
    if (typeof val === "string") redactDeviceInvitationText(val, remember);
    else if (val && typeof val === "object") for (const child of Object.values(val)) discoverInvites(child);
  };
  for (const filename of files) {
    if (isMissingOrEmpty(filename)) continue;
    assertRegularFile(filename, "Conversation storage");
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assertIntegrity(db, "Conversation storage");
      for (const table of RECORD_TABLES) {
        if (!tableExists(db, table)) continue;
        for (const row of db.prepare(`SELECT id, record FROM ${table} ORDER BY id`).iterate()) {
          const raw = String(row.record), candidate = mayContainDeviceInvitation(raw);
          if (!candidate && (!archiveRequested || table !== "entries")) continue;
          const rec: unknown = JSON.parse(raw);
          if (candidate) discoverInvites(rec);
          if (!archiveRequested || table !== "entries") continue;
          const user = historicalUserText(rec);
          if (!user) continue;
          const insp = inspectSensitiveText(user.text);
          if (!insp.saveRequested || !insp.secrets.length) continue;
          if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1) throw new Error("Invalid historical user entry");
          requests.push({ text: user.text, requestId: `history:${user.conversationId}:${row.id}` });
        }
      }
      if (tableExists(db, "document_revisions")) {
        const candidates = new Set<number>();
        for (const row of db.prepare("SELECT document_id, content FROM document_revisions").iterate()) {
          if (mayContainDeviceInvitation(String(row.content))) candidates.add(Number(row.document_id));
        }
        const read = readRevisionsStmt(db);
        for (const id of candidates) await replayRevisions(read, id, (v) => { discoverInvites(v); });
      }
    } finally { db.close(); }
  }
  return { requests, inviteTokens };
}

function historicalInvitePatterns(inviteTokens: Set<string>): RegExp[] {
  const values = new Set<string>();
  for (const token of inviteTokens) {
    const b = Buffer.from(token), b64 = b.toString("base64"), enc = encodeURIComponent(b64);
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
  const files = [path.join(stateDir, "kulo.sqlite")], backups = path.join(stateDir, "backups");
  if (fs.existsSync(backups)) {
    if (!fs.lstatSync(backups).isDirectory()) throw new Error("Conversation backup directory is invalid");
    for (const entry of fs.readdirSync(backups)) {
      if (/^kulo-[a-zA-Z0-9_.-]+\.sqlite$/.test(entry) || /^kulo-before-state-v[23]\.sqlite\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(entry)) {
        files.push(path.join(backups, entry));
      }
    }
  }
  let databases = 0, rows = 0;
  try {
    const digest = options.watermark?.secretsDigest, cleanFiles: string[] = [];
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
    const trackedOpts: CredentialSealingOptions = digest && options.rememberSecrets
      ? { ...options, rememberSecrets: (vals) => { if (vals.length) discoveredSecrets = true; options.rememberSecrets!(vals); } } : options;
    const cleanupOpts = knownInvites.length
      ? { ...trackedOpts, isKnownSecret: (t: string) => knownInvites.some((p) => t.search(p) >= 0) || Boolean(trackedOpts.isKnownSecret?.(t)) } : trackedOpts;
    const sealer = trackedOpts.vault ? new SettingsSecretSealer({ ...trackedOpts, vault: trackedOpts.vault }, withoutInvites) : undefined;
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
    const scrubTargets = digest && (inviteTokens.size > 0 || requests.length > 0) ? files : scanFiles, scrubbed = new Set<string>();
    const scrubList = async (list: readonly string[]) => {
      for (const f of list) {
        if (scrubbed.has(f) || isMissingOrEmpty(f)) continue;
        rows += await scrubDatabase(f, (t) => redact(withoutInvites(t)), sealer, cleanupOpts);
        scrubbed.add(f);
        databases++;
      }
    };
    await scrubList(scrubTargets);
    if (digest && discoveredSecrets && scrubTargets !== files) await scrubList(cleanFiles);
    const skippedClean = cleanFiles.filter((f) => !scrubbed.has(f)).length;
    if (digest) recordScrubWatermark(stateDir, [...cleanFiles, ...scrubbed], digest);
    return { databases: databases + skippedClean, rows };
  } catch {
    throw Object.assign(new Error("未能安全清理对话中的凭据，请确认没有其他 Kulo 进程占用本地记录。"), { code: "credential_history_unavailable" });
  }
}

export const BUILTIN_MEMORY_REDACTION_PENDING_FILE = "memory.sqlite.redaction-pending";

/** Physically scrubs secrets/invitations from `memory.sqlite` (and FTS5 index) with secure_delete + VACUUM + truncate checkpoint. */
export async function scrubBuiltinMemorySecrets(
  stateDir: string, redact: (text: string) => string,
  options: { isKnownSecret?: (text: string) => boolean; watermark?: ScrubWatermarkOptions } = {},
): Promise<{ deletedRows: number }> {
  const dbPath = path.join(stateDir, "memory.sqlite"), markerPath = path.join(stateDir, BUILTIN_MEMORY_REDACTION_PENDING_FILE);
  const hadPendingMarker = fs.existsSync(markerPath), digest = options.watermark?.secretsDigest;
  const rmMarker = () => { try { fs.rmSync(markerPath, { force: true }); } catch {} };
  if (digest && !hadPendingMarker) {
    const status = checkScrubWatermarkFile(stateDir, dbPath, readScrubWatermark(stateDir), digest);
    if (status === "skip") { rmMarker(); return { deletedRows: 0 }; }
    if (status === "clean") return { deletedRows: 0 };
  }
  if (isMissingOrEmpty(dbPath)) { rmMarker(); return { deletedRows: 0 }; }
  assertRegularFile(dbPath, "Built-in memory storage");
  const db = new DatabaseSync(dbPath);
  let deletedRows = 0;
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
    assertIntegrity(db, "Built-in memory storage");
    if (tableExists(db, "memories")) {
      const hasFts = tableExists(db, "memories_fts");
      if (hasFts) { try { db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1);"); } catch {} }
      const matchedIds: string[] = [];
      for (const row of db.prepare("SELECT id, content FROM memories").iterate() as Iterable<{ id: string; content: string }>) {
        const text = String(row.content ?? "");
        if (redact(text) !== text || redactSensitiveText(text) !== text || redactDeviceInvitationText(text) !== text || Boolean(options.isKnownSecret?.(text))) {
          matchedIds.push(String(row.id));
        }
      }
      const needsCompact = matchedIds.length > 0 || hadPendingMarker;
      if (needsCompact && !hadPendingMarker) fs.writeFileSync(markerPath, `${Date.now()}\n`, { mode: 0o600 });
      if (matchedIds.length > 0 || (hasFts && hadPendingMarker)) {
        db.exec("BEGIN IMMEDIATE;");
        try {
          if (matchedIds.length) {
            const del = db.prepare("DELETE FROM memories WHERE id = ?");
            const delFts = hasFts ? db.prepare("DELETE FROM memories_fts WHERE memory_id = ?") : null;
            for (const id of matchedIds) { del.run(id); delFts?.run(id); }
          }
          if (hasFts) db.exec("DELETE FROM memories_fts WHERE memory_id NOT IN (SELECT id FROM memories)");
          db.exec("COMMIT;");
          deletedRows = matchedIds.length;
        } catch (err) { try { db.exec("ROLLBACK;"); } catch {} throw err; }
      }
      if (needsCompact) { db.exec("VACUUM;"); db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); }
    }
  } finally { db.close(); }
  rmMarker();
  if (digest) recordScrubWatermark(stateDir, [dbPath], digest);
  return { deletedRows };
}
