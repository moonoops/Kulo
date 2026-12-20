import { createHash } from "node:crypto";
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

export interface ThreePlaneTurnPromptOptions {
  nativeSystemDelivered: boolean;
  reanchor: boolean;
  staticPrompt?: string;
  sessionSeed?: string;
  contextDelta?: string;
  prompt: string;
}

/** Builds the minimal per-turn user prompt payload across Three-Plane delivery channels. */
export function buildThreePlaneTurnPrompt(opts: ThreePlaneTurnPromptOptions): string {
  const seed = opts.sessionSeed?.trim();
  if (opts.reanchor) {
    if (opts.nativeSystemDelivered) {
      return seed ? `<kulo_session_context>\n${seed}\n</kulo_session_context>\n\n${opts.prompt}` : opts.prompt;
    }
    const combined = [opts.staticPrompt?.trim(), seed].filter(Boolean).join("\n\n");
    return combined ? prependKuloInstructions(combined, opts.prompt) : opts.prompt;
  }
  const delta = opts.contextDelta?.trim();
  return delta ? `<kulo_context_delta>\n${delta}\n</kulo_context_delta>\n\n${opts.prompt}` : opts.prompt;
}

/** Process-wide tracker shared by main-brain turns on this env node. */
export const mainBrainInstructionTracker = new InstructionDeltaTracker();
