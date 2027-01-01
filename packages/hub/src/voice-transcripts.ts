import type { Message } from "@earendil-works/pi-ai";
import { defineEntry, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import type { VoiceCallMember } from "@kulo/protocol";

export interface VoiceTranscriptData extends VoiceCallMember {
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

export const voiceTranscriptSpeaker = (role: VoiceTranscriptData["role"], scoped = false, name?: string) =>
  role === "user" ? "用户" : name ? "助手「" + name.replace(/[\r\n\]」]/g, " ") + "」" : scoped ? "助手" : "Kulo";
export const VOICE_TRANSCRIPT_HEADER = /^\[KULO_VOICE_CONTEXT: (?:(?:[\dT:+.\-]+ )?(?:用户|助手(?:「[^」\n]*」)?|Kulo)在(?:语音|视频)?通话中说(?:（[^\n\]]+）)?|(?:User|Assistant|Kulo) spoke in call)\]\n?/;

export const voiceTranscriptEvidence = (role: VoiceTranscriptData["role"]) =>
  role === "user" ? "转写，仅作背景" : "转写，逐字播放范围未知";

// Keeping a call log or resuming a call doesn't grant durable recall.
export const mayRememberVoice = (data: VoiceTranscriptData) =>
  data.memoryAuthorized === true && !data.incomplete && (data.role === "assistant" || data.role === "user");

// Older call logs put unfinished speech in the model stream as an ordinary
// user message. Keep positions stable without replaying the missing words.
export function projectVoiceMessages(
  messages: readonly Message[], entries: readonly EntryRecord[], positions: ReadonlyMap<number, number>, notes: ReadonlyMap<number, string>,
  scoped = false,
) {
  const incomplete = new Set<number>();
  const memberSpeech = new Set<number>();
  for (const entry of entries) if (VoiceTranscriptEntry.is(entry) && entry.model?.length) {
    if (entry.data.incomplete) incomplete.add(+entry.id);
    else if (scoped && entry.data.role === "assistant") memberSpeech.add(+entry.id);
  }
  if (!incomplete.size && !notes.size && !memberSpeech.size) return messages;
  return messages.map((m, i) => {
    if (m.role !== "user") return m;
    const id = positions.get(i) ?? -1;
    if (incomplete.has(id)) return { ...m, content: "[KULO_VOICE_CONTEXT: 转写不完整，不作确认依据]" };
    if (typeof m.content !== "string") return m;
    // Older calls labeled every speaker Kulo. Correct only the generated header, never the transcript.
    const content = memberSpeech.has(id)
      ? m.content.replace(VOICE_TRANSCRIPT_HEADER, h => h.replace("Kulo在", "助手在").replace("Kulo spoke", "Assistant spoke"))
      : m.content;
    const note = notes.get(id);
    return note || content !== m.content ? { ...m, content: note ? content + "\n" + note : content } : m;
  });
}
