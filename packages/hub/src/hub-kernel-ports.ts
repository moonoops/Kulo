import fs from "node:fs";
import path from "node:path";
import type { Context as Ctx } from "@earendil-works/chord/context";
import { buildCoreStateProtectedPaths } from "@kulo/env";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { chatDeviceContext, controlInputs, priorUserDeviceTurns } from "./chat-device-context.js";
import { FAILOVER_TRUST_GUARD_FILE } from "./cluster-sync-extras.js";
import { DEFAULT_COMPACTION_CONFIG, type KuloHubConfig } from "./config.js";
import { resolveEffectiveIdentityDir, type KuloDurableSettings as DurSet } from "./settings.js";
import * as S from "./state.js";
import type { DispatchTicketModelOutcome } from "./tools-router.js";

export interface LiveSettingsReplaceResult {
  applied: boolean; oldIdentityDir: string; newIdentityDir: string;
  protectedPathsChanged: boolean; executionTrustModeChanged: boolean; tightenedTrustMode: boolean;
  relaxedTrustMode: boolean; newExecutionTrustMode: P.ExecutionTrustMode; executionTrustModeRevision: number;
}
export class LiveSettingsStore {
  #s: DurSet | null = null;
  constructor(private c: KuloHubConfig, private dir: string) {}
  get defaultIdentityDir() { return this.dir; }
  peek() { return this.#s; }
  hydrate(doc: DurSet) { return (this.#s = doc); }
  get() {
    if (!this.#s) throw new Error("LiveSettingsStore accessed before settings hydration.");
    return this.#s;
  }
  replace(next: DurSet): LiveSettingsReplaceResult {
    const s = this.#s;
    const od = this.getIdentityDir();
    const ot = this.getExecutionTrustMode();
    const ok = !s || next.globalRevision >= s.globalRevision;
    if (ok) {
      if (!s) this.#s = next;
      else {
        for (const k of Object.keys(s)) if (!Object.hasOwn(next, k)) delete (s as unknown as Record<string, unknown>)[k];
        Object.assign(s, next);
      }
    }
    const nd = this.getIdentityDir();
    const nt = this.getExecutionTrustMode();
    return {
      applied: ok, oldIdentityDir: od, newIdentityDir: nd,
      protectedPathsChanged: ok && od !== nd, executionTrustModeChanged: ok && ot !== nt,
      tightenedTrustMode: ok && ot === "trusted" && nt === "sandboxed", relaxedTrustMode: ok && ot === "sandboxed" && nt === "trusted",
      newExecutionTrustMode: nt, executionTrustModeRevision: this.getExecutionTrustModeRevision(),
    };
  }
  getExecutionTrustMode() { return P.parseExecutionTrustMode(this.#s?.executor?.executionTrustMode) ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE; }
  getExecutionTrustModeRevision() { return this.#s?.executionTrustModeRevision ?? 1; }
  getBlockedSecretEnvNames(): string[] { return []; }
  setExpression(e: P.AgentExpressionState | null) { if (this.#s) this.#s.expression = e; }
  getModel() { return this.#s?.model ?? this.c.model; }
  getCompactionConfig() { return this.#s?.model.compaction ?? this.c.model.compaction ?? DEFAULT_COMPACTION_CONFIG; }
  getRoles() { return this.#s?.roles ?? this.c.roles; }
  getIdentityDir() { return this.#s ? resolveEffectiveIdentityDir(this.#s, this.dir) : this.dir; }
  getIdentityDirectoryRevision() { return this.#s?.identity.directoryRevision ?? 1; }
  getMaxConcurrentWorkers() { return this.#s?.executor.maxConcurrentWorkers ?? this.c.maxConcurrentWorkers; }
  getMaxSubagentsPerTicket() { return this.#s?.executor.maxSubagentsPerTicket ?? this.c.maxSubagentsPerTicket; }
  getAgentName() { return this.#s?.presentation.agentName ?? this.c.presentation.agentName; }
  getUserName() { return this.#s?.presentation.userName ?? this.c.presentation.userName; }
  getLanguage() { return this.#s?.presentation.language ?? this.c.presentation.language; }
  getExternalClients() { return this.#s?.externalClients ?? {}; }
  getProtectedSettingsPaths() { return [this.#s?.identity.directory].filter((v): v is string => !!v); }
  getCoreProtectedPaths() {
    return buildCoreStateProtectedPaths({
      stateDir: this.c.stateDir, identityDir: this.getIdentityDir(),
      extraProtectedPaths: [...(this.c.extraProtectedPaths ?? []), ...(this.c.managedProgramPaths ?? []), this.dir],
    });
  }
}

const gFile = (d: string) => path.join(d, FAILOVER_TRUST_GUARD_FILE);
export const hasFailoverTrustGuard = (d: string) => fs.existsSync(gFile(d));
export function clearFailoverTrustGuard(d: string) { try { fs.rmSync(gFile(d), { force: true }); } catch {} }

type InlineResult = NonNullable<DispatchTicketModelOutcome["inlineDelivery"]>;
type InlineReceiver = (ticket: Readonly<P.TicketRecord>, result: InlineResult) => boolean;

export class InlineDispatchWaiters {
  #w = new Map<string, Map<() => void, InlineReceiver | undefined>>();
  // A single durable claim must work for every live caller of this ticket.
  // A disconnected or restarted ACP caller has no active receiver.
  canReceive(ticket: Readonly<P.TicketRecord>, result: InlineResult) {
    const receivers = this.#w.get(ticket.id);
    if (!receivers?.size) return false;
    for (const accept of receivers.values()) if (!accept?.(ticket, result)) return false;
    return true;
  }
  notify(id: string) {
    const s = this.#w.get(id);
    if (!s) return;
    this.#w.delete(id);
    for (const fn of s.keys()) try { fn(); } catch {}
  }
  notifyAll() { for (const id of [...this.#w.keys()]) this.notify(id); }
  wait(p: { ticketId: string; timeoutMs: number; abortSignal?: AbortSignal; isClosed: () => boolean; shouldWakeImmediately: () => Promise<boolean>; accept?: InlineReceiver }) {
    return new Promise<void>((res) => {
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        p.abortSignal?.removeEventListener("abort", end);
        const s = this.#w.get(p.ticketId);
        s?.delete(end);
        if (s?.size === 0) this.#w.delete(p.ticketId);
        res();
      };
      const t = setTimeout(end, p.timeoutMs);
      t.unref?.();
      const s = this.#w.get(p.ticketId) ?? new Map();
      this.#w.set(p.ticketId, s);
      s.set(end, p.accept);
      if (p.abortSignal?.aborted || p.isClosed()) return end();
      p.abortSignal?.addEventListener("abort", end, { once: true });
      void p.shouldWakeImmediately().then((w) => { if (w) end(); }, end);
    });
  }
}

export class TurnContextReader {
  constructor(private h: D.Harness) {}
  async #entries(cid: number | undefined, x: Ctx, tid: number | undefined, strict: boolean) {
    if (cid == null) return [];
    const cv = await this.h.conversation(cid as D.ConversationId, x);
    if (!cv && !strict) return [];
    let asst: D.EntryId | undefined;
    if (tid != null) {
      for (let d = 0, nx = tid; d < 16; d++) {
        const i = (await this.h.commit((tx) => tx.task(nx as never), x))?.input as { kind?: string; assistant?: number; parent?: number } | undefined;
        if (i?.kind === "model" && i.assistant != null) {
          asst = i.assistant as D.EntryId;
          break;
        }
        if (i?.kind !== "nested" || i.parent == null) {
          if (strict) throw new Error("无法核对主脑工具的任务上下文。");
          break;
        }
        nx = i.parent;
      }
      if (strict && asst == null) throw new Error("主脑工具嵌套层级超出上下文核对范围。");
    }
    return cv ? [...(await cv.context(x, asst == null ? undefined : { at: asst })).entries] : [];
  }
  async currentControlInputs(cid: number | undefined, x: Ctx, tid?: number) {
    return controlInputs(await this.#entries(cid, x, tid, true));
  }
  async deviceContext(cid: number, x: Ctx, tid: number | undefined, topic?: { targetDeviceId?: string }) {
    return chatDeviceContext(await this.#entries(cid, x, tid, true), topic);
  }
  async currentControlInput(cid: number | undefined, x: Ctx, tid?: number) { return (await this.currentControlInputs(cid, x, tid))[0]; }
  async currentRecoveryGuard(cid: number | undefined, x: Ctx, tid?: number) {
    const e = await this.currentControlInput(cid, x, tid);
    return e && S.WorkerRecoveryEntry.is(e) ? e.data : undefined;
  }
  async recentPriorUserTurns(cid: number | undefined, x: Ctx, tid: number | undefined, excl: ReadonlySet<D.EntryId>, lim = 12) {
    return priorUserDeviceTurns(await this.#entries(cid, x, tid, false), excl, lim);
  }
}

export interface HubRuntimeGates {
  isClosed: () => boolean; isRecovering: () => boolean; isHandoverBarrierActive: () => boolean;
  resumeIfNotRecovering: () => void; broadcastTickets: (context: Ctx) => Promise<void>;
  recordTicketOutwardAction: (ticketId: string, runEpoch: number | undefined, kind: P.TicketOutwardAction["kind"], label: string, context?: Ctx) => Promise<void>;
}
