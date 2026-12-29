import type { Message } from "@earendil-works/pi-ai";
import { defineEntry, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";

export interface VoiceTranscriptData {
  callId: string;
  callGroupId?: string;
  video?: boolean;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  itemId?: string;
  incomplete?: boolean;
  memoryAuthorized?: boolean;
}

export const VoiceTranscriptEntry = defineEntry<VoiceTranscriptData & JsonObject>("kulo.voice.transcript");

export const voiceTranscriptEvidence = (role: VoiceTranscriptData["role"]) =>
  role === "user" ? "转写，仅作背景" : "转写，逐字播放范围未知";

// Keeping a call log or resuming a call doesn't grant durable recall.
export const mayRememberVoice = (data: VoiceTranscriptData) =>
  data.memoryAuthorized === true && !data.incomplete && (data.role === "assistant" || data.role === "user");

// Older call logs put unfinished speech in the model stream as an ordinary
// user message. Keep positions stable without replaying the missing words.
export function projectVoiceMessages(
  messages: readonly Message[], entries: readonly EntryRecord[], positions: ReadonlyMap<number, number>, notes: ReadonlyMap<number, string>,
) {
  const incomplete = new Set<number>();
  for (const entry of entries) if (VoiceTranscriptEntry.is(entry) && entry.data.incomplete && entry.model?.length) {
    incomplete.add(+entry.id);
  }
  if (!incomplete.size && !notes.size) return messages;
  return messages.map((m, i) => {
    if (m.role !== "user") return m;
    const id = positions.get(i) ?? -1;
    if (incomplete.has(id)) return { ...m, content: "[KULO_VOICE_CONTEXT: 转写不完整，不作确认依据]" };
    const note = notes.get(id);
    return note && typeof m.content === "string" ? { ...m, content: m.content + "\n" + note } : m;
  });
}
