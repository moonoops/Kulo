import { createHash } from "node:crypto";
import type { ExternalAgentKind, MainBrainPosture } from "@kulo/protocol";
import { prependKuloInstructions } from "./external-agent-validation.js";

/**
 * Per-turn delivery of Kulo runtime instructions to ACP agents that ignore `systemPrompt`
 * (e.g. `hermes-acp`). Turn 1 carries the full `<kulo_instructions>` block; resumed turns carry only
 * the sections whose content changed (or surgical deltas in Three-Plane mode), with fallback full
 * refresh at {@link FULL_REFRESH_EVERY} turns for telemetry-blind agents.
 */
export const KULO_PINNED_SECTION_MARKER = "<!-- kulo:pinned -->";
export const FULL_REFRESH_EVERY = 40;
const MAX_SESSIONS = 256;

export interface InstructionSection { key: string; text: string; hash: string; pinned: boolean }

export function splitInstructionSections(text: string): InstructionSection[] {
  const out: InstructionSection[] = [];
  const seen = new Map<string, number>();
  const chunks = text.replace(/\r\n/g, "\n").split(/^(?=# )/m).map((c) => c.trim()).filter(Boolean);
  for (const chunk of chunks) {
    const heading = chunk.startsWith("# ") ? chunk.slice(0, chunk.indexOf("\n") >= 0 ? chunk.indexOf("\n") : undefined) : "";
    const pinned = heading.includes(KULO_PINNED_SECTION_MARKER);
    const base = heading.replace(KULO_PINNED_SECTION_MARKER, "").trim() || "(preamble)";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ key: n > 1 ? `${base} #${n}` : base, text: chunk, pinned, hash: createHash("sha256").update(chunk).digest("hex").slice(0, 16) });
  }
  return out;
}

export interface TurnInstructionsPlan {
  text: string; mode: "full" | "delta" | "none"; deliveredBytes: number;
  /** Records the delivered state; call only after the agent accepted the turn. */
  commit(): void;
}

interface SessionRecord { hashes: Map<string, string>; turnsSinceFull: number }

export class InstructionDeltaTracker {
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #refreshEvery: number;
  constructor(opts: { refreshEvery?: number } = {}) { this.#refreshEvery = Math.max(1, opts.refreshEvery ?? FULL_REFRESH_EVERY); }

  has(sessionId: string): boolean { return this.#sessions.has(sessionId); }
  forget(sessionId: string): void { this.#sessions.delete(sessionId); }

  plan(o: { sessionId: string; resuming: boolean; instructions?: string; prompt: string }): TurnInstructionsPlan {
    const instr = o.instructions?.trim();
    if (!instr) return { text: o.prompt, mode: "none", deliveredBytes: 0, commit: () => {} };
    const sections = splitInstructionSections(instr);
    const rec = this.#sessions.get(o.sessionId);
    const store = (turnsSinceFull: number) => {
      this.#sessions.delete(o.sessionId);
      this.#sessions.set(o.sessionId, { hashes: new Map(sections.map((s) => [s.key, s.hash])), turnsSinceFull });
      while (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value!);
    };
    const cleanSection = (s: InstructionSection) => s.text.replace(KULO_PINNED_SECTION_MARKER, "").replace(/ +\n/g, "\n").trimEnd();
    if (!o.resuming || !rec || rec.turnsSinceFull + 1 >= this.#refreshEvery) {
      const fullBody = sections.map(cleanSection).join("\n\n");
      return { text: prependKuloInstructions(fullBody, o.prompt), mode: "full", deliveredBytes: Buffer.byteLength(fullBody), commit: () => store(0) };
    }
    const changed = sections.filter((s) => s.pinned || rec.hashes.get(s.key) !== s.hash);
    const removed = [...rec.hashes.keys()].filter((k) => !sections.some((s) => s.key === k));
    if (!changed.length && !removed.length) {
      return { text: o.prompt, mode: "none", deliveredBytes: 0, commit: () => store(rec.turnsSinceFull + 1) };
    }
    const body = [
      "Standing Kulo instructions from earlier in this session still apply. Sections below are refreshed for this turn and replace their earlier versions.",
      ...changed.map(cleanSection),
      ...(removed.length ? [`Sections that no longer apply: ${removed.join("; ")}`] : []),
    ].join("\n\n");
    const block = `<kulo_instructions_update>\n${body}\n</kulo_instructions_update>`;
    return { text: `${block}\n\n${o.prompt}`, mode: "delta", deliveredBytes: Buffer.byteLength(body), commit: () => store(rec.turnsSinceFull + 1) };
  }
}

/** Detects explicit ACP compaction / Hermes session-head rotation notifications. */
export function isAcpCompactionNotification(kind: string, update: Record<string, unknown>, submitted: boolean): boolean {
  if (kind === "compaction_update" || kind === "compaction_summary_chunk") return true;
  if (!submitted) return false;
  const meta = update._meta;
  const hermes = meta && typeof meta === "object" && !Array.isArray(meta)
    ? (meta as Record<string, unknown>).hermes
    : undefined;
  if (!hermes || typeof hermes !== "object" || Array.isArray(hermes)) return false;
  const h = hermes as Record<string, unknown>;
  if (h.compactionSummary === true) return true;
  if (kind === "session_info_update" && h.sessionProvenance && typeof h.sessionProvenance === "object" && !Array.isArray(h.sessionProvenance)) {
    const prev = (h.sessionProvenance as Record<string, unknown>).previousSessionId;
    return typeof prev === "string" && prev.trim().length > 0;
  }
  return false;
}

const MAX_INLINE_COMBINED_ZH_CHARS = 5_200;
const MAX_INLINE_COMBINED_EN_CHARS = 6_800;
const KULO_INSTRUCTIONS_WRAPPER_LEN = "<kulo_instructions>\n\n</kulo_instructions>".length;
const KULO_SESSION_CONTEXT_WRAPPER_LEN = "<kulo_session_context>\n\n</kulo_session_context>".length;
const KULO_CONTEXT_DELTA_WRAPPER_LEN = "<kulo_context_delta>\n\n</kulo_context_delta>".length;

/**
 * Shared out-of-band static `SOUL.md` channel check (mirrors Hub `prompts/main-brain-acp.ts`).
 * Only `hermes` in `isolated_brain` writes `SOUL.md` out-of-band on disk; all other drivers
 * (`codex`, `antigravity`, `pi`, `claude-code`, and `hermes` in `federated_os`) deliver
 * `staticPrompt + sessionSeed` inline within the turn's combined character budget.
 */
export function usesOutOfBandStaticSoulChannel(
  kind?: ExternalAgentKind,
  posture: MainBrainPosture = "isolated_brain",
): boolean {
  return kind === "hermes" && posture === "isolated_brain";
}

function inferInlineCombinedBudget(staticText?: string, explicitCap?: number): number | undefined {
  if (typeof explicitCap === "number" && explicitCap > 0) return explicitCap;
  const s = staticText?.trim();
  if (!s) return undefined;
  if (s.startsWith("# Dynamic Runtime Context")) return MAX_INLINE_COMBINED_EN_CHARS;
  if (s.startsWith("# 动态运行上下文")) return MAX_INLINE_COMBINED_ZH_CHARS;
  return undefined;
}

const clipInline = (text: string, maxChars: number): string => {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  return maxChars === 1 ? "…" : `${clean.slice(0, maxChars - 1).trimEnd()}…`;
};

const clipDeltaPreserveTail = (text: string, maxChars: number): string => {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  let lastHdr = -1;
  for (const m of clean.matchAll(/\n## [a-z0-9._-]+\.md\n/gi)) lastHdr = m.index ?? -1;
  if (lastHdr < 0) lastHdr = clean.lastIndexOf("\n## ");
  if (lastHdr >= 0) {
    const hdrEnd = clean.indexOf("\n", lastHdr + 4);
    if (hdrEnd > 0 && hdrEnd + 6 <= maxChars) {
      const prefix = clean.slice(0, hdrEnd + 1);
      const body = clean.slice(hdrEnd + 1).trim();
      const avail = maxChars - prefix.length;
      if (avail >= 4 && body.length > avail) {
        return `${prefix}…${body.slice(body.length - (avail - 1))}`;
      }
    }
  }
  return clipInline(clean, maxChars);
};

export interface ThreePlaneTurnPromptOptions {
  nativeSystemDelivered: boolean;
  reanchor: boolean;
  staticPrompt?: string;
  sessionSeed?: string;
  contextDelta?: string;
  prompt: string;
  kind?: ExternalAgentKind;
  posture?: MainBrainPosture;
  maxCombinedChars?: number;
}

/** Builds the minimal per-turn user prompt payload across Three-Plane delivery channels. */
export function buildThreePlaneTurnPrompt(opts: ThreePlaneTurnPromptOptions): string {
  const staticBody = opts.staticPrompt?.trim();
  const outOfBand = usesOutOfBandStaticSoulChannel(opts.kind, opts.posture);
  const cap = inferInlineCombinedBudget(staticBody, opts.maxCombinedChars);
  let seed = opts.sessionSeed?.trim();
  if (opts.reanchor) {
    if (opts.nativeSystemDelivered) {
      if (seed && cap !== undefined) {
        const staticCost = !outOfBand && staticBody ? staticBody.length + 2 : 0;
        const maxSeed = Math.max(0, cap - staticCost - KULO_SESSION_CONTEXT_WRAPPER_LEN);
        seed = clipInline(seed, maxSeed);
      }
      return seed ? `<kulo_session_context>\n${seed}\n</kulo_session_context>\n\n${opts.prompt}` : opts.prompt;
    }
    if (seed && cap !== undefined && staticBody) {
      const maxSeed = Math.max(0, cap - staticBody.length - KULO_INSTRUCTIONS_WRAPPER_LEN - 2);
      seed = clipInline(seed, maxSeed);
    }
    let combined = [staticBody, seed].filter(Boolean).join("\n\n");
    if (combined && cap !== undefined && combined.length + KULO_INSTRUCTIONS_WRAPPER_LEN > cap) {
      combined = clipInline(combined, Math.max(1, cap - KULO_INSTRUCTIONS_WRAPPER_LEN));
    }
    return combined ? prependKuloInstructions(combined, opts.prompt) : opts.prompt;
  }
  let delta = opts.contextDelta?.trim();
  if (!delta) return opts.prompt;
  if (cap !== undefined) {
    const staticCost = !outOfBand && staticBody ? staticBody.length + 2 : 0;
    const maxDelta = Math.max(0, cap - staticCost - KULO_CONTEXT_DELTA_WRAPPER_LEN);
    delta = clipDeltaPreserveTail(delta, maxDelta);
  }
  return delta ? `<kulo_context_delta>\n${delta}\n</kulo_context_delta>\n\n${opts.prompt}` : opts.prompt;
}

/** Process-wide tracker shared by main-brain turns on this env node. */
export const mainBrainInstructionTracker = new InstructionDeltaTracker();
