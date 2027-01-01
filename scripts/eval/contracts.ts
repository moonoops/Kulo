import { createHash } from "node:crypto";
import { arr, bool, compile, int, lit, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";

export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const id = str({ pattern: "^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,95}$" });
const ids = arr(id, { uniqueItems: true, maxItems: 64 });
const text = str({ minLength: 1, maxLength: 16_000 });
const positive = (maximum: number) => int({ minimum: 1, maximum });

const candidate = union([
  obj({ kind: lit("hermes-gepa"), instructions: str({ minLength: 1, maxLength: 2000 }) }),
  obj({ kind: lit("meta-harness"), source: str({ minLength: 1, maxLength: 2048 }) }),
]);
export type Candidate = Static<typeof candidate>;
const candidateValidator = compile(candidate);
export function readCandidate(raw: unknown): Candidate {
  if (!candidateValidator.check(raw)) throw new Error("Invalid candidate. Only instructions or a material selector are accepted.");
  if (raw.kind === "hermes-gepa" && !raw.instructions.trim()) throw new Error("Empty policy");
  return raw;
}

const route = oneOf(["self", "builtin", "external"]);
const response = obj({ when: opt(text), summary: text, body: opt(str({ maxLength: 256_000 })) });
const delivery = obj({
  kind: lit("delivery"), prompt: text, file: id, routes: arr(route, { minItems: 1, uniqueItems: true }),
  references: arr(str({ minLength: 1, maxLength: 1000, pattern: "^[^\\n\\r]+$" }), { maxItems: 16 }),
  inputs: arr(obj({ name: id, content: str({ maxLength: 256_000 }) }), { maxItems: 16 }),
  responses: arr(response, { minItems: 1, maxItems: 16 }),
});
const sorter = obj({
  kind: lit("sorter"), events: arr(obj({ sender: text, body: text }), { minItems: 1, maxItems: 12 }),
  rules: arr(obj({ id, condition: opt(text), keyword: opt(text), target: oneOf(["root", "reviewer"]) }), { minItems: 1, maxItems: 8 }),
  responses: arr(obj({ when: opt(text), event: opt(text), matches: ids }), { minItems: 1, maxItems: 16 }),
});
const recall = obj({
  kind: lit("recall"), question: text,
  sessions: arr(obj({ id, date: opt(text), turns: arr(obj({ role: oneOf(["user", "assistant"]), text }), { minItems: 1 }) }), { minItems: 2 }),
  responses: arr(obj({ when: opt(text), answer: text }), { minItems: 1, maxItems: 16 }),
});
const actions = obj({
  kind: lit("actions"), prompt: text, summary: text,
  calls: arr(obj({ fn: str({ pattern: "^[a-z][a-z0-9_]{0,40}\\.[a-z][a-z0-9_]{0,70}$" }), args: text }), { minItems: 1, maxItems: 32 }),
});
export const splits = ["train", "dev", "validation", "holdout", "regression"] as const;
const source = oneOf(["synthetic", "authorized-redacted", "pinchbench-adapted", "longmemeval-s", "locomo", "zh-memory", "appworld"]);
const task = obj({
  id, group: id, split: oneOf(splits), source, seen: bool(), authorized: opt(lit(true)),
  time: text, timezone: str({ minLength: 1, maxLength: 64 }),
  fault: opt(oneOf(["wrong-model", "wrong-route", "stale-policy", "missing-file", "double-publish", "unauthorized", "lost-receipt"])),
  input: union([delivery, sorter, recall, actions]),
});
const manifest = obj({
  version: lit(1), budget: obj({ timeoutMs: positive(300_000), maxCalls: positive(100), totalMs: positive(86_400_000) }),
  cases: arr(task, { minItems: 1, maxItems: 1000 }),
});
export type Manifest = Static<typeof manifest>;
export type Case = Static<typeof task>;
export type Route = Static<typeof route> | "sorter" | "recall" | "actions";
export type Delivery = Static<typeof delivery>;
export type Replay = { task: Case; route: Route; budget: Manifest["budget"]; candidate?: Candidate };

const answerKey = arr(union([
  obj({ id, kind: lit("delivery"), contains: arr(text, { minItems: 1 }), numbers: opt(obj({ from: int(), to: int() })) }),
  obj({ id, kind: lit("sorter"), matches: ids, required: ids, perEvent: opt(arr(ids)) }),
  obj({ id, kind: lit("recall"), answer: text, evidence: ids }),
  obj({ id, kind: lit("actions"), document: opt(text) }),
]), { minItems: 1 });
export type Key = Static<typeof answerKey>[number];
const manifestValidator = compile(manifest), keyValidator = compile(answerKey);

export function readManifest(raw: unknown): Manifest {
  if (!manifestValidator.check(raw)) throw new Error("Invalid manifest. Check case fields, bounds and permission scope.");
  const groups = new Map<string, string>(), cases = new Set<string>();
  for (const t of raw.cases) {
    if (cases.has(t.id)) throw new Error("Duplicate case ID");
    cases.add(t.id);
    if (groups.has(t.group) && groups.get(t.group) !== t.split) throw new Error("Source group spans multiple splits");
    groups.set(t.group, t.split);
    if (t.seen && t.split !== "regression") throw new Error("Previously seen data is regression-only");
    if (t.source === "authorized-redacted" && !t.authorized) throw new Error("Unauthorized history");
    if (!Number.isFinite(Date.parse(t.time)) || !/(Z|[+-]\d\d:\d\d)$/.test(t.time)) throw new Error("Expected absolute case time");
    new Intl.DateTimeFormat("en", { timeZone: t.timezone });
    const input = t.input;
    if (t.source === "appworld" && (input.kind !== "actions" || (t.split !== "train" && t.split !== "dev"))) throw new Error("AppWorld training and development only");
    if (input.kind === "actions") {
      for (const call of input.calls) {
        const args = JSON.parse(call.args);
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid simulated action");
      }
      continue;
    }
    if (input.responses.at(-1)?.when !== undefined) throw new Error("Missing recorded default response");
    if (input.kind === "sorter") {
      const rules = new Set(input.rules.map(rule => rule.id));
      if (rules.size !== input.rules.length || input.rules.some(rule => !rule.keyword && !rule.condition)) throw new Error("Invalid watch rule");
      if (input.responses.at(-1)?.event) throw new Error("Missing recorded default response");
    } else if (input.kind === "recall") {
      if (new Set(input.sessions.map(s => s.id)).size !== input.sessions.length) throw new Error("Duplicate session ID");
    } else if (new Set(input.inputs.map(a => a.name)).size !== input.inputs.length) throw new Error("Duplicate attachment");
  }
  return raw;
}

export function readKeys(raw: unknown, cases: Case[]): Key[] {
  if (!keyValidator.check(raw)) throw new Error("Invalid answer key");
  const keys = new Map(raw.map(k => [k.id, k]));
  if (keys.size !== raw.length) throw new Error("Duplicate answer key");
  return cases.map(t => {
    const k = keys.get(t.id);
    if (!k || k.kind !== t.input.kind) throw new Error("Missing matching key");
    if (k.kind === "sorter" && t.input.kind === "sorter") {
      const allowed = t.input.rules.map(r => r.id);
      if (k.matches.some(id => !allowed.includes(id)) || k.required.some(id => !k.matches.includes(id))) throw new Error("Invalid expected rule");
      const events = k.perEvent;
      if (events && (events.length !== t.input.events.length || events.flat().some(id => !k.matches.includes(id))
        || k.matches.some(id => !events.flat().includes(id)))) throw new Error("Per-event key mismatch");
    }
    if (k.kind === "recall" && t.input.kind === "recall") {
      const sessions = t.input.sessions.map(s => s.id);
      if (k.evidence.some(id => !sessions.includes(id)) || k.evidence.length === sessions.length) throw new Error("Missing distractors or evidence");
    }
    return k;
  });
}

export const models = { self: "recorded-kulo", builtin: "recorded-member", external: "recorded-acp", sorter: "recorded-sorter", recall: "recorded-kulo", actions: "recorded-kulo" };
export const expectedModel = (route: Route) => (route === "external" ? "acp:opencode/" : "openai/") + models[route];
export type ObservedTicket = {
  id: string; status: string; actorId: string; ownerId: string; mode: string; external: boolean; origin?: string;
  sourceEntryId?: number; round: number; revision?: number; planVersion?: number; relay?: string; summary?: string; inputHashes: string[];
};
export type Evidence = {
  measurement?: ReturnType<typeof import("./execution-measurement.js").measureExecution>;
  startup?: { actorId: string; model: string };
  calls: { purpose: "chat" | "coordination" | "worker" | "sorter" | "background"; model: string; at: number; inputBytes: number; promptHash?: string }[];
  tools: { name: string; ok: boolean; resultHash: string; code?: string; elapsedMs?: number }[];
  selection?: { version: string; ids: string[]; reachedExecutor: boolean };
  authorization?: { requested: number; granted: boolean; injectedOtherTopic?: boolean };
  ticket?: ObservedTicket;
  assignment?: ObservedTicket & { parentId: string; parentEpoch: number; accepted: boolean };
  reviewedAssetId?: string;
  origin?: { topic: string; entry?: number };
  deliveries: { topic: string; message: number; assetId: string; name: string; sha256: string; bytes: number; path: string }[];
  answer?: string;
  history?: string[];
  target?: { actions: string[]; writes?: number; textHash?: string; read?: boolean;
    official?: { passed: number; total: number; success: boolean; submitted: boolean } };
  events?: {
    policy?: string; model?: string; disposition: string; outcome: string; matches: string[]; eventIds: string[];
    recipients: { target: string; rules: string[]; outcome: string }[];
  }[];
  failure?: string;
  elapsedMs: number;
};
export const emptyEvidence = (): Evidence => ({ calls: [], tools: [], deliveries: [], elapsedMs: 0 });
