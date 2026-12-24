import { canonicalFingerprint } from "./capability-helpers.js";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";

type Clients = Readonly<Record<string, P.ExternalClientConnection>> | undefined;
type Ticket = Readonly<P.TicketRecord>;
type Env = Pick<P.EnvNodeDescriptor, "id" | "online" | "capabilities">;
export class WorkerModelError extends KuloHttpError {}
function fail(code: string, msg: string, status = 409): never { throw new WorkerModelError(status, code, msg); }

export function validateWorkerModelInput(p: { modelId?: string; role?: string; providerOverride?: string; modelOverride?: string }) {
  if (p.modelId === undefined) return;
  if (!P.isExactModelId(p.modelId)) {
    fail("invalid_model_id", "请使用客户端目录中的完整型号 ID。", 400);
  }
  if (typeof p.role !== "string" || !p.role.trim()) fail("model_agent_required", "指定型号时请同时指定客户端或角色。", 400);
  if (p.modelOverride !== undefined || p.providerOverride !== undefined) fail("model_override_conflict", "指定客户端型号时不能同时覆盖模型配置。", 400);
}

export function workerClientId(role: Readonly<P.RolePreset>) {
  return role.externalClientId?.trim() || (role.external ? P.externalClientConnectionId(role.external) : undefined);
}

function matchingClient(role: Readonly<P.RolePreset>, clients: Clients) {
  const id = workerClientId(role);
  const c = id && clients && Object.hasOwn(clients, id) ? clients[id] : undefined;
  const b = role.external;
  if (!b || !c || c.id !== id || c.kind !== b.kind || c.envId !== b.envId || c.executable !== b.executable
    || (c.agentRef || "") !== (b.agentRef || "") || JSON.stringify(c.acpArgs ?? []) !== JSON.stringify(b.acpArgs ?? [])) return;
  return c;
}

export function requireWorkerModelDevice(env: Env | undefined, id: string) {
  if (!env?.online || env.id !== id) fail("agent_device_offline", "执行设备离线，无法核实指定型号。");
  if (!env.capabilities.includes(P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY)) {
    fail("external_model_upgrade_required", "该执行设备尚不支持精确指定型号，请先升级 Kulo 执行节点。");
  }
}

// A configured role and a direct client both need a verified catalog on this device.
// Never build this proof from the requested id alone or a similarly named model.
export function resolveWorkerModel(role: Readonly<P.RolePreset>, clients: Clients, modelId: string): P.ExternalModelRequirement {
  const b = role.external;
  if (!b || b.kind !== "codex") fail("external_model_unsupported", "该客户端无法核实指定型号，请选择支持精确型号的 Codex。");
  if (role.modelId?.trim() && role.modelId.trim() !== modelId) fail("external_model_role_conflict", "指定型号与角色固定型号不一致，请选择匹配的角色或型号。");
  const c = matchingClient(role, clients);
  if (!c || !c.version?.trim() || c.version !== b.version || !Number.isFinite(c.verifiedAt) || !(c.verifiedAt! > 0)
    || !Number.isFinite(b.verifiedAt) || !(b.verifiedAt! > 0) || !P.isExternalAccountRef(c.accountRef)
    || c.capabilities?.models === false || b.capabilities?.models === false) {
    fail("external_model_unverified", "无法核实该设备上的 Codex 版本、账号或模型目录，请重新验证客户端。");
  }
  const matches = c.models?.filter((m) => m.id === modelId);
  if (matches?.length !== 1) fail("external_model_not_found", "已验证的 Codex 目录里没有唯一匹配的型号，请从该设备的型号列表重新选择。");
  return { modelId: matches[0]!.id, accountRef: c.accountRef, version: c.version };
}

export function changedWorkerModel(t: Ticket, role: Readonly<P.RolePreset>, clients: Clients) {
  const e = t.externalExecution!;
  const bound = t.delegation?.executor;
  if (bound && (bound.bindingKey !== executorGrantKey(t)
    || (bound.accountRef && matchingClient(role, clients)?.accountRef !== bound.accountRef)
    || (role.readOnly && !t.readOnly) || (t.delegation?.mode === "standard" && e.allowSubagents))) return true;
  const configured = role.modelId?.trim() || null;
  if (e.clientId !== undefined && e.clientId !== workerClientId(role)) return true;
  if (e.configuredModelId !== undefined && e.configuredModelId !== configured) return true;
  if (e.modelRequirement !== undefined) {
    const requirement = e.modelRequirement;
    if (!requirement || e.binding.kind !== "codex" || !e.modelId || requirement.modelId !== e.modelId
      || (e.confirmedModelId !== undefined && e.confirmedModelId !== e.modelId)
      || (t.modelOverride && t.modelOverride !== e.modelId) || e.binding.version !== requirement.version
      || (role.readOnly && !t.readOnly)) return true;
    try {
      const current = resolveWorkerModel(role, clients, e.modelId);
      return current.version !== requirement.version || current.accountRef !== requirement.accountRef;
    } catch (err) {
      if (err instanceof WorkerModelError) return true;
      throw err;
    }
  }
  const fixed = t.modelOverride?.trim() || configured;
  if (fixed || !e.modelId) return (fixed ?? undefined) !== e.modelId;
  // Legacy Codex tickets also stored a resolved default in modelId. Keep it pinned
  // across a default change only while it still exists in the same client's list.
  return e.binding.kind !== "codex" || !matchingClient(role, clients)?.models?.some((m) => m.id === e.modelId);
}

export function requireConfirmedWorkerModel(t: Ticket, run: Readonly<P.ExternalAgentRun>) {
  const e = t.externalExecution;
  if (e?.modelRequirement === undefined) return;
  if (!e.modelRequirement || !e.modelId || e.modelId !== e.modelRequirement.modelId || e.modelId !== run.confirmedModelId
    || (e.confirmedModelId !== undefined && e.confirmedModelId !== run.confirmedModelId)) {
    fail("external_model_not_confirmed", "客户端未确认指定型号或运行型号已变化。已停止接收结果，请核对已发生的操作。");
  }
}

/** Keep the originally authorized scope independent of mutable runtime details. */
export function executorGrantKey(t: Ticket) {
  const e = t.externalExecution;
  return canonicalFingerprint({
    ...(t.memberExecution ? { member: t.memberExecution, modelId: e?.modelId, mode: t.workspaceStaging?.mode } : {}),
    role: t.role, client: e?.clientId, binding: e?.binding, requirement: e?.modelRequirement,
    workspace: t.workspaceDir, project: t.projectId, directory: t.directoryId, grant: t.grantRevision, env: t.envId,
    connections: t.connectionIds, revisions: t.connectionRevisions, android: t.androidDeviceIds,
    workspaceMode: e?.workspaceMode, readOnly: t.readOnly, scope: t.scope, acceptance: t.acceptance,
    parent: t.parentTicketId, subagents: Boolean(e?.allowSubagents),
  });
}
