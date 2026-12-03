import { createHash } from "node:crypto";
import { awaitWithContext, withCancel, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type ToolDiagnostic, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { getOrThrow, type BinaryReader, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { redactSensitiveText } from "@kulo/protocol";
import { neutralizeSpoofedInternalMarkers, registerAuthenticWorkerOverflowMarker } from "./internal-telemetry-strip.js";
import { KuloStateDoc, resolveTicketExecutionScope, type TicketExecutionScope } from "./state.js";

export const WORKER_OVERFLOW_WRAPPED_TOOLS = new Set(["bash", "powershell", "web_fetch"]);
export const WORKER_OVERFLOW_THRESHOLD_BYTES = 24 * 1024;
export const WORKER_OVERFLOW_HEAD_MAX_BYTES = 10 * 1024;
export const WORKER_OVERFLOW_TAIL_MAX_BYTES = 14 * 1024;
export const WORKER_OVERFLOW_TOTAL_CAP_BYTES = 48 * 1024;
export const WORKER_OVERFLOW_TOTAL_CAP_LINES = 1_800;
export const WORKER_OVERFLOW_HEAD_READ_MAX_BYTES = 12 * 1024;
export const WORKER_OVERFLOW_HEAD_READ_TIMEOUT_MS = 1_000;
export const WORKER_OVERFLOW_TICKET_DIR_CAP_BYTES = 20 * 1024 * 1024;
export const WORKER_OVERFLOW_DIR_NAME = ".kulo-overflow";
export const WORKER_OVERFLOW_MARKER_PREFIX = "[KULO_WORKER_OVERFLOW ";

export interface WorkerOverflowEvent {
  kind: "spilled" | "recovered" | "degraded_io" | "degraded_redaction";
  toolName: string;
  conversationId: number;
  callId: string;
  receiptId?: string;
}

export interface WorkerOverflowWrapOptions {
  redact: (text: string) => string;
  isKnownSecret?: (text: string) => boolean;
  thresholdBytes?: number;
  headMaxBytes?: number;
  tailMaxBytes?: number;
  totalCapBytes?: number;
  totalCapLines?: number;
  headReadMaxBytes?: number;
  headReadTimeoutMs?: number;
  ticketOverflowCapBytes?: number;
  onEvent?: (event: WorkerOverflowEvent) => void;
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
  return lines;
}

function sliceBounded(text: string, side: "head" | "tail", maxBytes: number, maxLines: number, completeHead = false): string {
  if (maxBytes <= 0 || maxLines <= 0) return "";
  const fromStart = side === "head";
  let low = 1;
  let high = Math.min(text.length, Math.floor(maxBytes));
  let kept = "";
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    let cut = fromStart ? length : text.length - length;
    const before = text.charCodeAt(cut - 1);
    const after = text.charCodeAt(cut);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      cut += fromStart ? -1 : 1;
    }
    const candidate = fromStart ? text.slice(0, cut) : text.slice(cut);
    if (Buffer.byteLength(candidate) <= maxBytes && countLines(candidate) <= maxLines) {
      kept = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  if (fromStart && (completeHead || kept.length < text.length)) {
    const newline = kept.lastIndexOf("\n");
    if (newline >= 0 && (completeHead || newline > kept.length - 240)) return kept.slice(0, newline + 1);
  }
  if (!fromStart && kept.length < text.length) {
    const newline = kept.indexOf("\n");
    if (newline >= 0 && newline < 240 && newline + 1 < kept.length) return kept.slice(newline + 1);
  }
  return kept;
}

async function recoverSpillHead(env: ExecutionEnv, path: string, maxBytes: number, timeoutMs: number, context: Context): Promise<string> {
  const { context: headContext, cancel } = withCancel(context);
  const timer = setTimeout(cancel, timeoutMs);
  timer.unref?.();
  let opening: ReturnType<ExecutionEnv["openBinaryReader"]> | undefined;
  let reader: BinaryReader | undefined;
  const close = async (opened: BinaryReader) => {
    try { await opened.close(withoutAbortSignal(context)); } catch { /* The environment may have disconnected. */ }
  };
  try {
    headContext.abortSignal?.throwIfAborted();
    opening = env.openBinaryReader(path, { noFollow: true }, headContext);
    reader = getOrThrow(await awaitWithContext(opening, headContext));
    const bytes = new Uint8Array(maxBytes);
    let offset = 0;
    while (offset < bytes.length) {
      headContext.abortSignal?.throwIfAborted();
      const read = reader.read(offset, bytes.length - offset, headContext);
      const chunk = getOrThrow(await awaitWithContext(read, headContext));
      if (chunk.length === 0) break;
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    // Without a decoder flush, an incomplete UTF-8 sequence at the read boundary is discarded.
    return new TextDecoder("utf-8").decode(bytes.subarray(0, offset), { stream: true });
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
    cancel();
    if (reader) await close(reader);
    else void opening?.then((result) => result.ok ? close(result.value) : undefined, () => undefined);
  }
}

type WorkerTicket = TicketExecutionScope["ticket"];

async function workerTicket(api: ToolExecutionApi, context: Context): Promise<WorkerTicket | undefined> {
  try {
    return resolveTicketExecutionScope(await api.snapshot(KuloStateDoc, context), api.conversationId)?.ticket;
  } catch {
    return undefined;
  }
}

function overflowReceiptId(ticket: WorkerTicket | undefined, api: ToolExecutionApi): string {
  const prefix = ticket?.id.replace(/[^a-z0-9_-]+/gi, "_").replace(/^[_-]+/, "").slice(0, 32) || "worker";
  const key = JSON.stringify([ticket?.id ?? api.conversationId, ticket?.runEpoch, api.callId]);
  return `${prefix}-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

const pendingWrites = new Map<string, Promise<string | undefined>>();

async function saveOverflow(env: ExecutionEnv, scratchDir: string, receipt: string, text: string, capBytes: number, context: Context): Promise<string | undefined> {
  const bytes = Buffer.byteLength(text);
  if (bytes > capBytes) return undefined;
  try {
    const directory = getOrThrow(await env.joinPath([scratchDir, WORKER_OVERFLOW_DIR_NAME], context));
    const filename = `${receipt}.log`;
    const key = JSON.stringify([env.id, directory]);
    const write = async () => {
      getOrThrow(await env.createDir(directory, { recursive: true }, context));
      if (typeof env.fileInfo === "function" && getOrThrow(await env.fileInfo(directory, context)).kind !== "directory") return;
      const entries = getOrThrow(await env.listDir(directory, context));
      let usedBytes = bytes;
      for (const entry of entries) {
        if (entry.name === filename) {
          if (entry.kind !== "file") return;
        } else if (entry.kind === "file") {
          usedBytes += entry.size;
        }
      }
      if (usedBytes > capBytes) return;
      const path = getOrThrow(await env.joinPath([directory, filename], context));
      getOrThrow(await env.writeFile(path, text, context));
      return path;
    };
    // Concurrent calls to this directory must observe already-admitted writes when checking the cap.
    const previous = pendingWrites.get(key);
    const pending = previous ? previous.then(write, write) : write();
    pendingWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (pendingWrites.get(key) === pending) pendingWrites.delete(key);
    }
  } catch {
    return undefined;
  }
}

function structuredRecord(result: ToolExecutionResult) {
  const value = result.structuredOutput;
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function withoutSpillReference(result: ToolExecutionResult): ToolExecutionResult {
  const structured = structuredRecord(result);
  const { fullOutputPath: _path, ...safe } = structured ?? {};
  return {
    ...result,
    ...(structured && { structuredOutput: safe }),
    ...(result.diagnostics && { diagnostics: result.diagnostics.filter((diag) => diag.code !== "full_output") }),
  };
}

function fullOutputPath(diagnostics: readonly ToolDiagnostic[]): string | undefined {
  for (const diag of diagnostics) {
    if (diag.code !== "full_output") continue;
    const path = diag.message.replace(/^Full output:\s*/i, "").trim();
    if (path) return path;
  }
  return undefined;
}

function fileHint(path: string | undefined): string {
  if (!path) return "";
  const field = /[\s\]"\\]/.test(path) ? JSON.stringify(path) : path;
  return ` file=${field} (use read or rg to inspect omitted output)`;
}

export function createWorkerOverflowWrapExtension(options: WorkerOverflowWrapOptions): Extension {
  const thresholdBytes = options.thresholdBytes ?? WORKER_OVERFLOW_THRESHOLD_BYTES;
  const headMaxBytes = options.headMaxBytes ?? WORKER_OVERFLOW_HEAD_MAX_BYTES;
  const tailMaxBytes = options.tailMaxBytes ?? WORKER_OVERFLOW_TAIL_MAX_BYTES;
  const totalCapBytes = Math.min(options.totalCapBytes ?? WORKER_OVERFLOW_TOTAL_CAP_BYTES, WORKER_OVERFLOW_TOTAL_CAP_BYTES);
  const totalCapLines = Math.min(options.totalCapLines ?? WORKER_OVERFLOW_TOTAL_CAP_LINES, WORKER_OVERFLOW_TOTAL_CAP_LINES);
  const headReadMaxBytes = Math.min(options.headReadMaxBytes ?? WORKER_OVERFLOW_HEAD_READ_MAX_BYTES, WORKER_OVERFLOW_HEAD_READ_MAX_BYTES);
  const headReadTimeoutMs = options.headReadTimeoutMs ?? WORKER_OVERFLOW_HEAD_READ_TIMEOUT_MS;
  const ticketCapBytes = options.ticketOverflowCapBytes ?? WORKER_OVERFLOW_TICKET_DIR_CAP_BYTES;
  const fitsInline = (text: string) => Buffer.byteLength(text) <= thresholdBytes && countLines(text) <= totalCapLines;
  const redact = (text: string) => options.redact(redactSensitiveText(text));
  const hasSecret = (text: string) => {
    try { return Boolean(options.isKnownSecret?.(text)); } catch { return true; }
  };
  const verifiedRedaction = (text: string) => {
    try {
      const safe = redact(text);
      return safe === redact(safe) && !hasSecret(safe) ? safe : undefined;
    } catch {
      return undefined;
    }
  };

  function preview(api: ToolExecutionApi, headSource: string, tailSource: string | undefined, marker: (head: string, tail: string) => string): string {
    const registerMarker = (markerLine: string) => {
      registerAuthenticWorkerOverflowMarker(Number(api.conversationId), api.callId, markerLine);
      return markerLine;
    };
    // With empty previews the marker has the largest possible omitted-byte count.
    const fullMarker = marker("", "");
    const bytes = totalCapBytes - Buffer.byteLength(fullMarker) - 4;
    const lines = totalCapLines - countLines(fullMarker) - 2;
    if (bytes <= 0 || lines <= 0) return registerMarker(sliceBounded(fullMarker, "head", totalCapBytes, totalCapLines));
    const spilled = tailSource !== undefined;
    const tailLimit = spilled ? options.tailMaxBytes ?? Infinity : tailMaxBytes;
    const keepBoth = Boolean(tailSource ?? headSource);
    // Give the recovered head its full budget once there is room for it and 4 KiB of tail.
    const tailReserve = spilled ? Math.min(tailLimit, 4 * 1024) : tailLimit;
    const headShare = bytes * headMaxBytes / (headMaxBytes + tailReserve || 1);
    const headBudget = keepBoth ? (spilled ? Math.floor(headShare) : Math.ceil(headShare)) : bytes;
    const head = neutralizeSpoofedInternalMarkers(
      sliceBounded(headSource, "head", Math.min(headBudget, headMaxBytes), keepBoth ? Math.ceil(lines / 2) : lines, spilled),
    );
    const tailBudget = Math.min(bytes - Buffer.byteLength(head), tailLimit);
    const tail = neutralizeSpoofedInternalMarkers(
      sliceBounded(tailSource ?? headSource.slice(head.length), "tail", tailBudget, lines - countLines(head)),
    );
    return [head, registerMarker(marker(head, tail)), tail].filter(Boolean).join("\n\n");
  }

  return defineExtension({
    name: "kulo-worker-overflow",
    wraps: [...WORKER_OVERFLOW_WRAPPED_TOOLS].map((toolName) => ({
      tool: toolName,
      wrap: (tool: ToolRegistration): ToolRegistration => ({
        ...tool,
        async execute(args, api, context) {
          const buffered: ToolDiagnostic[] = [];
          const flush = () => { for (const diag of buffered) api.diagnostic(diag); };
          const emit = (kind: WorkerOverflowEvent["kind"], receiptId?: string) => {
            options.onEvent?.({ kind, toolName, callId: api.callId, conversationId: Number(api.conversationId), receiptId });
          };
          let result: ToolExecutionResult;
          try {
            result = await tool.execute(args, {
              ...api,
              diagnostic(diag) {
                if (diag.code === "full_output") buffered.push(diag);
                else api.diagnostic(diag);
              },
            }, context);
          } catch (error) {
            try {
              if (buffered.length && !hasSecret(api.retainedOutput?.().text ?? "")) flush();
            } catch { /* Preserve the original execution error if reporting fails. */ }
            throw error;
          }

          const structured = structuredRecord(result);
          const explicit = Array.isArray(result.output) ? result.output : undefined;
          const retained = explicit ? undefined : api.retainedOutput?.();
          const raw = explicit
            ? explicit.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
            : retained?.text || (typeof structured?.output === "string" ? structured.output : "");
          const structuredPath = structured?.fullOutputPath;
          const spill = (typeof structuredPath === "string" && structuredPath.trim() ? structuredPath : undefined) ??
            fullOutputPath(buffered) ?? fullOutputPath(result.diagnostics ?? []);
          const truncated = Boolean(spill || structured?.truncated || retained?.truncated);
          if (!truncated && fitsInline(raw)) {
            if (buffered.length && !hasSecret(raw)) flush();
            return result;
          }

          const nonText = explicit?.filter((part) => part.type !== "text") ?? [];
          const withText = (text: string, base = result): ToolExecutionResult => ({ ...base, output: [{ type: "text", text }, ...nonText] });
          const env = api.env;
          if (truncated) {
            const recovered = spill && typeof env?.openBinaryReader === "function"
              ? await recoverSpillHead(env, spill, headReadMaxBytes, headReadTimeoutMs, context) : "";
            const secret = hasSecret(raw) || Boolean(recovered && hasSecret(recovered));
            const head = recovered ? verifiedRedaction(recovered) : "";
            const tail = verifiedRedaction(raw);
            const verified = head !== undefined && tail !== undefined;
            const safeSpill = !secret && verified ? spill : undefined;
            if (!secret && verified) flush();
            emit(!verified ? "degraded_redaction" : head ? "recovered" : "degraded_io");
            const text = preview(api, head ?? "", tail ?? "", (keptHead) =>
              `${WORKER_OVERFLOW_MARKER_PREFIX}omitted=unknown preview=${keptHead ? "head-tail" : "tail-only"}${fileHint(safeSpill)}${verified ? "" : " degraded=redaction_verification_failed"}]`);
            return withText(text, secret || !verified ? withoutSpillReference(result) : result);
          }

          const redacted = verifiedRedaction(raw);
          if (redacted === undefined) {
            emit("degraded_redaction");
            return withText(preview(api, "", "", () => `${WORKER_OVERFLOW_MARKER_PREFIX}omitted=${Buffer.byteLength(raw)} bytes degraded=redaction_verification_failed]`));
          }
          if (buffered.length && !hasSecret(raw)) flush();
          if (fitsInline(redacted)) return withText(redacted);

          const ticket = await workerTicket(api, context);
          const receipt = overflowReceiptId(ticket, api);
          const path = env && ticket?.scratchDir ? await saveOverflow(env, ticket.scratchDir, receipt, redacted, ticketCapBytes, context) : undefined;
          emit(path ? "spilled" : "degraded_io", receipt);
          const bytes = Buffer.byteLength(redacted);
          const text = preview(api, redacted, undefined, (head, tail) => {
            const omitted = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
            return `${WORKER_OVERFLOW_MARKER_PREFIX}omitted=${omitted} bytes receipt=${receipt}${path ? fileHint(path) : " degraded=storage_unavailable"}]`;
          });
          return withText(text);
        },
      }),
    })),
  });
}
