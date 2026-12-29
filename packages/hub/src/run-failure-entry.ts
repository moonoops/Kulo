import * as D from "@earendil-works/pi-durable";
import { parseReplyFailureSignal as failureSignal } from "@kulo/protocol";
export { failureSignal };

export type RecoveryProof = { owner: number; inputs: number[]; scope: string };
type Stage = "context" | "model_start" | "model_stream" | "tool" | "continuation" | "publication";
export type Fault = {
  failureTaskId: number; sourceMessageId: number; failureStage?: Stage;
  signal?: ReturnType<typeof failureSignal>;
  timeout?: "first_response_timeout" | "idle_timeout" | "total_timeout";
};
export const RunFailureEntry = D.defineEntry<Fault & {
  at?: number; noticeAt?: number; version?: string; reason: string; recovery?: RecoveryProof;
} & D.JsonObject>("kulo.run-failure");

// A targeted retry is a control message. The original content is looked up
// at send time and never becomes a second user message in the transcript.
export type RecoveryTarget = { sourceMessageId: number; failureTaskId: number };
export const RecoveryInput = D.defineEntry<RecoveryTarget & { through: number; noteId: number } & D.JsonObject>("kulo.retry-input");
