import { createHash } from "node:crypto";
import { prependKuloInstructions } from "./external-agent-validation.js";

/**
 * Per-turn delivery of Kulo runtime instructions to ACP agents that ignore `systemPrompt`
 * (e.g. `hermes-acp`). Turn 1 carries the full `<kulo_instructions>` block; resumed turns carry only
 * the sections whose content changed (living summary, device topology, …) plus sections pinned with
 * {@link KULO_PINNED_SECTION_MARKER} (safety redlines), so updated context and redlines reach the brain
 * every turn without re-sending ~30 KB. A full re-send happens every {@link FULL_REFRESH_EVERY} resumed
 * turns and whenever the env lost its per-session record, so agent-side compaction cannot erase the
 * standing instructions for long.
 */
export const KULO_PINNED_SECTION_MARKER = "<!-- kulo:pinned -->";
export const FULL_REFRESH_EVERY = 8;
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

/** Process-wide tracker shared by main-brain turns on this env node. */
export const mainBrainInstructionTracker = new InstructionDeltaTracker();
