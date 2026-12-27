import type { Message } from "@earendil-works/pi-ai";
import { extractContentText, isMemberWorkResult, isMemoryContextMessageText, MEMORY_CONTEXT_TOOLS, messageUsesTool } from "./builtin-memory-entries.js";
import { tokenizeForMemoryFts } from "./memory-text-tokens.js";
import type { PreferenceState } from "./memory-preferences-state.js";
import { findMatchingForgottenTerm } from "./personality.js";
import type { ForgottenTermEntry } from "./personality-doc.js";
import type { KuloDurableState } from "./state.js";
import { usesMemberMemory, workspaceTopic } from "./workspace-context.js";

const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{Cf}]+/gu, "");

// Only suppress outdated summaries in automatic previews. The earlier values
// are still history, including when the user explicitly asks what changed.
export function oldPreferenceValues(p: Readonly<PreferenceState> | undefined,
  state: Readonly<KuloDurableState> | undefined, cid: number) {
  const target = workspaceTopic(state, cid);
  if (!target || usesMemberMemory(state, cid)) return [];
  const values = new Set<string>();
  for (const item of p?.entries ?? []) {
    if (!item.previous.length || !item.sources.some(s => {
      const t = workspaceTopic(state, s.cid);
      return t && t.deletedAt == null && !usesMemberMemory(state, s.cid)
        && (t.projectId ?? null) === (target.projectId ?? null) && !!t.projectId === !!s.grant;
    })) continue;
    const current = plain(item.text);
    for (const previous of item.previous) {
      const value = plain(previous.text);
      if (value && !current.includes(value)) values.add(value);
    }
  }
  return [...values];
}

export function outdatedSummary(text: string, values: readonly string[]) {
  if (!values.length) return false;
  const normalized = plain(text);
  return values.some(value => value && normalized.includes(value));
}

// A form of address can be the entire answer, or a greeting before
// unrelated content. A pet, a project or an exhibit may have the same name.
function echoesName(question: string | undefined, answer: string, reply: string, term: string) {
  const name = term.match(/^(?:(?:以后|请|今后|平时|默认|你可以)*?(?:叫我|称呼我(?:为)?|我叫|我的?(?:称呼|名字|昵称)(?:叫|是|为|[：:]))|(?:please\s+)?(?:call me|address me as|my (?:nick)?name is)\s+)(.+)$/iu);
  if (!name) return;
  const value = plain(name[1]!);
  if (!value || !reply.includes(value)) return false;
  if (question === undefined) return true;
  const salutation = answer.match(/^\s*([^,，、!！\n]{1,60})[,，!！]\s*\S/u);
  if (salutation && plain(salutation[1]!) === value) return true;
  if (/^(?:我是谁|whoami)$/u.test(plain(question))) return true;
  if (["早上好", "早安", "上午好", "中午好", "下午好", "晚上好", "晚安", "你好", "嗨", "好的", "收到", "hi", "hello", "hey", "goodmorning"]
    .some(prefix => reply.startsWith(prefix + value) || reply.startsWith(value + prefix))) return true;
  const referring = /(?:叫我|称呼我|我叫|我的?(?:称呼|名字|昵称)|怎么称呼|怎么叫我|你叫|你的?(?:称呼|名字|昵称)|(?:call|address)(?:me|you)|(?:my|your)(?:nick)?name)/u;
  return referring.test(plain(question)) || referring.test(reply);
}

// A reply can quote only the value ("navy") of a confirmed default ("report
// color is navy"). Match the subject in this turn as well: the same color
// in another conversation is not itself a revoked preference.
export function echoesForgottenPreference(
  question: string | undefined, answer: string, forgotten: readonly ForgottenTermEntry[],
) {
  if (!forgotten.length) return false;
  const reply = plain(answer);
  const context = plain(question ?? "") + " " + reply;
  return forgotten.some(item => {
    if (!("projectId" in item)) return false;
    const full = plain(item.term);
    if (!full) return false;
    if (reply.includes(full)) return true;
    const name = echoesName(question, answer, reply, item.term);
    if (name != null) return name;
    const parts = item.term.match(/^(.{1,60}?)(?:改成|改为|改用|采用|使用|首选|优先|偏好|喜好|口味|默认|喜欢|选择|用|为|是|[：:]|\s+(?:is|are|should be|to be)\s+)(.+)$/iu);
    if (!parts) return false;
    const value = plain(parts[2]!);
    if (value.length < 2 || !reply.includes(value)) return false;
    // Legacy history loads the question only for a possible match.
    if (question === undefined) return true;
    const subject = parts[1]!.replace(/^(?:我的?|以后|平时|默认|\b(?:my|the|our)\s+)+/i, "");
    const tokens = tokenizeForMemoryFts(subject).filter(t => t.length >= 2);
    const names = tokens.filter(t => !/^(?:color|colour|size|style|颜色|配色|尺寸|方式|风格|默认|名称)$/i.test(t));
    return (names.length ? names : tokens).some(term => context.includes(plain(term)));
  });
}

// Some providers serialize all system deltas verbatim. A replacement or a
// null removal affects the final merged section, not copies in older deltas.
export function stripStaleMemory(messages: readonly Message[], active: boolean, clearedAt?: number | null,
  forgotten: readonly ForgottenTermEntry[] = []) {
  const preferences = messages.findLastIndex(m => m.role === "system" && m.sections?.kulo_preferences !== undefined);
  const identity = messages.findLastIndex(m => m.role === "system" && m.sections?.kulo_soul !== undefined);
  const lastUser = messages.findLastIndex(m => m.role === "user");
  // Lookup results and arguments are private to the request. On a follow-up
  // keep the visible answer, but require a fresh, authorized lookup for raw data.
  // An outer tool can also have nested lookups. Remove the matching pair.
  const started = messages[lastUser]?.timestamp;
  const through = started && clearedAt && started <= clearedAt ? messages.length : lastUser;
  const revoked = forgotten.filter(t => !started || started <= t.addedAt);
  const question = revoked.length ? extractContentText(messages[lastUser]?.content).join("\n") : "";
  const hiddenCalls = new Map<number, Set<string>>();
  const hiddenResults = new Set<number>();
  // Some clients reuse call IDs in different rounds. Match only adjacent
  // results, never another round or an active call with the same ID.
  let round = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "assistant") round = i;
    if (m.role === "user") round = -1;
    if (m.role !== "toolResult" || (!messageUsesTool(m, MEMORY_CONTEXT_TOOLS) && !(i < lastUser && isMemberWorkResult(m)))) continue;
    // A user can disable or forget between two requests in one tool loop.
    // Keep a fresh denial so the model knows to stop, and keep unrelated results.
    if (i >= through && (active || (m.isError && !m.nestedCalls?.calls.length))) {
      if (!revoked.length) continue;
      const assistant = messages[round];
      const call = assistant?.role === "assistant" && assistant.content.find(p => p.type === "toolCall" && p.id === m.toolCallId);
      const args = call && call.type === "toolCall" ? JSON.stringify(call.arguments) : "";
      const text = extractContentText(m.content).join("\n") + "\n" + args;
      if (!findMatchingForgottenTerm(text, revoked) && !echoesForgottenPreference(question, text, revoked)) continue;
    }
    hiddenResults.add(i);
    if (round >= 0) {
      const ids = hiddenCalls.get(round) ?? new Set<string>();
      ids.add(m.toolCallId);
      hiddenCalls.set(round, ids);
    }
  }
  let result: Message[] | undefined;
  let derived = false;
  for (const [i, m] of messages.entries()) {
    // The next tool call may quote the lookup in its intermediate text or
    // reasoning. Keep its invocation and result, and the visible final answer.
    if (m.role === "user" || (m.role === "assistant" && !m.content.some(p => p.type === "toolCall"))) derived = false;
    if (m.role === "system" && (m.sections?.kulo_relationship !== undefined || (i < preferences && m.sections?.kulo_preferences) || (i < identity && m.sections?.kulo_soul))) {
      result ??= messages.slice(0, i);
      const sections = { ...m.sections };
      delete sections.kulo_relationship;
      if (i < preferences) delete sections.kulo_preferences;
      if (i < identity) delete sections.kulo_soul;
      result.push({ ...m, sections });
    } else if (hiddenResults.has(i)) {
      derived = true;
      result ??= messages.slice(0, i);
    } else if (m.role === "assistant" && (derived || hiddenCalls.has(i))) {
      result ??= messages.slice(0, i);
      const hidden = hiddenCalls.get(i);
      const content = m.content.filter(p => p.type === "toolCall" && !hidden?.has(p.id));
      if (content.length) result.push({ ...m, content });
    } else if (!active && i < lastUser && m.role === "user" && typeof m.content === "string" && isMemoryContextMessageText(m.content)) {
      result ??= messages.slice(0, i);
    } else result?.push(m);
  }
  return result;
}

// Project the model's context only. Keep the user-visible transcript intact.
// Drop complete prior turns so a tool result is never orphaned. The current
// instruction can mention the old value for a new, unrelated purpose.
export function withoutForgottenPreferences(messages: readonly Message[], terms: readonly ForgottenTermEntry[], outdated: readonly string[] = []) {
  if (!terms.length && !outdated.length) return;
  const last = messages.findLastIndex(m => m.role === "user");
  if (last < 0) return;
  const values = [...terms.map(t => plain(t.term)).filter(Boolean), ...outdated];
  let changed = false;
  // A newer system section supersedes an older one, but some providers
  // serialize both. Preserve every other section and all tool definitions.
  const context = messages.map((m, index) => {
    if (index < last && m.role === "user" && typeof m.content === "string" && isMemoryContextMessageText(m.content)) {
      const content = m.content.split("\n").filter(line => !outdatedSummary(line, values)).join("\n");
      if (content === m.content) return m;
      changed = true;
      return { ...m, content };
    }
    if (m.role !== "system" || (!m.sections?.kulo_preferences && !m.sections?.kulo_relationship)) return m;
    const sections = { ...m.sections };
    let localChanged = false;
    for (const key of ["kulo_preferences", "kulo_relationship"] as const) {
      const original = sections[key];
      if (!original) continue;
      if (key === "kulo_relationship") { delete sections.kulo_relationship; localChanged = true; continue; }
      const cleaned = original.split("\n").filter(line => {
        const text = plain(line);
        return !values.some(v => text.includes(v));
      }).join("\n");
      if (cleaned !== original) { sections[key] = cleaned; localChanged = true; }
    }
    if (!localChanged) return m;
    changed = true;
    return { ...m, sections };
  });
  const kept: Message[] = [];
  for (let i = 0; i < last;) {
    const first = context[i]!;
    if (first.role !== "user") { kept.push(first); i++; continue; }
    let end = i + 1;
    while (end < last && messages[end]!.role !== "user") end++;
    const applicable = terms.filter(t => !first.timestamp || first.timestamp <= t.addedAt);
    const turn = context.slice(i, end);
    if (!applicable.length) kept.push(...turn);
    else {
      const input = extractContentText(first.content).join("\n");
      const output = turn.filter(m => m.role !== "system" && m.role !== "user").flatMap(m => extractContentText(m.content)).join("\n");
      const normalized = plain(input);
      if (!applicable.some(t => plain(t.term) && normalized.includes(plain(t.term))) && !echoesForgottenPreference(input, output, applicable)) {
        kept.push(...turn);
      } else kept.push(...turn.filter(m => m.role === "system"));
    }
    i = end;
  }
  if (changed || kept.length !== last) return [...kept, ...context.slice(last)];
}
