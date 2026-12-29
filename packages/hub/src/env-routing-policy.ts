import path from "node:path";
import * as P from "@kulo/protocol";
import { namedDispatchDevices } from "./agent-routing.js";
import { compact } from "./core/validation.js";

const EXPLICIT_SENDER: readonly RegExp[] = [
  /这台(?:电脑|设备|机器|笔记本)|我(?:的)?(?:电脑|笔记本|机器)|我电脑上|当前(?:电脑|设备|机器)/,
  /\b(?:this|my)\s+(?:computer|machine|laptop|mac|pc|device)\b/i,
];
const USER_ONLY_SENDER_LOCAL: readonly RegExp[] = [/本机/];
const SENDER_LOCAL: readonly RegExp[] = [
  /(?:^|[\s"'`(])~[/\\]/, /(?:^|[\s"'`(])\/(?:Users|home|Volumes|mnt)\//i, /(?:^|[\s"'`(])[A-Za-z]:[\\/]/,
  /\blocalhost\b|\b127\.0\.0\.1\b|\b0\.0\.0\.0\b/i,
  /(?:localhost|127\.0\.0\.1|::1|\[::1\]):\d{2,5}\b|(?:^|[\s"'`(]):\d{4,5}\b/i,
  /本地\s*端口|localhost\s*端口|本地服务/i,
  /桌面|\bDesktop\b|下载(?:文件夹|目录|里|中)?|\bDownloads\b|文稿|\bDocuments\b|剪贴板|\bclipboard\b/i,
  /这台电脑|这台设备|我电脑上|我的电脑|当前电脑|本地文件|本地目录|当前打开的页面|当前浏览器|当前窗口/i,
  /\b(?:(?:this|my)\s+(?:computer|machine|laptop|mac|pc)|local\s+(?:files?|directory|folder|disk|browser|port)|open\s+(?:tab|page|window))\b/i,
];

export const hasExplicitSenderReference = (text: string | undefined) => Boolean(text?.trim() && EXPLICIT_SENDER.some((re) => re.test(text)));
const singleIds = (text: string | undefined, envs: readonly P.EnvNodeDescriptor[]) =>
  [...new Set(namedDispatchDevices(text, envs).filter((ids) => ids.length === 1).map((ids) => ids[0]!))];
const isComputer = (d: P.EnvNodeDescriptor | undefined): d is P.EnvNodeDescriptor => Boolean(d && d.executionKind !== "native-device");
const isOnlineComputer = (d: P.EnvNodeDescriptor | undefined): d is P.EnvNodeDescriptor => Boolean(d?.online && d.executionKind !== "native-device");
const isLocalId = (id: string, localId: string) => id === localId || id === "local";

export interface PriorUserDeviceTurn { text?: string; targetDeviceId?: string; sourceDeviceId?: string; }
export interface NamedOrContextualEnvResolution { envId: string; source: "current" | "context"; }
export interface ChatRoutingSignals extends PriorUserDeviceTurn { sourceKind?: P.DeviceClientKind; }
type ErrCode = "target_device_conflict" | "source_device_ambiguous" | "browser_device_unavailable" | "target_device_unavailable" | "read_device_mismatch" | "command_device_mismatch";
export type DeviceMismatchGuidance = "source_free_compute" | "verify_device_and_directory";
type Err = { ok: false; code: ErrCode; message: string; guidance?: DeviceMismatchGuidance };
type EnvLookup = (id: string) => P.EnvNodeDescriptor | undefined;
type SkillRoutingInput = {
  routings: readonly ChatRoutingSignals[]; topicTargetDeviceId?: string; projectDeviceId?: string;
  envs: readonly P.EnvNodeDescriptor[]; getEnvDescriptor: EnvLookup;
};

const err = (code: ErrCode, message: string): Err => ({ ok: false, code, message });
const AMBIGUOUS_SRC = "本轮有来自不同设备的消息，请用 kulo_dispatch 并填写对应的 source_request_id。";

export function resolveNamedOrContextualEnv(i: {
  currentText?: string; priorUserTurns?: readonly PriorUserDeviceTurn[]; envs: readonly P.EnvNodeDescriptor[];
  proposedEnvId?: string; targetScope?: P.DispatchTargetScope; isRecovery?: boolean;
}): NamedOrContextualEnvResolution | undefined {
  if (i.isRecovery) return undefined;
  const curIds = singleIds(i.currentText, i.envs);
  const expSender = hasExplicitSenderReference(i.currentText);
  if (i.proposedEnvId) {
    if (curIds.includes(i.proposedEnvId)) return { envId: i.proposedEnvId, source: "current" };
    if (curIds.length || expSender) return undefined;
    for (const turn of i.priorUserTurns ?? []) {
      if (turn.targetDeviceId) return turn.targetDeviceId === i.proposedEnvId ? { envId: i.proposedEnvId, source: "context" } : undefined;
      const pIds = singleIds(turn.text, i.envs);
      if (pIds.length) return pIds.includes(i.proposedEnvId) ? { envId: i.proposedEnvId, source: "context" } : undefined;
      if (hasExplicitSenderReference(turn.text) && turn.sourceDeviceId && turn.sourceDeviceId !== i.proposedEnvId) return undefined;
    }
    return undefined;
  }
  return i.targetScope !== "sender_device" && curIds.length === 1 && !expSender ? { envId: curIds[0]!, source: "current" } : undefined;
}

export function hasWorkerIsolation(d: P.EnvNodeDescriptor | undefined) {
  if (!isComputer(d)) return false;
  const caps = new Set(d.capabilities);
  return (caps.has("worker-isolation") || caps.has("worker-isolation-basic")) && !caps.has("worker-isolation-unavailable");
}

export function detectSenderLocalSignals(i: { userMessage?: string; goal?: string; scope?: string; senderRootDir?: string }) {
  if (i.userMessage?.trim() && USER_ONLY_SENDER_LOCAL.some((re) => re.test(i.userMessage!))) return true;
  const s = [i.userMessage, i.goal, i.scope].filter(Boolean).join("\n");
  return Boolean(s.trim() && ((i.senderRootDir && i.senderRootDir.length >= 4 && s.includes(i.senderRootDir)) || SENDER_LOCAL.some((re) => re.test(s))));
}

export const canSwitchEnvDuringRecovery = (f: Readonly<P.TicketRecord>, topicTarget?: string) =>
  (f.executionDomain ?? "computer") === "computer" && f.envBinding === "hub_local" && !f.projectId && !topicTarget
  && f.agentAssignment?.source !== "explicit" && f.agentAssignment?.source !== "manual" && !f.deviceStateTouched && !f.cleanupPending;

type DispatchSignals = {
  sourceRootDir?: string; proposedEnvId?: string; externalBindingDeviceId?: string; envs?: readonly P.EnvNodeDescriptor[];
  targetScope?: P.DispatchTargetScope; userMessage?: string; goal?: string; scope?: string;
};

// A model can spell out the Hub's app data or log directory in a diagnostic
// brief. Never remove paths from the user's original message or from the task.
const KULO_HOME = /(?:^|[\s"'`(])(?:~|\/(?:Users|home)\/[^/\s]+)\/(?:\.kulo|Library\/(?:Application Support|Logs)\/Kulo(?: Dev|(?! Dev)))(?=$|[/"'`\s),;:，。；：、！？）]|\.(?=\s|$))/g;
const KULO_APPDATA = /(?:^|[\s"'`(])[A-Z]:[\\/]Users[\\/][^/\\\s]+[\\/]AppData[\\/](?:Local|Roaming)[\\/]Kulo(?: Dev|(?! Dev))(?=$|[\\/"'`\s),;:，。；：、！？）]|\.(?=\s|$))/gi;

export function dispatchNeedsSender(i: DispatchSignals, readyHubId: string | undefined): boolean {
  const { userMessage, goal, scope, sourceRootDir: senderRootDir } = i;
  if (!detectSenderLocalSignals({ userMessage, goal, scope, senderRootDir })) return false;
  if (!readyHubId || i.targetScope !== "hub_local" ||
      (i.proposedEnvId && !isLocalId(i.proposedEnvId, readyHubId)) ||
      (i.externalBindingDeviceId && !isLocalId(i.externalBindingDeviceId, readyHubId))) return true;
  const brief = [goal, scope].join("\n");
  const text = [userMessage, brief].join("\n");
  if (hasExplicitSenderReference(text) || (senderRootDir && senderRootDir.length >= 4 && text.includes(senderRootDir)) ||
      /[\\/]\.\.(?:\W|$)/.test(brief) ||
      namedDispatchDevices(text, i.envs ?? []).some(ids => ids.some(id => !isLocalId(id, readyHubId)))) return true;
  return detectSenderLocalSignals({ userMessage, goal: brief.replace(KULO_HOME, " ").replace(KULO_APPDATA, " ") });
}

export function resolveComputerEnvBinding(i: DispatchSignals & {
  projectDeviceId?: string; explicitWorkspaceDir?: string; messageTargetDeviceId?: string; topicTargetDeviceId?: string;
  namedEnvId?: string; explicitAgentDeviceId?: string; recoveryTicket?: Readonly<P.TicketRecord>;
  sourceEnvId?: string; inheritedBrowserEnvId?: string;
  localEnv?: P.EnvNodeDescriptor; executionTrustMode?: P.ExecutionTrustMode; pickFallbackEnvId: () => string;
}): { envId: string; envBinding: P.TicketEnvBinding; waitForSource: boolean; conflictWithSource?: boolean } {
  const trust = i.executionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
  const localId = i.localEnv?.id ?? "local";
  const localReady = Boolean(i.localEnv?.online && P.isWorkerEnvReady(i.localEnv, trust, { isLocal: true }));
  const bound = (envId: string, envBinding: P.TicketEnvBinding, waitForSource = false, conflictWithSource?: boolean) =>
    compact({ envId, envBinding, waitForSource, conflictWithSource });
  const sender = (conflict = false) => bound(i.sourceEnvId!, "sender_local", true, conflict ? true : undefined);

  if (i.projectDeviceId) return bound(i.projectDeviceId, "project");
  if (i.messageTargetDeviceId) return bound(i.messageTargetDeviceId, "message_target");
  if (i.topicTargetDeviceId) return bound(i.topicTargetDeviceId, "topic_target");
  if (i.namedEnvId) return bound(i.namedEnvId, "message_named");
  if (i.recoveryTicket) {
    if (!canSwitchEnvDuringRecovery(i.recoveryTicket, i.topicTargetDeviceId)) {
      return bound(i.recoveryTicket.envId, i.recoveryTicket.envBinding ?? "sender_local", i.recoveryTicket.envBinding === "sender_local");
    }
    const target = i.proposedEnvId ?? (localReady ? localId : i.recoveryTicket.envId);
    return bound(target, target === localId ? "hub_local" : "pool_fallback");
  }
  if (i.explicitAgentDeviceId) return bound(i.explicitAgentDeviceId, "agent_bound");
  if (i.explicitWorkspaceDir) {
    const envId = i.proposedEnvId ?? i.externalBindingDeviceId ?? i.sourceEnvId ?? i.pickFallbackEnvId();
    return bound(envId, "workspace_dir", Boolean(i.sourceEnvId && envId === i.sourceEnvId));
  }
  const localSig = dispatchNeedsSender(i, localReady ? localId : undefined);
  if (i.externalBindingDeviceId) {
    if (i.sourceEnvId && (i.targetScope === "sender_device" || localSig) && i.externalBindingDeviceId !== i.sourceEnvId) return sender(true);
    return bound(i.externalBindingDeviceId, "agent_bound", Boolean(i.sourceEnvId && i.externalBindingDeviceId === i.sourceEnvId));
  }
  if (i.inheritedBrowserEnvId && !i.proposedEnvId && !i.targetScope) {
    const b: P.TicketEnvBinding = i.inheritedBrowserEnvId === i.sourceEnvId ? "sender_local" : isLocalId(i.inheritedBrowserEnvId, localId) ? "hub_local" : "pool_fallback";
    return bound(i.inheritedBrowserEnvId, b, Boolean(i.sourceEnvId && i.inheritedBrowserEnvId === i.sourceEnvId));
  }
  if (i.sourceEnvId) {
    if (i.targetScope === "sender_device" || localSig) return sender(Boolean(i.proposedEnvId && i.proposedEnvId !== i.sourceEnvId));
    if (i.proposedEnvId === i.sourceEnvId && !(i.targetScope === "hub_local" && isLocalId(i.sourceEnvId, localId))) {
      return sender(i.targetScope === "hub_local");
    }
    if (i.proposedEnvId && !isLocalId(i.proposedEnvId, localId)) {
      // The model can select a known peer for unbound work. Preserve the
      // worker's cross-device guard, unlike a computer named by the user.
      const peer = i.envs?.find(e => e.id === i.proposedEnvId);
      if (i.targetScope || !isOnlineComputer(peer) || namedDispatchDevices(i.userMessage, i.envs ?? []).length) return sender(true);
      return bound(peer.id, "pool_fallback");
    }
    if (i.proposedEnvId && !localReady && i.proposedEnvId !== i.sourceEnvId) return sender(true);
    return localReady ? bound(localId, "hub_local") : sender(false);
  }
  const res = i.proposedEnvId ?? (localReady ? localId : i.pickFallbackEnvId());
  return bound(res, isLocalId(res, localId) ? "hub_local" : "pool_fallback");
}

function isMobileSource(r: ChatRoutingSignals, envs: readonly P.EnvNodeDescriptor[]) {
  return r.sourceKind ? r.sourceKind !== "computer" : envs.find(d => d.id === r.sourceDeviceId)?.executionKind === "native-device";
}

function preflightRouting(
  routings: readonly ChatRoutingSignals[], topicTarget: string | undefined, envs: readonly P.EnvNodeDescriptor[], requested?: string,
): { ok: true; explicitTarget?: string; sourceId?: string; text?: string; bound?: string; multiSource: boolean } | Err {
  const msg = routings[0] ?? {};
  const bound = msg.targetDeviceId || topicTarget;
  if (routings.some(r => r.targetDeviceId && r.targetDeviceId !== bound) || (topicTarget && topicTarget !== bound)) {
    return err("target_device_conflict", "消息与会话的目标设备不一致，请核对会话选定的设备。");
  }
  const named = new Set(routings.flatMap(r => namedDispatchDevices(r.text, envs).flat()));
  // A reference to the sending computer may be one of several targets.
  // Check the model's choice against the whole set, not two competing rules.
  for (const r of routings) {
    if (r.sourceDeviceId && !isMobileSource(r, envs) && hasExplicitSenderReference(r.text)) named.add(r.sourceDeviceId);
  }
  if (named.size > 1 && !requested) {
    return err("target_device_conflict", "涉及多台电脑，未执行。请按用户意图用 kulo_host_action(inspect) 或 kulo_dispatch 逐台指定 env_id，分别核对回执。");
  }
  if (requested && named.size && !named.has(requested)) {
    return err("target_device_conflict", `请求的设备 ${requested} 与消息指定的设备 ${[...named].join(", ")} 不符，请核对 env_id。`);
  }
  const selected = requested || named.values().next().value;
  if (bound && selected && bound !== selected) {
    return err("target_device_conflict", `会话选定的设备 ${bound} 与请求的设备 ${selected} 不同，请先核对目标设备。`);
  }
  return {
    ok: true, explicitTarget: bound || selected, sourceId: msg.sourceDeviceId, text: msg.text, bound,
    multiSource: routings.some((r) => r.sourceDeviceId !== msg.sourceDeviceId) && !bound,
  };
}

function summarizeCaps(descs: readonly P.EnvNodeDescriptor[], sort: boolean): { platform?: string; capabilities: string[] } {
  if (!descs.length) return { capabilities: [] };
  const raw = [...new Set(descs.flatMap((d) => d.capabilities))];
  const plats = new Set(descs.map((d) => d.platform));
  return compact({ platform: plats.size === 1 ? [...plats][0] : undefined, capabilities: sort ? raw.sort() : raw });
}

function collectCandidateIds(i: SkillRoutingInput & { computersOnly?: boolean }) {
  const ids = new Set<string>();
  const add = (id?: string) => { if (id && (!i.computersOnly || isComputer(i.getEnvDescriptor(id)))) ids.add(id); };
  for (const r of i.routings) {
    add(r.targetDeviceId);
    if (r.text) for (const id of namedDispatchDevices(r.text, i.envs).flat()) add(id);
  }
  add(i.topicTargetDeviceId);
  add(i.projectDeviceId);
  return ids;
}

export function resolveOrchestratorCatalogSkillTarget(i: SkillRoutingInput) {
  const exp = collectCandidateIds({ ...i, computersOnly: true });
  return summarizeCaps(exp.size ? [...exp].map(i.getEnvDescriptor).filter(isOnlineComputer) : i.envs.filter(isComputer), true);
}

export function resolveOrchestratorConflictSkillTarget(
  i: SkillRoutingInput & { errorCode: "target_device_conflict" | "source_device_ambiguous" },
) {
  const ids = collectCandidateIds(i);
  if (i.errorCode === "source_device_ambiguous" || !ids.size) {
    for (const r of i.routings) if (r.sourceDeviceId) ids.add(r.sourceDeviceId);
  }
  return summarizeCaps([...ids].map(i.getEnvDescriptor).filter(isOnlineComputer), false);
}

export const reconcileTopicRoutingTarget = (entryTarget: string | undefined, topicTarget: string | undefined, hasTopic: boolean) =>
  hasTopic ? (topicTarget || undefined) : (entryTarget || undefined);

export function resolvePriorContextualComputerId(i: {
  currentText?: string; priorUserTurns?: readonly PriorUserDeviceTurn[]; envs: readonly P.EnvNodeDescriptor[];
}): string | undefined {
  if (hasExplicitSenderReference(i.currentText) || namedDispatchDevices(i.currentText, i.envs).some((ids) => ids.length > 0)) return undefined;
  const asComp = (id?: string) => (id && isComputer(i.envs.find((e) => e.id === id)) ? id : undefined);
  for (const turn of i.priorUserTurns ?? []) {
    if (turn.targetDeviceId) return asComp(turn.targetDeviceId);
    const pIds = singleIds(turn.text, i.envs);
    if (pIds.length === 1) return asComp(pIds[0]);
    if (pIds.length > 1) return undefined;
    if (hasExplicitSenderReference(turn.text)) return asComp(turn.sourceDeviceId);
  }
  return undefined;
}

export interface ChatDeviceContext {
  routings: readonly ChatRoutingSignals[];
  priorUserTurns?: readonly PriorUserDeviceTurn[];
}
export type ChatDevicePlan = {
  ok: true; envId: string; descriptor: P.EnvNodeDescriptor; previousReference?: string;
  via: "project" | "selected" | "model" | "named" | "context" | "browser" | "sender" | "hub" | "default";
} | Err;

// Model choices are per-call. Never mutate the topic, authorize a directory,
// or let a browser session or a previous tool's working directory steer a shell.
export function planChatDevice(i: ChatDeviceContext & {
  requestedEnvId?: string; projectDeviceId?: string; topicTargetDeviceId?: string; activeTopicBrowserEnvId?: string;
  envs: readonly P.EnvNodeDescriptor[]; localEnvId: string; commandTrust?: P.ExecutionTrustMode; activeSettings?: boolean;
}): ChatDevicePlan {
  const requested = i.requestedEnvId?.trim() || undefined;
  const pre = preflightRouting(i.routings, i.topicTargetDeviceId, i.envs, requested);
  if (!pre.ok) return pre;
  if (pre.multiSource && !i.projectDeviceId) return err("source_device_ambiguous", AMBIGUOUS_SRC);
  if (i.projectDeviceId && pre.explicitTarget && pre.explicitTarget !== i.projectDeviceId) {
    return err("target_device_conflict", `当前目录在 ${i.projectDeviceId}，与请求的设备 ${pre.explicitTarget} 不同。请核对关联目录和目标设备。`);
  }
  const byId = (id?: string) => i.envs.find(e => e.id === id);
  const mobile = isMobileSource(i.routings[0] ?? {}, i.envs);
  const fixed = i.projectDeviceId || pre.explicitTarget;
  // Desktop follow-ups get a hint, never a silent change of computer.
  const prior = !fixed ? resolvePriorContextualComputerId({
    currentText: pre.text, priorUserTurns: i.priorUserTurns, envs: i.envs,
  }) : undefined;
  if (!fixed && mobile && hasExplicitSenderReference(pre.text)) {
    return err("target_device_conflict", "发信设备不支持电脑命令。请区分手机操作和目标电脑上的操作。");
  }
  const sender = !mobile && pre.sourceId;
  const context = mobile && prior;
  const browser = mobile && i.activeTopicBrowserEnvId;
  const target = fixed || context || browser || sender || byId(i.localEnvId)?.id;
  const candidates = target ? [] : i.envs.filter(isOnlineComputer);
  if (candidates.length > 1) {
    return err("target_device_conflict", "有多台可用电脑，未执行。请根据用户意图逐台指定 env_id，目标不明时再询问。");
  }
  const id = target || candidates[0]?.id;
  const d = byId(id);
  if (!d) return err("target_device_unavailable", id
    ? `找不到目标设备 ${id}，未执行。请检查该设备的连接。` : "当前没有可用的电脑执行环境。");
  if (!d.online) return err("target_device_unavailable", id === sender && !i.projectDeviceId && !pre.bound && !requested
    ? `发信电脑 ${id} 执行通道离线，未执行。请连接该电脑。` : `目标设备 ${id} 当前离线，未执行。请连接该电脑。`);
  if (d.executionKind === "native-device" || P.isWatchOsPlatform(d.platform)) {
    return err("target_device_unavailable", `设备 ${id} 不支持电脑操作，请核对目标设备类型。`);
  }
  if (i.commandTrust && !i.projectDeviceId && (!d.rootDir || !isOrchestratorComputerEnvUsable(d, {
    hubTrustMode: i.commandTrust, activeSettings: !!i.activeSettings, isLocal: d.id === i.localEnvId,
  }))) {
    return err("target_device_unavailable", `设备 ${id} 的执行环境或权限不可用，未执行。请检查该设备的配置。`);
  }
  const via = i.projectDeviceId ? "project" : pre.bound ? "selected" : requested ? "model"
    : pre.explicitTarget && !(id === sender && hasExplicitSenderReference(pre.text)) ? "named"
    : context ? "context" : browser ? "browser" : sender ? "sender" : id === i.localEnvId ? "hub" : "default";
  return { ok: true, envId: d.id, descriptor: d, via, ...(prior && prior !== d.id && { previousReference: prior }) };
}

export function verifyChatReadTargetEnv(i: {
  operation: "bash" | "read" | "write" | "edit";
  explicitTarget: string; localEnvId: string; environment: string;
}): { ok: true } | Err {
  const target = i.explicitTarget;
  if (i.environment === P.commandEnvironmentId(target, i.localEnvId)) return { ok: true };
  const actual = P.commandEnvironmentDeviceId(i.environment, i.localEnvId);
  const mismatch = `目标设备 ${target}，实际绑定的设备 ${actual ?? "无法核实"}。`;
  if (i.operation === "bash") return {
    ok: false, code: "command_device_mismatch", guidance: "source_free_compute",
    message: mismatch + "命令未执行。先核对会话目标与连接，勿换机重试。仅计算已有数据时可使用 kulo_batch_read 的 sources:[]。",
  };
  return {
    ok: false, code: "read_device_mismatch", guidance: "verify_device_and_directory",
    message: mismatch + (i.operation === "write" || i.operation === "edit" ? "未修改文件。" : "未读取文件。") + "请核对目标设备及目录权限，勿换机重试。",
  };
}

export function isOrchestratorComputerEnvUsable(
  d: P.EnvNodeDescriptor | undefined,
  o: { hubTrustMode: P.ExecutionTrustMode; activeSettings: boolean; isLocal: boolean },
): boolean {
  if (!isComputer(d)) return false;
  if (d.kind === "ssh") return !o.activeSettings && o.hubTrustMode === "trusted";
  const mode = P.resolveEffectiveExecutionMode({
    hubTrustMode: o.activeSettings ? "sandboxed" : o.hubTrustMode, descriptor: d, isLocal: o.isLocal, requireOsIsolation: o.activeSettings,
  });
  return mode !== "sandboxed" || P.isWorkerEnvReady(d, "sandboxed", { isLocal: o.isLocal, requireOsIsolation: true });
}

const normCwd = (v: string) => {
  const t = v.trim();
  if (!t) return "";
  const r = path.resolve(t);
  return r.length > 1 ? r.replace(/[\\/]+$/, "") : r;
};

export function resolveOrchestratorDefaultCwd(i: {
  targetCwd?: string; mainWorkspaceDir: string; localEnvId: string; resolvedEnvId?: string;
  envRootDir?: string; topicTargetDeviceId?: string; activeSettings?: boolean; onlineComputerCount: number;
}): string {
  if (!i.targetCwd?.trim()) return i.envRootDir || i.mainWorkspaceDir;
  const isRemote = Boolean(i.resolvedEnvId && !isLocalId(i.resolvedEnvId, i.localEnvId));
  const unambiguous = (!i.activeSettings && Boolean(i.topicTargetDeviceId) && i.topicTargetDeviceId === i.resolvedEnvId) || i.onlineComputerCount === 1;
  return isRemote && i.envRootDir?.trim() && unambiguous && normCwd(i.targetCwd) === normCwd(i.mainWorkspaceDir) ? i.envRootDir : i.targetCwd;
}

export function selectOrchestratorDefaultEnv(i: {
  listEnvs: () => readonly P.EnvNodeDescriptor[]; localEnvId: string; isLocalEnv: (id: string) => boolean;
  pickDefaultEnvId: () => string; targetCwd?: string; mainWorkspaceDir: string;
  topicTargetDeviceId?: string; activeSettings: boolean; hubTrustMode: P.ExecutionTrustMode;
}): { candidateEnv: P.EnvNodeDescriptor; activeEnvId?: string; cwd: string } | undefined {
  const usable = (d: P.EnvNodeDescriptor) => isOrchestratorComputerEnvUsable(d, {
    hubTrustMode: i.hubTrustMode, activeSettings: i.activeSettings, isLocal: i.isLocalEnv(d.id),
  });
  const envs = i.listEnvs();
  const target = !i.activeSettings && i.topicTargetDeviceId;
  const candidates = envs.filter(d => (!target || target === d.id) && usable(d));
  const candidateEnv = candidates[0];
  if (!candidateEnv) return undefined;
  let defaultId: string | undefined;
  try { defaultId = i.pickDefaultEnvId(); } catch { defaultId = undefined; }
  const active = defaultId === undefined ? undefined
    : candidates.find(e => e.id === defaultId && e.online) ?? candidates.find(e => e.online);
  const eff = active ?? candidateEnv;
  const cwd = resolveOrchestratorDefaultCwd({
    targetCwd: i.targetCwd, mainWorkspaceDir: i.mainWorkspaceDir, localEnvId: i.localEnvId,
    resolvedEnvId: eff.id, envRootDir: eff.rootDir, topicTargetDeviceId: i.topicTargetDeviceId,
    activeSettings: i.activeSettings, onlineComputerCount: envs.filter(isOnlineComputer).length,
  });
  return { candidateEnv, activeEnvId: active?.id, cwd };
}
