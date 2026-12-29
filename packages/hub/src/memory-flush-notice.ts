import { defineEntry, type JsonObject } from "@earendil-works/pi-durable";
import type { KuloLanguage } from "@kulo/protocol";
import type { ConversationMemoryCursor } from "./working-memory.js";

type Pause = NonNullable<ConversationMemoryCursor["flushPaused"]>;
type Notice = { at: number; reason: Pause; archived: boolean; language: KuloLanguage };

// Display only. No transcript, provider errors, project names, model input
// or references to a private conversation travel with a maintenance notice.
export const MemoryFlushNotice = defineEntry<Notice & JsonObject>("kulo.memory-flush-paused");

const guidance: Record<Pause, [string, string]> = {
  input_length: [
    "输入超出上限，请在 Kulo 的潜意识模型设置里选择支持更长输入的模型。",
    "The input was too long. Choose a subconscious model with a larger context in Kulo’s settings.",
  ],
  output_length: [
    "输出超出上限，请在 Kulo 的潜意识模型设置里选择支持更长输出的模型。",
    "The output limit was reached. Choose a subconscious model with a larger output limit in Kulo’s settings.",
  ],
  too_many_items: [
    "潜意识模型一次返回的记忆条目过多，已保留进度。请在 Kulo 设置里更换潜意识模型后继续。",
    "The subconscious model returned too many memory items at once. Progress was saved. Choose another subconscious model in Kulo’s settings to resume.",
  ],
  invalid_effort: [
    "请在 Kulo 的潜意识模型设置里选择受支持的思考强度。",
    "Select a supported thinking effort for the subconscious model in Kulo’s settings.",
  ],
  attempt_limit: [
    "已多次尝试，请检查潜意识模型的连接和额度，修正后重新启用。",
    "Repeated attempts failed. Check the subconscious model’s connection and quota, then re-enable it.",
  ],
};

export function memoryFlushNoticeText({ reason, archived, language }: Notice) {
  if (!Object.hasOwn(guidance, reason)) return "";
  const [zh, en] = guidance[reason];
  return language === "en"
    ? (archived ? "Memory updates for an archived chat paused. " : "Memory updates paused. ") + en
    : (archived ? "归档对话的记忆整理已暂停。" : "记忆整理已暂停。") + zh;
}
