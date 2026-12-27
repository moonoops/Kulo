import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";

// Pi estimates text at 3.5 UTF-16 units/token. For unmeasured CJK text,
// budget one token/unit instead. Count only the extra cost, leaving media,
// Latin text and the provider's measured prefix at their original prices.
function cjkUnits(text: string) {
  if (!/[\u2e80-\uffef]/.test(text)) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff01 && code <= 0xffef)) count++;
    else if (code >= 0xd840 && code <= 0xd88f && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      count += 2;
      i++;
    }
  }
  return count;
}

const weighted = (length: number, cjk: number) => cjk + Math.ceil((length - cjk) / 3.5);
const textTokens = (text: string) => weighted(text.length, cjkUnits(text));
const toolTokens = (tools?: readonly unknown[]) => tools?.length ? textTokens(JSON.stringify(tools)) : 0;

/** Uncalibrated estimate. Apply the observed wire ratio only to unmeasured messages. */
export function estimateBudgetMessageTokens(message: Message): number {
  if (message.role === "system") {
    // Price the schemas once, without scanning function implementations or metadata.
    return textTokens(getSystemMessageText(message)) + toolTokens(message.toolsAdded) + toolTokens(message.toolsRemoved);
  }
  if (typeof message.content === "string") return textTokens(message.content);
  let units = 0, length = 0, media = false;
  for (const block of message.content) {
    let text: string;
    if (block.type === "text") text = block.text;
    else if (block.type === "thinking") text = block.thinking;
    else if (block.type === "toolCall") {
      length += block.name.length;
      units += cjkUnits(block.name);
      text = JSON.stringify(block.arguments);
    } else {
      media = true;
      continue;
    }
    units += cjkUnits(text);
    length += text.length;
  }
  // Keep Pi's media allowance. Never tokenize a base64 field or tool result details.
  return media ? estimateMessageTokens(message) + units - Math.floor(units / 3.5) : weighted(length, units);
}

export function estimateBudgetTokens(messages: readonly Message[], from = 0): number {
  let tokens = 0;
  for (let i = from; i < messages.length; i++) tokens += estimateBudgetMessageTokens(messages[i]!);
  return tokens;
}

/** Convert a target `keepRecentTokens` budget (in calibrated real tokens) into
 * `pi-durable`'s unweighted native token units for the active conversation suffix. */
export function calibrateNativeKeepRecentTokens(messages: readonly Message[] | undefined, keepRecentTokens: number, ratio = 1): number {
  if (!messages?.length || keepRecentTokens <= 512) return keepRecentTokens;
  const r = Number.isFinite(ratio) && ratio > 1 ? ratio : 1;
  let native = 0, calibrated = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "system") continue;
    native += estimateMessageTokens(m);
    calibrated += Math.ceil(estimateBudgetMessageTokens(m) * r);
    if (calibrated >= keepRecentTokens) {
      return calibrated > native && native > 0
        ? Math.max(512, Math.min(keepRecentTokens, Math.round(native * (keepRecentTokens / calibrated))))
        : keepRecentTokens;
    }
  }
  if (calibrated > native && native > 0) {
    return Math.max(512, Math.min(keepRecentTokens, Math.floor(keepRecentTokens * (native / calibrated))));
  }
  return keepRecentTokens;
}
