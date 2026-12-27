import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "./chat-submissions.js";
import { detectAutomaticTurnFromDescendingEntries, resolveScheduleCallerFromState, canControlQuietHours } from "./schedule-authority.js";
import { KuloStateDoc } from "./state.js";
import { defaultQuietHours, isEffectiveQuietHours, type AssistantQuietHours, type EffectiveQuietHours } from "@kulo/protocol";
import { setQuietHoursInDoc, type AssistantDurableState } from "./assistant-state.js";

export class QuietPolicyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function effectiveQuietHours(rule?: AssistantQuietHours): EffectiveQuietHours {
  if (rule === undefined) return defaultQuietHours();
  if (!isEffectiveQuietHours(rule)) throw new QuietPolicyError(503, "quiet_unavailable", "暂时无法确认免打扰设置。");
  return { enabled: rule.enabled, start: rule.start, end: rule.end, timezone: rule.timezone, mode: rule.mode, revision: rule.revision };
}

export function validateQuietUpdate(input: unknown): EffectiveQuietHours {
  if (!isEffectiveQuietHours(input) || input.revision >= Number.MAX_SAFE_INTEGER) {
    throw new QuietPolicyError(400, "invalid_quiet_hours", "请检查免打扰模式、时区、版本号和时段，起止时间不能相同。");
  }
  return effectiveQuietHours(input);
}

/** Revision on the incoming rule is a precondition, never a client-selected new value. */
export function saveQuietHours(doc: AssistantDurableState, input: AssistantQuietHours): EffectiveQuietHours {
  const rule = validateQuietUpdate(input);
  const current = effectiveQuietHours(doc.quietHours);
  if (current.revision !== rule.revision) {
    throw new QuietPolicyError(409, "quiet_hours_conflict", "其他设备已更改免打扰设置，请重新确认。");
  }
  const saved = { ...rule, revision: rule.revision + 1 };
  setQuietHoursInDoc(doc, saved);
  return saved;
}

export type QuietToolTurn = { conversationId: number; inputEntryIds?: readonly number[] };

/** A command must occur in the user entry itself, never in a tool result, quotation or relay. */
export function explicitQuietInstruction(text: string, rule: AssistantQuietHours, previous: AssistantQuietHours) {
  const command = text.replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|「[^」]*」|"[^"]*"|^\s*>.*$/gmu, "").trim();
  if (!command || /[?？]|不要|先别|别改|不改|如果|假设|举例|例如|引用|翻译|复述|转述|怎么|如何|do not (?!disturb)|don't|what if|example|quote/iu.test(command)) return false;
  if (!/(?:免打扰|勿扰|安静时段|quiet hours|do not disturb|\bdnd\b)/iu.test(command)
    || !/(?:[改调设关开]成?|切换|启用|禁用|使用|设定|绝不打扰|set|change|enable|disable|turn (?:on|off)|switch)/iu.test(command)) return false;
  if (rule.enabled !== previous.enabled && !(rule.enabled
    ? /开启|打开|启用|恢复|enable|turn on/iu : /关闭|关掉|禁用|取消|disable|turn off/iu).test(command)) return false;
  if (rule.mode !== previous.mode && !(rule.mode === "strict"
    ? /严格|绝不打扰|strict/iu : /智能|smart/iu).test(command)) return false;
  if (rule.timezone !== previous.timezone && !command.toLowerCase().includes(rule.timezone!.toLowerCase())) return false;
  for (const key of ["start", "end"] as const) {
    if (rule[key] === previous[key]) continue;
    const [h, m] = rule[key].split(":");
    if (![rule[key], Number(h) + ":" + m, Number(h) + "点" + (m === "00" ? "" : Number(m))].some(s => command.includes(s))) return false;
  }
  return true;
}
export async function assertQuietToolTurn(tx: Tx, turn: QuietToolTurn, rule: AssistantQuietHours, previous?: AssistantQuietHours) {
  const state = await tx.doc(KuloStateDoc);
  const page = await tx.scanEntries({ conversationId: turn.conversationId as ConversationId, order: "descending" }, 80);
  // ACP explicitly pins the initiating entries. Unrelated, later coordinator writes
  // cannot turn an authorized foreground tool call into an automatic wake.
  const origin = turn.inputEntryIds ? page.items.filter(e => turn.inputEntryIds!.includes(Number(e.id))) : page.items;
  const isAutomaticTurn = detectAutomaticTurnFromDescendingEntries(origin) ||
    (!!turn.inputEntryIds && (origin.length !== turn.inputEntryIds.length || origin.some(e => !KuloUserEntry.is(e))));
  const caller = resolveScheduleCallerFromState(state, { conversationId: turn.conversationId, isAutomaticTurn });
  const user = page.items.find(e => KuloUserEntry.is(e));
  if (!canControlQuietHours(caller) || !user || !KuloUserEntry.is(user) ||
      (turn.inputEntryIds && !turn.inputEntryIds.includes(Number(user.id))) ||
      !explicitQuietInstruction(user.data.text, rule, effectiveQuietHours(previous))) {
    throw new QuietPolicyError(403, "quiet_owner_instruction_required", "请本人明确指定要修改的免打扰设置，或前往设置中的通知页面修改。");
  }
}
