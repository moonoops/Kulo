import type { ExecutionTrustMode, InheritedBrowserSession } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";

export const BROWSER_SESSION_TOMBSTONE_TTL_MS = 5 * 60_000;
export const BROWSER_SESSION_TRANSFERRED_ERROR = "浏览器会话已移交后台任务，请勿继续操作旧页面。";

export type BrowserProfileMode = "persistent" | "ephemeral" | "auto_connect";

export type BrowserSessionInheritRejectReason =
  | "not_orchestrator" | "unsupported_domain" | "external_agent" | "scheduled_ticket"
  | "not_trusted_mode" | "read_only_worker" | "no_active_session" | "env_mismatch"
  | "auto_connect_session" | "active_handoff" | "concurrent_browser_call" | "worker_queued"
  | "transfer_commit_race";

export interface OrchestratorBrowserTransferCandidate {
  topicId: string; envId: string; sessionId: string;
  profileMode?: BrowserProfileMode; hasActiveHandoff: boolean; hasInFlightCall: boolean;
}

export interface ComputerBrowserTransferPort {
  activeOrchestratorBrowserEnvId(topicId: string): string | undefined;
  inspectOrchestratorBrowserForTransfer(topicId: string, targetEnvId?: string): OrchestratorBrowserTransferCandidate | undefined;
  commitOrchestratorBrowserTransferToTicket(input: {
    topicId: string; expectedSessionId: string; envId: string; ticketId: string; workerConversationId?: number; runEpoch: number;
  }): boolean;
}

export interface BrowserSessionTransferEligibilityInput {
  requested: boolean; isOrchestratorCaller: boolean; executionDomain: "computer" | "android";
  isExternalAgent: boolean; isScheduled: boolean; workerEffectiveMode: ExecutionTrustMode;
  isReadOnly: boolean; targetEnvId: string; candidate?: OrchestratorBrowserTransferCandidate;
  hasSameTurnBrowserCall: boolean; hasImmediateWorkerSlot: boolean;
}

export type BrowserSessionTransferDecision =
  | { eligible: true; candidate: InheritedBrowserSession }
  | { eligible: false; reason: BrowserSessionInheritRejectReason };

/** Evaluates all security & liveness gates for Orchestrator -> Worker browser session transfer. */
export function evaluateBrowserSessionTransferEligibility(input: BrowserSessionTransferEligibilityInput): BrowserSessionTransferDecision {
  const checks: Array<[boolean, BrowserSessionInheritRejectReason]> = [
    [!input.isOrchestratorCaller, "not_orchestrator"],
    [input.executionDomain !== "computer", "unsupported_domain"],
    [input.isExternalAgent, "external_agent"],
    [input.isScheduled, "scheduled_ticket"],
    [input.isReadOnly, "read_only_worker"],
    [input.workerEffectiveMode !== "trusted", "not_trusted_mode"],
    [!input.candidate, "no_active_session"],
    [Boolean(input.candidate && input.candidate.envId !== input.targetEnvId), "env_mismatch"],
    [input.candidate?.profileMode === "auto_connect", "auto_connect_session"],
    [Boolean(input.candidate?.hasActiveHandoff), "active_handoff"],
    [Boolean(input.candidate?.hasInFlightCall || input.hasSameTurnBrowserCall), "concurrent_browser_call"],
    [!input.hasImmediateWorkerSlot, "worker_queued"],
  ];
  const failed = checks.find(([cond]) => cond);
  return failed
    ? { eligible: false, reason: failed[1] }
    : { eligible: true, candidate: { envId: input.candidate!.envId, sessionId: input.candidate!.sessionId } };
}

export function hasImmediateWorkerSlotForNewTicket(input: {
  paused: boolean; maxConcurrentWorkers: number; activeHolders: readonly string[];
  queuedRunnableAheadCount: number; writeConflictExists: boolean; targetDevicesOnline: boolean;
}): boolean {
  return !input.paused && input.targetDevicesOnline && !input.writeConflictExists &&
    input.activeHolders.length + input.queuedRunnableAheadCount < input.maxConcurrentWorkers;
}

/** Short-lived in-memory tombstone registry rejecting racing Orchestrator `kulo_browser` calls after handoff. */
export class TransferredBrowserSessionTombstones {
  readonly #ttlMs: number;
  readonly #entries = new Map<string, number>();

  constructor(ttlMs = BROWSER_SESSION_TOMBSTONE_TTL_MS) { this.#ttlMs = ttlMs; }

  mark(sessionId: string, now = Date.now()): void {
    for (const [k, exp] of this.#entries) if (exp <= now) this.#entries.delete(k);
    this.#entries.set(sessionId, now + this.#ttlMs);
  }

  has(sessionId: string, now = Date.now()): boolean {
    const exp = this.#entries.get(sessionId);
    if (exp === undefined) return false;
    if (exp <= now) { this.#entries.delete(sessionId); return false; }
    return true;
  }

  clear(): void { this.#entries.clear(); }
}

export function extractBrowserProfileModeFromResult(data: unknown): BrowserProfileMode | undefined {
  const mode = isRecord(data) ? data.profileMode : undefined;
  return mode === "persistent" || mode === "ephemeral" || mode === "auto_connect" ? mode : undefined;
}

/** Returns true when an assistant entry contains any `kulo_browser` tool call alongside `kulo_dispatch`. */
export function assistantEntryHasBrowserCall(
  entry: { model?: ReadonlyArray<{ role?: string; content?: unknown }> } | undefined,
): boolean {
  const msg = entry?.model?.[0];
  return Boolean(
    msg?.role === "assistant" && Array.isArray(msg.content) &&
    msg.content.some((b) => isRecord(b) && b.type === "toolCall" && b.name === "kulo_browser"),
  );
}

export function formatInheritedBrowserSessionNote(inherited: Readonly<InheritedBrowserSession> | undefined): string | undefined {
  if (!inherited) return undefined;
  return [
    "<inherited_browser_session>",
    `已从主对话继承设备 ${inherited.envId} 上已打开的浏览器会话（保留当前页面与登录状态）。`,
    "请先调用 `kulo_browser(action='get-url')` 或 `kulo_browser(action='snapshot')` 确认当前页面状态后再继续操作，无需重新登录或重新打开已登录的页面。",
    "</inherited_browser_session>",
  ].join("\n");
}
