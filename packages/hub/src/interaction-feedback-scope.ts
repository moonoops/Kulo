import type { EntryRecord } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { extractContentText, privateEntryIds, startsTranscriptTurn } from "./builtin-memory-entries.js";
import { asRecord } from "./core/validation.js";
import { cleanPreferenceDirectiveLines, evaluateProactivePreferencesText, extractProactivePreferenceQuietWindows } from "./identity-proactive-prefs.js";
import { interactionFeedback, isContactFrequency } from "./interaction-feedback.js";
import { ContentPublicationEntry } from "./ui-cards.js";

export function isPersonalFeedbackEntry(entry: EntryRecord): boolean {
  const data = asRecord(entry.data);
  return !data?.privateContext && !data?.privateHealth && !data?.excludeFromMemory && !data?.relayRequestIds;
}

// Only use already-loaded, public words from Kulo's last message to resolve
// “this”. Tool output, quoted third-party text and other threads grant nothing.
function lastReply(descending: readonly EntryRecord[]): string {
  const hidden = privateEntryIds([...descending].reverse());
  for (const entry of descending) {
    if (startsTranscriptTurn(entry) || hidden.has(Number(entry.id)) || !isPersonalFeedbackEntry(entry)) break;
    if (ContentPublicationEntry.is(entry) && entry.data.speech) return entry.data.fallbackText;
    if (isNonToolCallAssistantEntry(entry)) {
      return (entry.model ?? []).filter(m => m.role === "assistant").flatMap(m => extractContentText(m.content)).join("\n");
    }
  }
  return "";
}

function quotedTopics(line: string): string[] {
  return [...line.matchAll(/[「『"“']([^」』"”'\n]{2,48})[」』"”']/g)].map(m => m[1]!.trim().toLowerCase());
}

// A request about a specific interaction isn't permission to replace unrelated
// preferences, remove quiet hours, or silently upgrade a suggestion to a ban.
export function matchesInteractionFeedback(
  raw: string, before: string, after: string, previous: readonly EntryRecord[],
): boolean {
  const kind = interactionFeedback(raw);
  if (kind === "settings") return true;
  if (!kind) return false;
  const oldLines = cleanPreferenceDirectiveLines(before), newLines = cleanPreferenceDirectiveLines(after);
  const removed = oldLines.filter(line => !newLines.includes(line));
  const added = newLines.filter(line => !oldLines.includes(line));
  if (removed.length > 1 || (kind === "resume" ? added.length || !removed.length : added.length !== 1)) return false;
  const line = (added[0] ?? removed[0])!;
  const topics = quotedTopics(line), subject = topics[0];
  if (topics.length !== 1 || !subject || /^(?:这个|那个|这件事|这类|这种|全部|所有|一切|this|that|all|everything)$/iu.test(subject)) return false;
  const indirect = /这个|那个|这件事|那件事|这类|这种|这方面|\b(?:this|that|these|those|it)\b/iu.test(raw);
  const explicit = indirect ? raw.replace(/(?:这个|那个|这件事|那件事|这类|这种|这方面|以后|记下|记住|少问|多问|别再|不要再|\b(?:this|that|less|more|ask|remember)\b)/giu, " ") : raw;
  if (!explicit.toLowerCase().includes(subject) && !(indirect && lastReply(previous).toLowerCase().includes(subject))) return false;
  if (/全部|所有|任何话题|一切|全局|\b(?:everything|all notifications|all reminders)\b/iu.test(line)) return false;
  if (removed.some(l => !l.toLowerCase().includes(subject) || extractProactivePreferenceQuietWindows(l).length)) return false;
  if (kind === "resume") return true;
  const evaluation = evaluateProactivePreferencesText(line, { track: "unrequested", summary: subject });
  if (evaluation.morningBriefDisabled || extractProactivePreferenceQuietWindows(line).length) return false;
  return kind === "stop"
    ? evaluation.action === "suppress_muted_topic" && evaluation.mutedTopics.length === 1
    : isContactFrequency(line) && evaluation.allowed && !evaluation.mutedTopics.length;
}
