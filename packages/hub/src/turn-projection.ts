import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { SummaryProof } from "./compaction-evidence.js";
import type { PrivateAttachConsumeToken } from "./proactive-delivery.js";
import type { DeferredMailboxConsumeToken } from "./work-handoff.js";

export type PrefixLease = {
  headEntryId: number;
  routeFingerprint: string;
  authorityEpoch: string;
  clearEpoch: number;
  systemHash: string;
  toolsHash: string;
  projectionVersion: number;
  // Pre-serialization proof and independent provider-body proof. Neither stores messages.
  projection?: { systemHash: string; toolsHash: string; messageDigests: string[] };
  configuration?: string;
  retention?: "short" | "long" | "none";
  unsafeWire?: boolean;
  messageDigests: string[];
  lastSuccessfulAt: number;
};

export type Block = { key: string; digest: string; text: string };
type FrozenTurn = { inputEntryId: number; blocks: Block[] };
type Receipt = { answered?: boolean; task: number; input: number; attach: PrivateAttachConsumeToken[]; mailbox: DeferredMailboxConsumeToken[] };
export type SignedPrefix = { count: number; digest: string; task?: number };
export type TurnContextState = {
  epoch?: string; scope?: string; route?: string; baseline?: string; head?: number; ttl?: number;
  replayThrough?: number;
  signed?: SignedPrefix;
  summaries?: SummaryProof[];
  turns: Record<string, FrozenTurn>; lease?: PrefixLease; receipt?: Receipt;
};

export const TurnContextDoc = defineDoc<TurnContextState & JsonObject>({
  kind: "kulo.turn-context", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ turns: {} }), checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 16,
});

export function project(messages: readonly Message[], positions: Map<number, number>, system: SystemMessage,
  state: Pick<TurnContextState, "turns">, input: number, transient: string[], start: number | undefined) {
  const output: Message[] = [system];
  let visible = start === undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue;
    const id = positions.get(index);
    if (id === start) visible = true;
    if (!visible) continue;
    if (id !== undefined) {
      const blocks = state.turns[id]?.blocks.map(b => b.text) ?? [];
      if (id === input) blocks.push(...transient);
      if (blocks.length) output.push({ role: "user", content: blocks.join("\n\n"), timestamp: message.timestamp });
    }
    output.push(message);
  }
  return output;
}
