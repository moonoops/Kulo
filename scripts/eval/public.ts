import { readManifest, type Case, type Delivery, type Key } from "./contracts.js";

const standardBudget = { timeoutMs: 60_000, maxCalls: 30, totalMs: 300_000 };
type Session = Extract<Case["input"], { kind: "recall" }>["sessions"][number];
type Context = Pick<Case, "group" | "split" | "seen" | "time" | "timezone">;
type Playback = Extract<Case["input"], { kind: "recall" }>["responses"];
const task = (value: Case) => readManifest({ version: 1, budget: standardBudget, cases: [value] }).cases[0]!;

/** Only materialized text files are accepted. No untrusted paths are opened by the worker. */
export function fromPinchBench(
  raw: { task_id: string; prompt: string; workspace_files: { path: string; content: string }[] },
  setup: Context & Pick<Delivery, "file" | "references" | "responses">,
) {
  const { file, references, responses, ...meta } = setup;
  return task({
    ...meta, source: "pinchbench-adapted", id: raw.task_id,
    input: {
      kind: "delivery", prompt: raw.prompt, file, references, responses, routes: ["self", "builtin", "external"],
      inputs: raw.workspace_files.map(({ path, content }) => ({ name: path, content })),
    },
  });
}

export function fromMemorySessions(
  source: "longmemeval-s" | "locomo" | "zh-memory",
  meta: Context, id: string, q: string, history: Session[], responses: Playback,
  answer: string, evidence: string[],
): { example: Case; key: Key } {
  const known = new Set(history.map(s => s.id));
  if (known.size !== history.length || !history.some(s => !evidence.includes(s.id)) || evidence.some(e => !known.has(e))) {
    throw new Error("Memory data must include the full history and distractors");
  }
  // Some public IDs contain answer_ or filler_ prefixes. Keep only opaque local session aliases.
  const ids = new Map(history.map((s, i) => [s.id, "s" + i]));
  const sessions = history.map(s => ({
    id: ids.get(s.id)!, ...(s.date ? { date: s.date } : {}), turns: s.turns.map(({ role, text }) => ({ role, text })),
  }));
  return {
    example: task({ ...meta, id, source, input: { kind: "recall", question: q, sessions, responses } }),
    key: { id, kind: "recall", answer, evidence: [...new Set(evidence.map(e => ids.get(e)!))] },
  };
}

export function fromLongMemEvalS(raw: {
  question_id: string; question: string; answer: string | number; answer_session_ids: string[];
  haystack_session_ids: string[]; haystack_dates: string[]; haystack_sessions: { role: "user" | "assistant"; content: string }[][];
}, meta: Context, responses: Playback) {
  if (raw.haystack_sessions.length !== raw.haystack_session_ids.length || raw.haystack_dates.length !== raw.haystack_sessions.length) {
    throw new Error("Incomplete LongMemEval history");
  }
  const sessions = raw.haystack_sessions.map((turns, i) => ({
    id: raw.haystack_session_ids[i]!, date: raw.haystack_dates[i],
    turns: turns.map(({ role, content }) => ({ role, text: content })),
  }));
  return fromMemorySessions("longmemeval-s", meta, raw.question_id, raw.question, sessions, responses, String(raw.answer), raw.answer_session_ids);
}

export function fromLoCoMo(raw: {
  sample_id: string; conversation: Record<string, unknown>;
  qa: { question: string; answer: string | number; evidence: string[] }[];
}, questionIndex: number, meta: Omit<Context, "group">, responses: Playback) {
  const qa = raw.qa[questionIndex];
  if (!qa || qa.answer === undefined) throw new Error("Missing reference");
  const turnSessions = new Map<string, string>();
  const sessions = Object.keys(raw.conversation).filter(k => /^session_\d+$/.test(k))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8))).map(id => {
      const turns = raw.conversation[id] as { speaker: string; text: string; dia_id: string }[];
      return { id, date: String(raw.conversation[id + "_date_time"] ?? ""), turns: turns.map(t => {
        turnSessions.set(t.dia_id, id);
        return { role: "user" as const, text: t.speaker + ": " + t.text };
      }) };
    });
  return fromMemorySessions("locomo", { ...meta, group: raw.sample_id }, raw.sample_id + "-" + questionIndex,
    qa.question, sessions, responses, String(qa.answer), qa.evidence.map(t => turnSessions.get(t) ?? ""));
}
