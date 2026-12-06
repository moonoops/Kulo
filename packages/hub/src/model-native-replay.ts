import { createHash, randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import { asRecord } from "./core/validation.js";
import { stableJson } from "./provider-connections.js";

type Obj = Record<string, unknown>;
export const MAX_NATIVE_CONTENT_BYTES = 2 * 1024 * 1024;
const REPLAY_ERROR = "模型原生搜索历史已变更，无法完整重放，请新建对话重试。";
const ENVELOPE_KEYS = new Set(["version", "provider", "api", "model", "responseId", "contentHash", "blocks"]);
const VISIBLE_BLOCK_TYPES = new Set(["text", "tool_use", "thinking", "redacted_thinking"]);
const GOOGLE_THOUGHT_SIG_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface NativeContentEnvelope {
  version: 1; provider: string; api: "anthropic-messages"; model: string;
  responseId?: string; contentHash: string; blocks: Obj[];
}
export type NativeContentMessage = AssistantMessage & { kuloNativeContent?: NativeContentEnvelope };
export interface NativeOpaqueField { owner: Record<string, unknown>; field: string; path: Array<string | number>; }
export interface NativeReplay { context: Context; restore: (payload: Record<string, unknown>) => Record<string, unknown>; active: boolean; release: () => void; }
interface ReplayAnchor { end: string; envelope: NativeContentEnvelope; visible: unknown[]; }

const activeReplayAnchors = new Map<string, ReplayAnchor>();

export const nativeContentHash = (content: AssistantMessage["content"]): string =>
  createHash("sha256").update(stableJson(content)).digest("hex");

export function assertNativeContentSize(value: unknown): void {
  if ((Array.isArray(value) && value.length > 1000) || Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_NATIVE_CONTENT_BYTES) {
    throw new Error("模型原生搜索历史超过保存上限，无法完整重放，请新建对话重试。");
  }
}

function parseEnvelope(value: unknown): NativeContentEnvelope | undefined {
  const env = asRecord(value);
  if (!env || env.version !== 1 || env.api !== "anthropic-messages"
    || Object.keys(env).some((k) => !ENVELOPE_KEYS.has(k))
    || typeof env.provider !== "string" || !env.provider || env.provider.length > 200
    || typeof env.model !== "string" || !env.model || env.model.length > 500
    || typeof env.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(env.contentHash)
    || (env.responseId !== undefined && (typeof env.responseId !== "string" || env.responseId.length > 500))
    || !Array.isArray(env.blocks) || !env.blocks.length || env.blocks.length > 1000
    || env.blocks.some((b) => typeof asRecord(b)?.type !== "string")) return undefined;
  assertNativeContentSize(env);
  return env as unknown as NativeContentEnvelope;
}

function visibleWireContent(content: AssistantMessage["content"], model: Model<Api>): unknown[] {
  return content.flatMap((b): unknown[] => {
    if (b.type === "text") return b.text.trim() ? [["text", sanitizeSurrogates(b.text)]] : [];
    if (b.type === "toolCall") return [["tool_use", b.id, b.name.toLowerCase(), b.arguments ?? {}]];
    if (b.redacted) return [["redacted_thinking", b.thinkingSignature]];
    if (!b.thinking.trim() && !b.thinkingSignature?.trim()) return [];
    return b.thinkingSignature?.trim() || asRecord(model.compat)?.allowEmptySignature === true
      ? [["thinking", sanitizeSurrogates(b.thinking), b.thinkingSignature ?? ""]]
      : [["text", sanitizeSurrogates(b.thinking)]];
  });
}

function wireContent(content: unknown[]): unknown[] {
  return content.flatMap((v): unknown[] => {
    const b = asRecord(v);
    if (!b) return [];
    if (b.type === "text") return typeof b.text === "string" && b.text.trim() ? [["text", b.text]] : [];
    if (b.type === "tool_use") return [["tool_use", b.id, String(b.name).toLowerCase(), b.input ?? {}]];
    if (b.type === "thinking") return [["thinking", b.thinking, b.signature]];
    if (b.type === "redacted_thinking") return [["redacted_thinking", b.data]];
    return [["unknown", b.type]];
  });
}

export function assertNativeBlocksMatch(blocks: Obj[], message: AssistantMessage, model: Model<Api>): void {
  if (stableJson(wireContent(blocks.filter((b) => VISIBLE_BLOCK_TYPES.has(String(b.type))))) !== stableJson(visibleWireContent(message.content, model))) {
    throw new Error(REPLAY_ERROR);
  }
}

const isGoogleSig = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_NATIVE_CONTENT_BYTES && v.length % 4 === 0 && GOOGLE_THOUGHT_SIG_RE.test(v);
const isOpaqueSig = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_NATIVE_CONTENT_BYTES && !/^\s*[\[{]/.test(v);
const matchesEnvelope = (env: NativeContentEnvelope | undefined, msg: Obj): env is NativeContentEnvelope =>
  Boolean(env && env.provider === msg.provider && env.api === msg.api && env.model === msg.model
    && env.responseId === msg.responseId && env.contentHash === nativeContentHash(msg.content as AssistantMessage["content"]));

function matchReplayAnchor(blocks: unknown[], startIdx: number, anchors: Map<string, ReplayAnchor>): { anchor: ReplayAnchor; end: number } | undefined {
  const marker = asRecord(blocks[startIdx]);
  const anchor = marker?.type === "text" && typeof marker.text === "string" ? anchors.get(marker.text) : undefined;
  if (!anchor) return undefined;
  const end = blocks.findIndex((c, after) => after > startIdx && asRecord(c)?.type === "text" && asRecord(c)?.text === anchor.end);
  if (end < 0 || stableJson(wireContent(blocks.slice(startIdx + 1, end))) !== stableJson(anchor.visible)) throw new Error(REPLAY_ERROR);
  return { anchor, end };
}

export function nativeAssistantOpaqueFields(value: unknown): NativeOpaqueField[] {
  const msg = asRecord(value);
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const fields: NativeOpaqueField[] = [];
  const push = (owner: Obj | undefined, field: string, path: Array<string | number>) => {
    if (owner && typeof owner[field] === "string" && owner[field]) fields.push({ owner, field, path: [...path, field] });
  };
  if (msg.api === "google-vertex" || msg.api === "google-generative-ai") {
    const slots = { thinking: "thinkingSignature", text: "textSignature", toolCall: "thoughtSignature" } as const;
    msg.content.forEach((item, i) => {
      const b = asRecord(item); const slot = b ? slots[b.type as keyof typeof slots] : undefined;
      if (slot && isGoogleSig(b![slot])) fields.push({ owner: b!, field: slot, path: ["content", i, slot] });
    });
    return fields;
  }
  if ((msg.api === "anthropic-messages" || msg.api === "bedrock-converse-stream") && msg.kuloNativeContent === undefined) {
    msg.content.forEach((item, i) => {
      const b = asRecord(item);
      if (b?.type === "thinking" && isOpaqueSig(b.thinkingSignature)) fields.push({ owner: b, field: "thinkingSignature", path: ["content", i, "thinkingSignature"] });
    });
    return fields;
  }
  if (msg.api !== "anthropic-messages") return [];
  const env = parseEnvelope(msg.kuloNativeContent);
  if (!matchesEnvelope(env, msg)) return [];
  assertNativeBlocksMatch(env.blocks, msg as unknown as AssistantMessage, { compat: { allowEmptySignature: true } } as Model<Api>);
  const sigs = new Set<string>();
  env.blocks.forEach((b, i) => {
    const bp = ["kuloNativeContent", "blocks", i];
    if (b.type === "thinking") { push(b, "signature", bp); if (typeof b.signature === "string") sigs.add(b.signature); }
    if (b.type === "redacted_thinking") { push(b, "data", bp); if (typeof b.data === "string") sigs.add(b.data); }
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      b.content.forEach((it, j) => { const r = asRecord(it); if (r?.type === "web_search_result") push(r, "encrypted_content", [...bp, "content", j]); });
    }
    if (b.type === "text" && Array.isArray(b.citations)) {
      b.citations.forEach((it, j) => { const c = asRecord(it); if (c?.type === "web_search_result_location") push(c, "encrypted_index", [...bp, "citations", j]); });
    }
  });
  msg.content.forEach((item, i) => {
    const b = asRecord(item);
    if (b?.type === "thinking" && typeof b.thinkingSignature === "string" && sigs.has(b.thinkingSignature)) push(b, "thinkingSignature", ["content", i]);
  });
  return fields;
}

export function nativeWireOpaqueFields(value: unknown): NativeOpaqueField[] {
  const payload = asRecord(value);
  const fields: NativeOpaqueField[] = [];
  if (Array.isArray(payload?.contents)) {
    payload.contents.forEach((item, ci) => {
      const c = asRecord(item);
      if (c?.role === "model" && Array.isArray(c.parts)) {
        c.parts.forEach((cand, pi) => {
          const part = asRecord(cand);
          if (part && isGoogleSig(part.thoughtSignature)) fields.push({ owner: part, field: "thoughtSignature", path: ["contents", ci, "parts", pi, "thoughtSignature"] });
        });
      }
    });
  }
  if (!Array.isArray(payload?.messages)) return fields;
  const pushSig = (b: Obj | undefined, mi: number, bi: number, checkOpaque: boolean) => {
    const ok = (v: unknown) => (checkOpaque ? isOpaqueSig(v) : typeof v === "string" && Boolean(v));
    if (b?.type === "thinking" && ok(b.signature)) fields.push({ owner: b, field: "signature", path: ["messages", mi, "content", bi, "signature"] });
    if (b?.type === "redacted_thinking" && ok(b.data)) fields.push({ owner: b, field: "data", path: ["messages", mi, "content", bi, "data"] });
  };
  payload.messages.forEach((item, mi) => {
    const msg = asRecord(item);
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
    for (let i = 0; i < msg.content.length; i++) {
      const matched = matchReplayAnchor(msg.content, i, activeReplayAnchors);
      if (!matched) { pushSig(asRecord(msg.content[i]), mi, i, true); continue; }
      for (let bi = i + 1; bi < matched.end; bi++) pushSig(asRecord(msg.content[bi]), mi, bi, false);
      i = matched.end;
    }
  });
  return fields;
}

export function prepareNativeReplay(context: Context, model: Model<Api>): NativeReplay {
  const noop = (): NativeReplay => ({ context, restore: (p) => p, active: false, release: () => {} });
  if (model.api !== "anthropic-messages") return noop();
  const anchors = new Map<string, ReplayAnchor>();
  const prefix = `kulo-native-replay:${randomUUID()}:`;
  const messages = context.messages.map((msg) => {
    if (msg.role !== "assistant" || msg.provider !== model.provider || msg.api !== model.api || msg.model !== model.id) return msg;
    const stored = (msg as NativeContentMessage).kuloNativeContent;
    if (stored === undefined) return msg;
    const env = parseEnvelope(stored);
    if (!matchesEnvelope(env, msg as unknown as Obj)) throw new Error(REPLAY_ERROR);
    const start = `${prefix}${anchors.size}:start`;
    const end = `${prefix}${anchors.size}:end`;
    anchors.set(start, { end, envelope: env, visible: structuredClone(visibleWireContent(msg.content, model)) });
    return { ...msg, content: [{ type: "text" as const, text: start }, ...structuredClone(msg.content), { type: "text" as const, text: end }] };
  });
  if (!anchors.size) return noop();
  for (const [m, a] of anchors) activeReplayAnchors.set(m, a);
  return {
    context: { ...context, messages }, active: true,
    release: () => { for (const m of anchors.keys()) activeReplayAnchors.delete(m); },
    restore: (payload) => {
      if (!Array.isArray(payload.messages)) throw new Error(REPLAY_ERROR);
      const restored = payload.messages.map((value) => {
        const msg = asRecord(value);
        if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return value;
        const content: unknown[] = [];
        for (let i = 0; i < msg.content.length; i++) {
          const matched = matchReplayAnchor(msg.content, i, anchors);
          if (!matched) { content.push(msg.content[i]); continue; }
          content.push(...structuredClone(matched.anchor.envelope.blocks));
          i = matched.end;
        }
        return { ...msg, content };
      });
      if (JSON.stringify(restored).includes(prefix)) throw new Error(REPLAY_ERROR);
      return { ...payload, messages: restored };
    },
  };
}
