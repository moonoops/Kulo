import { randomUUID } from "node:crypto";
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { Api, Model, Message } from "@earendil-works/pi-ai";
import { CodemodeSandbox, renderDeclarations, renderToolSignature, type CodemodeTool } from "@earendil-works/pi-codemode";
import { defineExtension, GenerationTask, hook, type HookApi, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, compile, oneOf, opt, str } from "@earendil-works/pi-schema";
import { mcpTextBudget, redactSensitiveText } from "@kulo/protocol";
import { findActiveProactiveWakeInDescending, permitsForegroundBatch } from "./assistant-proactive-guard.js";
import { assertSafeObject, permitsBatchRead } from "./capability-kernel.js";
import { defineJsonTool, jsonToolResult, rawToolResult, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { isOnDeviceModelEndpoint } from "./local-model-endpoint.js";
import type { MainBrainAuthorizedTurn } from "./main-brain-acp-helpers.js";
import { recordBatchSubcallTrajectory, RunawayTrajectory, type RunawayObservation } from "./model-runaway.js";
import { activeArchiveTurn, type ArchiveRuntime } from "./orchestrator-tool-overflow.js";
import { markPushTopicPrivate } from "./push-privacy.js";
import type { RunHealthController } from "./run-health-extension.js";
import { KuloStateDoc } from "./state.js";
import { toolOutputArchive } from "./tool-output-archive.js";
import { healthToolTurnStart, healthToolUnavailable } from "./tools-health.js";
import { localBatchReads, mcpBatchArchiveRead, type LocalBatchHost } from "./tools-history.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";
import { isScopedWorkspace, workspaceTopic } from "./workspace-context.js";

const TOOL = "kulo_batch_read", ARCHIVE = "kulo_tool_output_read", HEALTH = "kulo_apple_health";
const KiB = 1024, MAX_OUT = 24 * KiB, MAX_INPUT = 1024 * KiB, WALL_MS = 5000;
const parameters = toolObj({
  code: str({ minLength: 1, maxLength: 16384 }),
  sources: opt(arr(oneOf(Object.keys(localBatchReads)), { maxItems: 8, uniqueItems: true })),
});
const valid = compile(parameters).check;
const failure = (code: string) => ({ ok: false as const, code });
const denied = failure("BATCH_ACCESS_DENIED"), limit = failure("BATCH_LIMIT_EXCEEDED");
const badInput = failure("BATCH_INVALID_ARGUMENTS");
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
let workers = 0;
function acquireWorker() {
  if (workers >= 4) throw new Error("batch capacity");
  ++workers;
  return () => { --workers; };
}

export interface BatchPrivacy {
  privateContext: boolean;
  privateHealth: boolean;
  excludeFromMemory: boolean;
  authorityStamp: string;
  healthClearEpoch?: number;
  healthConsentRevision?: number;
}

interface BatchAccess {
  signal?: AbortSignal;
  authorityStamp: string;
  markPrivateHealth(): void;
  authorize(name: string, privacy: BatchPrivacy): Promise<boolean>;
  read(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  redact(text: string): string;
  blocked?(name: string, args: unknown): boolean;
  record(calls: RunawayObservation[]): void;
}

// No fallback to the input object on conversion errors. A raw bigint from a
// data adapter has to cross the very first JSON boundary as a decimal string.
function approvedDto(input: unknown, redact: BatchAccess["redact"]) {
  const clean = (t: string) => redact(redactSensitiveText(t));
  const visit = (v: unknown, depth: number): unknown => {
    if (depth > 64 || v instanceof Error) throw new Error("invalid local data");
    if (typeof v === "bigint") return v.toString();
    // String(number) can abbreviate an exactly represented integer, e.g. 2^64.
    if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) return BigInt(v).toString();
    if (typeof v === "string") return clean(v);
    if (!v || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(x => visit(x, depth + 1));
    if (![null, Object.prototype].includes(Object.getPrototypeOf(v))) throw new Error("invalid local data");
    const dto: Record<string, unknown> = Object.create(null);
    for (const [k, x] of Object.entries(v)) {
      if (/^(data|details|structuredOutput|error|stack|diagnostics|sourceDeviceId|deviceName|metadata|meta|__proto__|prototype|constructor)$/i.test(k)) continue;
      dto[clean(k)] = visit(x, depth + 1);
    }
    return dto;
  };
  return redactCredentialData(visit(input, 0), clean);
}

function clip(value: unknown, budget: number, depth = 0): unknown {
  if (budget < 4 || depth > 24) return null;
  if (typeof value === "string") {
    let lo = 0, hi = Math.min(value.length, budget);
    while (lo < hi) {
      const n = Math.ceil((lo + hi) / 2);
      if (bytes(value.slice(0, n)) <= budget) lo = n;
      else hi = n - 1;
    }
    return value.slice(0, lo).replace(/[\ud800-\udbff]$/, "");
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    let left = budget - 2;
    for (const item of value) {
      const size = bytes(item) + (out.length ? 1 : 0);
      if (size > left) {
        if (!out.length && left >= 4) out.push(clip(item, left, depth + 1));
        break;
      }
      out.push(item);
      left -= size;
    }
    return out;
  }
  if (isRecord(value)) {
    let left = budget - 2;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value)) {
      left -= bytes(key) + 2;
      if (left < 4) break;
      const item = value[key], n = bytes(item);
      out[key] = n <= left ? item : clip(item, left, depth + 1);
      if (n > left) break;
      left -= n;
    }
    return out;
  }
  return bytes(value) <= budget ? value : null;
}

function bounded(value: unknown, inlineTextBytes?: number) {
  const originalBytes = bytes(value), full = { ok: true, value, truncated: false, originalBytes };
  const budget = inlineTextBytes === undefined ? MAX_OUT : mcpTextBudget(inlineTextBytes);
  if (bytes(full) <= budget) return full;
  if (inlineTextBytes !== undefined) {
    // A sandbox can return arbitrary JSON, including nested status and range
    // fields. Only page whole array elements. Never advance past a partial row
    // or automatically persist the result of user-defined code.
    if (Array.isArray(value)) {
      const page = { ...full, truncated: true, value: [] as unknown[], originalItems: value.length, nextOffset: value.length };
      let left = budget - bytes(page);
      for (const item of value) {
        left -= bytes(item) + (page.value.length ? 1 : 0);
        if (left < 0) break;
        page.value.push(item);
      }
      if (page.value.length) return { ...page, nextOffset: page.value.length };
    }
    return { ...full, value: null, truncated: true, hint: "No result fits. Return a smaller read-only selection." };
  }
  const part = clip(value, MAX_OUT - 256);
  return { ...full, value: part, truncated: true,
    ...(Array.isArray(part) && Array.isArray(value) ? { originalItems: value.length, nextOffset: part.length } : {}) };
}

function descriptor(name: string, spec = localBatchReads[name]!) {
  const tool = { name, inputSchema: spec.parameters };
  return { ...tool, description: renderToolSignature(tool, { inputMaxChars: 420 }) };
}
const description = [
  "Batch local reads 批量查询. Declare sources by tool name (default archive only). Private sources require on-device chat.",
  "For pure computation 计算 with known inputs, set sources:[] for an empty tools object. No dispatch or device access needed.",
  "Async JS body, return JSON. No network, logs or persistence. 8 calls, 2 concurrent, 5s, 24KiB out. Stop on BATCH_LIMIT_EXCEEDED.",
  renderDeclarations({ tools: Object.keys(localBatchReads).map(name => ({
    name, inputSchema: descriptor(name).inputSchema, execute: () => undefined,
  })) }),
].join("\n");

export async function runBatchRead(input: unknown, access: BatchAccess, inlineTextBytes?: number) {
  const started = performance.now(), stop = new AbortController();
  const signal = access.signal ? AbortSignal.any([access.signal, stop.signal]) : stop.signal;
  const privacy: BatchPrivacy = {
    privateContext: false, privateHealth: false, excludeFromMemory: false, authorityStamp: access.authorityStamp,
  };
  const done = (result: unknown) => ({ result, privacy });
  if (!valid(input) || !input.code.trim() || input.code.includes("\0") || Buffer.byteLength(input.code) > 16 * KiB) return done(badInput);
  const sources = input.sources ?? [ARCHIVE];
  const source = (name: string) => name === ARCHIVE && inlineTextBytes !== undefined ? mcpBatchArchiveRead : localBatchReads[name]!;
  // A calculation inherits only the foreground tool grant. Keep its authority
  // checks separate from the (empty) set of capabilities exposed to QuickJS.
  const grants = sources.length ? sources : [TOOL];
  const observations: RunawayObservation[] = [];
  let calls = 0, total = 0, inflight = 0, flood = false, invalid = false;
  const waiting: Array<() => void> = [];
  async function authorize(name: string) {
    if (invalid || signal.aborted) return false;
    try {
      if (await access.authorize(name, privacy)) return !signal.aborted;
    } catch {
      // Losing the authority snapshot invalidates every result in the VM.
    }
    invalid = true;
    stop.abort();
    return false;
  }

  async function execute(name: string, raw: unknown, sub: AbortSignal) {
    if (++calls > 8) {
      if (calls > 16) { flood = true; stop.abort(); }
      return limit;
    }
    const spec = source(name);
    let args: Record<string, unknown>;
    try {
      args = assertSafeObject(raw, name);
      if (bytes(args) > 16 * KiB || !spec.valid(args)) return badInput;
    } catch { return badInput; }
    if (inflight >= 2) await new Promise<void>(resolve => waiting.push(resolve));
    else ++inflight;
    const record: RunawayObservation = { name, args, result: null, failed: true };

    try {
      if (sub.aborted || !await authorize(name) || sub.aborted) return denied;
      if (access.blocked?.(name, args)) return failure("runaway_action_blocked");
      observations.push(record);
      const rawResult = await access.read(name, args, sub);
      if (sub.aborted || !await authorize(name) || sub.aborted) return denied;
      const dto = approvedDto(rawResult, access.redact);
      const size = bytes(dto);
      if (size > MAX_INPUT || total + size > 2 * MAX_INPUT) return record.result = limit;
      total += size;
      record.failed = false;
      return record.result = dto;
    } catch {
      return record.result = failure("BATCH_READ_FAILED");
    } finally {
      const wake = waiting.shift();
      if (wake) wake();
      else --inflight;
    }
  }

  // Preflight the entire declared set before starting any user code. A
  // rejected query, unused source, cancellation or empty hit cannot untaint it.
  const deadline = setTimeout(() => stop.abort(), WALL_MS - 100);
  let sandbox: CodemodeSandbox | undefined;
  const run = async () => {
    if (sources.some(name => name !== ARCHIVE)) {
      privacy.privateHealth = privacy.privateContext = privacy.excludeFromMemory = true;
      access.markPrivateHealth();
    }
    for (const name of grants) if (!await authorize(name)) return denied;
    const tools: CodemodeTool[] = sources.map(name => ({
      ...descriptor(name, source(name)), execute: (args, { signal }) => execute(name, args, signal),
    }));
    sandbox = new CodemodeSandbox({ tools, acquireWorker, memoryLimitBytes: 32 * MAX_INPUT, timeoutMs: WALL_MS });
    const result = await sandbox.execute(input.code, { signal, store: {} });
    if (invalid) return denied;
    if (flood) return limit;
    if (!result.ok) return failure(result.error.kind === "timeout" ? "BATCH_TIMEOUT" : "BATCH_EXECUTION_FAILED");
    for (const name of grants) if (!await authorize(name)) return denied;
    // Ignore storeWrites, output, error messages, stacks and call diagnostics.
    const out = bounded(redactCredentialData(result.value ?? null, access.redact), inlineTextBytes);
    return performance.now() - started > WALL_MS ? failure("BATCH_TIMEOUT") : out;
  };
  try {
    const aborted = new Promise<unknown>(resolve => {
      const cancel = () => resolve(invalid ? denied : flood ? limit : failure(access.signal?.aborted ? "BATCH_CANCELLED" : "BATCH_TIMEOUT"));
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    return done(await Promise.race([aborted, run()]));
  } catch {
    return done(failure("BATCH_EXECUTION_FAILED"));
  } finally {
    clearTimeout(deadline);
    stop.abort();
    await sandbox?.close();
    access.record(observations);
  }
}

type BatchDeps = Pick<LocalBatchHost, "harness" | "memory" | "ledger" | "health" | "redact"> & {
  archive: ArchiveRuntime;
  blocked: RunHealthController["isBatchSubcallBlocked"];
  record: RunHealthController["recordBatchSubcallTrajectory"];
  protectBatch(signal: AbortSignal, check: (model: Model<Api>) => boolean): boolean;
};
type ApiReader = Pick<HookApi, "snapshot" | "conversationId" | "models">;
const route = (m: Model<Api>) => JSON.stringify([m.api, m.provider, m.id, m.baseUrl]);
type Receipt = {
  turnKey: string; callId: string; route: string; privacy: BatchPrivacy; text: string; sources: string[]; isError: boolean;
};

async function current(deps: BatchDeps, api: ApiReader, ctx: Context) {
  const cid = api.conversationId, turn = await activeArchiveTurn(deps.archive, api, ctx);
  if (!turn || turn.scope.ticketId) return;
  const [conversation, state] = await Promise.all([
    deps.harness.conversation(cid, ctx), api.snapshot(KuloStateDoc, ctx),
  ]);
  if (!conversation || isScopedWorkspace(state, +cid)) return;
  const topic = workspaceTopic(state, +cid);
  if (!topic || topic.assistant?.mainBrain) return;
  const [agent, page] = await Promise.all([
    conversation.agent(ctx), conversation.entries({ minEntryId: turn.first }, 256, undefined, ctx),
  ]);
  if (page.next || !permitsForegroundBatch(isNaturalForegroundUserTurnEntries(page.items),
    findActiveProactiveWakeInDescending([...page.items].reverse()))) return;
  const model = agent.model && api.models.getModel(agent.model.provider, agent.model.modelId);
  const enabled = [...agent.tools, ...agent.callable].map(t => t.name);
  return { ...turn, topicId: topic.id, enabled, localRoute: model && isOnDeviceModelEndpoint(model.baseUrl) ? route(model) : undefined };
}
type Current = NonNullable<Awaited<ReturnType<typeof current>>>;

function healthCurrent(deps: BatchDeps, privacy: BatchPrivacy) {
  if (privacy.healthClearEpoch == null) return true;
  const ext = deps.health.getExtConfig?.();
  return !healthToolUnavailable(deps.health) && ext?.sourceState !== "owner_paused"
    && privacy.healthConsentRevision === ext?.consentRevision && privacy.healthClearEpoch === deps.health.getClearState().clearEpoch;
}

function stillAllowed(now: Current | undefined, grant: Pick<Receipt, "turnKey" | "privacy" | "route">, name: string) {
  return !!now && grant.turnKey === now.turnKey && grant.privacy.authorityStamp === now.scope.authorityStamp
    && (!grant.privacy.privateContext || (!!now.localRoute && now.localRoute === grant.route))
    && permitsBatchRead({ scope: "main", conversationId: now.scope.conversationId }, name, now.enabled);
}

export function createBatchReadExtension(deps: BatchDeps) {
  // Receipts are opaque, non-replayable across runs, and have no persistent
  // counterpart. On crash or eviction there is no script replay for delivery.
  const pending = new Map<string, Receipt>();
  const protectedRequests = new WeakSet<AbortSignal>();
  async function execute(input: unknown, api: ToolExecutionApi, ctx: Context) {
    const first = await current(deps, api, ctx);
    if (!first) return rawToolResult(jsonToolResult(denied, { isError: true, details: { code: denied.code } }));
    const conversationId = +api.conversationId, { turnKey } = first;
    const grant = { turnKey, route: first.localRoute ?? "" };
    const { result, privacy } = await runBatchRead(input, {
      authorityStamp: first.scope.authorityStamp, redact: deps.redact, signal: ctx.abortSignal,
      markPrivateHealth() {
        markPushTopicPrivate(deps.harness, first.topicId, [+first.first]);
        toolOutputArchive(deps.archive.stateDir).discard(turnKey);
      },
      async authorize(name, privacy) {
        const now = await current(deps, api, ctx);
        if (!stillAllowed(now, { ...grant, privacy }, name)) return false;
        if (name === HEALTH && privacy.healthClearEpoch == null) {
          privacy.healthClearEpoch = deps.health.getClearState().clearEpoch;
          privacy.healthConsentRevision = deps.health.getExtConfig?.().consentRevision;
        }
        return healthCurrent(deps, privacy);
      },
      read(name, args, signal) {
        const host: LocalBatchHost = {
          conversationId, ctx: withAbortSignal(signal, ctx), harness: deps.harness, redact: deps.redact,
          get ledger() { return deps.ledger; }, get memory() { return deps.memory; }, get health() { return deps.health; },
          readArchive: a => toolOutputArchive(deps.archive.stateDir).read(first.scope, a, turnKey),
        };
        return localBatchReads[name]!.read(host, args);
      },
      blocked: (name, args) => deps.blocked(api.conversationId, api.callId, name, args),
      record: calls => deps.record(api.conversationId, api.callId, calls),
    });
    // Only the host envelope is authoritative. The script's returned value
    // can itself contain arbitrary success flags, error codes and messages.
    const isError = !isRecord(result) || result.ok !== true;
    if (!privacy.privateContext) {
      const details: { code?: string; sourceFree?: true } = {};
      if (isError && isRecord(result) && typeof result.code === "string") details.code = result.code;
      if (valid(input) && input.sources?.length === 0) details.sourceFree = true;
      return rawToolResult(jsonToolResult(result, { isError, details }));
    }
    const receipt = randomUUID();
    if (grant.route && valid(input) && input.sources && !ctx.abortSignal?.aborted) {
      pending.set(receipt, { ...grant, privacy, text: JSON.stringify(result), callId: api.callId, sources: input.sources, isError });
      if (pending.size > 64) pending.delete(pending.keys().next().value!);
      setTimeout(() => pending.delete(receipt), 60_000).unref();
    }
    return rawToolResult({ output: [], details: {
      dataSource: "local-batch", receipt, privateContext: true, privateHealth: true, excludeFromMemory: true,
    } });
  }

  return defineExtension({
    name: "kulo-batch-read",
    tools: [defineJsonTool({
      name: TOOL, parameters, description, callers: ["model"], deferred: true, replay: "unsafe", execute,
      outputLimits: { maxBytes: MAX_OUT, maxLines: 1 },
    })],
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const start = healthToolTurnStart(messages);
        const projected: Message[] = [...messages], grants: Receipt[] = [];
        let changed = false;
        for (let i = start; i < messages.length; i++) {
          const msg = messages[i]!;
          if (msg.role !== "toolResult" || msg.toolName !== TOOL || !isRecord(msg.details)
              || msg.details.dataSource !== "local-batch") continue;
          const ref = msg.details.receipt;
          const r = typeof ref === "string" && pending.get(ref);
          let text = JSON.stringify(denied), isError = true;
          if (r && r.callId === msg.toolCallId) {
            const now = await current(deps, api, ctx);
            if (r.sources.every(name => stillAllowed(now, r, name)) && healthCurrent(deps, r.privacy)) {
              grants.push(r);
              text = r.text;
              isError = r.isError;
            }
          }
          changed = true;
          projected[i] = { ...msg, isError, content: [{ type: "text", text }] };
        }
        if (!changed) return;
        if (grants.length) {
          if (!ctx.abortSignal || !deps.protectBatch(ctx.abortSignal, model =>
            grants.every(r => route(model) === r.route && healthCurrent(deps, r.privacy)))) return;
          protectedRequests.add(ctx.abortSignal);
        }
        return { messages: projected };
      },
      // Do not commit another tool call derived from private data. This
      // guard outlives the short-lived receipt, even on a slow generation.
      afterResponse: (answer, _api, ctx) => {
        if (ctx.abortSignal && protectedRequests.has(ctx.abortSignal) && answer.content.some(b => b.type === "toolCall")) {
          answer.content = [{ type: "text", text: "私密批量读取已结束。其他操作需要新的用户请求。" }];
          answer.stopReason = "stop";
          delete answer.diagnostics;
          delete answer.errorMessage;
          delete answer.responseId;
        }
        return undefined;
      },
      afterRun: (run, api) => {
        for (const [id, r] of pending) if (r.turnKey === `durable:${api.conversationId}:${run.first}`) pending.delete(id);
        return undefined;
      },
    })],
  });
}

// Both ACP clients use the same dispatcher. A native client's next request
// cannot be fenced by Hub, so no private source is granted on this channel.
const trajectories = new WeakMap<object, RunawayTrajectory>();
export async function runMainBrainBatch(
  input: unknown, turn: MainBrainAuthorizedTurn,
  reauthorize: () => Promise<MainBrainAuthorizedTurn | undefined>, redact: (text: string) => string,
  inlineTextBytes?: number,
) {
  const isolated = valid(input) && input.sources?.length === 0;
  const output = isolated ? undefined : turn.output;
  if ((!output && !isolated) || !turn.batchForeground || turn.relayRequestId || turn.detached) return denied;
  const trajectory = output && (trajectories.get(output) ?? new RunawayTrajectory());
  if (output && trajectory) trajectories.set(output, trajectory);
  const { result, privacy } = await runBatchRead(input, {
    authorityStamp: "mcp", markPrivateHealth: turn.markPrivateHealth, redact,
    async authorize(name, privacy) {
      const now = await reauthorize();
      if (!now || now.output !== turn.output || now.envId !== turn.envId || now.conversationId !== turn.conversationId
        || now.detached || now.relayRequestId || !permitsForegroundBatch(now.batchForeground === true)
        || JSON.stringify(now.inputEntryIds) !== JSON.stringify(turn.inputEntryIds)) return false;
      await now.assertScope?.();
      return !privacy.privateContext && name === (isolated ? TOOL : ARCHIVE) && permitsBatchRead(
        { scope: "main", conversationId: now.conversationId }, name, now.enabledTools ?? [], now.scopedTools,
      );
    },
    // Only the final result crosses MCP. Keep local computations independent
    // from the client's page size and bounded by the sandbox's input limit.
    read: (_name, args) => output?.read(args, MAX_INPUT) ?? Promise.resolve(denied),
    blocked: (name, args) => trajectory?.isBlocked(name, args) ?? false,
    record: calls => { if (trajectory) recordBatchSubcallTrajectory(trajectory, calls); },
  }, mcpTextBudget(inlineTextBytes));
  return privacy.privateContext ? denied : result;
}
