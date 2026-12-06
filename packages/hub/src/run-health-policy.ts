import { defineEntry, type JsonObject } from "@earendil-works/pi-durable";

export const ORCHESTRATOR_MAX_TURNS = 60;
export const WORKER_MAX_TURNS = 120;
export const PROACTIVE_WAKE_MAX_TURNS = 40;
export const WRAP_UP_MARGIN_TURNS = 2;
export const SUBAGENT_MAX_TURNS = 25;
export const SETTINGS_ASSISTANT_MAX_TURNS = 25;

export type RunHealthRole = "orchestrator" | "worker" | "subagent";
export interface RoleTurnBudget { maxTurns: number; wrapUpTurn: number; }
export interface RunHealthEscalationEntryData { at?: number; text?: string; }

export const RunHealthEscalationEntry = defineEntry<RunHealthEscalationEntryData & JsonObject>("kulo.run-health-escalation");

export function resolveRoleTurnBudget(role: RunHealthRole, agentMaxTurns?: number): RoleTurnBudget {
  const custom = typeof agentMaxTurns === "number" && Number.isFinite(agentMaxTurns) && agentMaxTurns >= 1
    ? Math.floor(agentMaxTurns) : undefined;
  const maxTurns = role === "subagent"
    ? (custom !== undefined ? Math.min(custom, SUBAGENT_MAX_TURNS) : SUBAGENT_MAX_TURNS)
    : (custom ?? (role === "worker" ? WORKER_MAX_TURNS : ORCHESTRATOR_MAX_TURNS));
  return { maxTurns, wrapUpTurn: Math.max(1, maxTurns - WRAP_UP_MARGIN_TURNS) };
}
