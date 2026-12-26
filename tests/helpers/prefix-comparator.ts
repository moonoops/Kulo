import { createHash } from "node:crypto";

export type PrefixRelation = "EPOCH_START" | "IDENTICAL" | "APPEND_ONLY" | "DIVERGED" | "NOT_COMPARABLE";

export interface CapturedRequest {
  providerId: string;
  apiId: string;
  captureEpoch?: number;
  requestJson?: string;
}

interface PrefixComparison {
  relation: PrefixRelation;
  firstDifferencePointer?: string;
  /** UTF-8 offset in the compact JSON projection [tools, system, history prefix]. */
  firstDifferenceByte?: number;
  systemPromptSha256?: string;
  toolsSha256?: string;
  /** Hash up to the previous request's length, or the whole history at epoch start. */
  historyPrefixSha256?: string;
}

type JsonObject = Record<string, unknown>;
const isObject = (x: unknown): x is JsonObject => x !== null && typeof x === "object" && !Array.isArray(x);
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");

// Only the policy is unordered. Preserve field order in serialized prompts and tool definitions.
function policyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(policyValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, policyValue(value[key])]));
}

function project({ apiId, requestJson }: CapturedRequest) {
  if (!requestJson) return;
  let body: unknown;
  try {
    body = JSON.parse(requestJson);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!isObject(body) || typeof body.model !== "string" || !body.model) return;
  const responses = apiId === "openai-responses" || apiId === "openai-codex-responses";
  if (!responses && apiId !== "anthropic-messages" && apiId !== "openai-completions") return;
  const historyKey = responses ? "input" : "messages";
  const systemKey = responses ? "instructions" : "system";
  const history = body[historyKey];
  const system = body[systemKey];
  const tools = body.tools;
  if (!Array.isArray(history) || !history.every(isObject)) return;
  if (tools !== undefined && (!Array.isArray(tools) || !tools.every(isObject))) return;
  if (system !== undefined && typeof system !== "string" && !Array.isArray(system)) return;

  // Collect a multiset per section. Never strip a field called cache_control inside
  // a tool's JSON schema, arguments, or result data.
  const markers: string[] = [];
  function stripBlock(section: string, block: unknown) {
    if (!isObject(block) || !Object.hasOwn(block, "cache_control")) return block;
    const { cache_control, ...rest } = block;
    markers.push(JSON.stringify([section, policyValue(cache_control)]));
    return rest;
  }
  const cleanTools = tools?.map(tool => stripBlock("tools", tool));
  const cleanSystem = Array.isArray(system) ? system.map(block => stripBlock(systemKey, block)) : system;
  const messages = history.map(item => {
    const message = stripBlock(historyKey, item) as JsonObject;
    if (!Array.isArray(message.content)) return message;
    return { ...message, content: message.content.map(block => stripBlock(historyKey, block)) };
  });
  const policy = sha256([markers.sort(), policyValue(body.cache_control), body.prompt_cache_key, body.prompt_cache_retention]);
  return { model: body.model, policy, systemKey, historyKey, tools: cleanTools, system: cleanSystem, messages };
}

function firstDifference(a: unknown, b: unknown, pointer: string): string | undefined {
  if (a === b) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const diff = firstDifference(a[i], b[i], `${pointer}/${i}`);
      if (diff !== undefined) return diff;
    }
    if (a.length !== b.length) return `${pointer}/${Math.min(a.length, b.length)}`;
    return;
  }
  if (isObject(a) && isObject(b)) {
    const left = Object.keys(a);
    const right = Object.keys(b);
    for (const key of new Set([...left, ...right])) {
      const child = pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return child;
      const diff = firstDifference(a[key], b[key], child);
      if (diff !== undefined) return diff;
    }
    // A pure serialization-order change belongs to the containing object.
    if (left.some((key, index) => key !== right[index])) return pointer;
    return;
  }
  return pointer;
}

function firstDifferentByte(a: unknown[], b: unknown[]): number {
  const left = Buffer.from(JSON.stringify(a));
  const right = Buffer.from(JSON.stringify(b));
  let offset = 0;
  while (offset < left.length && left[offset] === right[offset]) offset++;
  return offset;
}

/** Compare consecutive successful transport captures from a single synthetic session. */
export function comparePrefix(previous: CapturedRequest | undefined, current: CapturedRequest): PrefixComparison {
  const next = project(current);
  const prev = previous && project(previous);
  if (!next || (previous && !prev)) return { relation: "NOT_COMPARABLE" };

  const start = !prev || previous?.providerId !== current.providerId || previous.apiId !== current.apiId
    || previous.captureEpoch !== current.captureEpoch || prev.model !== next.model || prev.policy !== next.policy;
  const history = start ? next.messages : next.messages.slice(0, prev.messages.length);
  const hashes = {
    systemPromptSha256: sha256(next.system ?? next.messages.filter(m => m.role === "system" || m.role === "developer")),
    toolsSha256: sha256(next.tools),
    historyPrefixSha256: sha256(history),
  };
  if (start) return { relation: "EPOCH_START", ...hashes };
  const pointer = firstDifference(prev.tools, next.tools, "/tools")
    ?? firstDifference(prev.system, next.system, "/" + next.systemKey)
    ?? firstDifference(prev.messages, history, "/" + next.historyKey);
  if (pointer !== undefined) {
    return {
      relation: "DIVERGED", ...hashes, firstDifferencePointer: pointer,
      firstDifferenceByte: firstDifferentByte([prev.tools, prev.system, prev.messages], [next.tools, next.system, history]),
    };
  }
  return { relation: next.messages.length === prev.messages.length ? "IDENTICAL" : "APPEND_ONLY", ...hashes };
}
