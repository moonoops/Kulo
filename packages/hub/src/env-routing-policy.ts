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
export interface ChatRoutingSignals { text?: string; targetDeviceId?: string; sourceDeviceId?: string; }
type ErrCode = "target_device_conflict" | "source_device_ambiguous" | "browser_device_unavailable" | "read_device_mismatch" | "command_device_mismatch";
export type DeviceMismatchGuidance = "source_free_compute" | "verify_device_and_directory";
type Err = { ok: false; code: ErrCode; message: string; guidance?: DeviceMismatchGuidance };
type EnvLookup = (id: string) => P.EnvNodeDescriptor | undefined;
type SkillRoutingInput = {
  routings: readonly ChatRoutingSignals[]; topicTargetDeviceId?: string; projectDeviceId?: string;
  envs: readonly P.EnvNodeDescriptor[]; getEnvDescriptor: EnvLookup;
};

const err = (code: ErrCode, message: string): Err => ({ ok: false, code, message });
const fallbackComputer = (getEnv: EnvLookup, localId: string, pickDefault: () => string) =>
  isOnlineComputer(getEnv(localId)) ? localId : pickDefault();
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
    if (i.proposedEnvId && !isLocalId(i.proposedEnvId, localId)) return sender(true);
    return localReady ? bound(localId, "hub_local") : sender(false);
  }
  const res = i.proposedEnvId ?? (localReady ? localId : i.pickFallbackEnvId());
  return bound(res, isLocalId(res, localId) ? "hub_local" : "pool_fallback");
}

function preflightRouting(
  routings: readonly ChatRoutingSignals[], topicTarget: string | undefined, envs: readonly P.EnvNodeDescriptor[], readMode: boolean,
): { ok: true; explicitTarget?: string; sourceId?: string; text?: string; bound?: string; multiSource: boolean } | Err {
  const msg = routings[0] ?? {};
  const named = msg.text ? [...new Set(namedDispatchDevices(msg.text, envs).flat())] : [];
  if (named.length > 1) {
    return err("target_device_conflict", readMode ? "消息中提到多台设备，请用 kulo_dispatch 指定文件所在的设备。" : "消息中提到多台设备，请用 kulo_dispatch 明确指定执行设备。");
  }
  const bound = msg.targetDeviceId || topicTarget;
  const conflict = readMode ? bound : msg.targetDeviceId;
  if (conflict && named[0] && conflict !== named[0]) {
    return err("target_device_conflict", readMode ? "消息中指定的设备与会话选定的设备不同，请确认文件所在设备。" : "消息中指定的设备与会话选定的设备不同，请先确认目标设备。");
  }
  return {
    ok: true, explicitTarget: bound || named[0], sourceId: msg.sourceDeviceId, text: msg.text, bound,
    multiSource: routings.some((r) => r.sourceDeviceId !== msg.sourceDeviceId) && !bound,
  };
}

export function preflightOrchestratorTargetEnv(i: {
  routings: readonly ChatRoutingSignals[]; topicTargetDeviceId?: string; envs: readonly P.EnvNodeDescriptor[];
}): { ok: true; explicitTarget?: string; sourceId?: string } | Err {
  const pre = preflightRouting(i.routings, i.topicTargetDeviceId, i.envs, false);
  if (!pre.ok) return pre;
  return pre.multiSource ? err("source_device_ambiguous", AMBIGUOUS_SRC) : { ok: true, explicitTarget: pre.explicitTarget, sourceId: pre.sourceId };
}

export function resolveOrchestratorTargetEnv(i: {
  explicitTarget?: string; sourceId?: string; projectDeviceId?: string; priorContextualComputerId?: string;
  activeTopicBrowserEnvId?: string; getEnvDescriptor: EnvLookup; isLocalEnv: (id: string) => boolean;
  localEnvId: string; pickDefaultEnvId: () => string;
}): { ok: true; envId: string; descriptor: P.EnvNodeDescriptor } | Err {
  let envId: string;
  if (i.projectDeviceId) {
    if (i.explicitTarget && i.explicitTarget !== i.projectDeviceId) {
      return err("target_device_conflict", "所选设备与当前目录所在设备不同，请确认目标设备或使用 kulo_dispatch。");
    }
    envId = i.projectDeviceId;
  } else if (i.explicitTarget) envId = i.explicitTarget;
  else if (i.sourceId && !(i.isLocalEnv(i.sourceId) && !i.getEnvDescriptor(i.localEnvId))) {
    envId = i.getEnvDescriptor(i.sourceId)?.executionKind === "native-device"
      ? (i.priorContextualComputerId ?? i.activeTopicBrowserEnvId ?? fallbackComputer(i.getEnvDescriptor, i.localEnvId, i.pickDefaultEnvId))
      : i.sourceId;
  } else envId = i.pickDefaultEnvId();
  const desc = i.getEnvDescriptor(envId);
  return isOnlineComputer(desc)
    ? { ok: true, envId, descriptor: desc }
    : err("browser_device_unavailable", "目标电脑当前不在线或不支持桌面浏览器；请连接该电脑或用 kulo_dispatch 指定其他在线电脑。");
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

export function inspectChatReadTarget(i: {
  routings: readonly ChatRoutingSignals[]; topicTargetDeviceId?: string;
  envs: readonly P.EnvNodeDescriptor[]; environment?: string; localEnvId: string;
}):
  | { status: "project"; projectId: string; explicitTarget?: string }
  | { status: "env"; explicitTarget?: string; envTargetId?: string; sourceId?: string; currentText?: string }
  | ({ status: "error" } & Omit<Err, "ok">) {
  const pre = preflightRouting(i.routings, i.topicTargetDeviceId, i.envs, true);
  if (!pre.ok) return { status: "error", code: pre.code, message: pre.message };
  if (i.environment?.startsWith("kulo-project:")) return { status: "project", projectId: i.environment.slice(13), explicitTarget: pre.explicitTarget };
  if (pre.multiSource) return { status: "error", code: "source_device_ambiguous", message: AMBIGUOUS_SRC };
  const envTargetId = i.environment === "node:local" ? i.localEnvId : i.environment?.startsWith("pi-env:") ? i.environment.slice(7) : undefined;
  return { status: "env", explicitTarget: pre.explicitTarget, envTargetId, sourceId: pre.sourceId, currentText: pre.text };
}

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

export function resolveHostActionTargetEnv(i: {
  requestedEnvId?: string; projectDeviceId?: string; messageTargetDeviceId?: string; topicTargetDeviceId?: string;
  sourceDeviceId?: string; currentText?: string; priorUserTurns?: readonly PriorUserDeviceTurn[];
  envs: readonly P.EnvNodeDescriptor[]; getEnvDescriptor: EnvLookup; localEnvId: string; pickDefaultEnvId: () => string;
}): { ok: true; envId: string; descriptor: P.EnvNodeDescriptor; routedToHubFallback?: boolean } | { ok: false; message: string } {
  const namedAll = i.currentText ? namedDispatchDevices(i.currentText, i.envs) : [];
  const namedIds = [...new Set(namedAll.filter((ids) => ids.length === 1).map((ids) => ids[0]!))];
  const single = namedAll.length > 0 && namedAll.every((ids) => ids.length === 1) && namedIds.length === 1 ? namedIds[0] : undefined;
  let envId: string | undefined;
  let routed = false;
  if (i.requestedEnvId?.trim()) envId = i.requestedEnvId.trim();
  else if (i.projectDeviceId) {
    if (single && single !== i.projectDeviceId) return { ok: false, message: "消息中指定的设备与当前目录所在设备不同，请显式传入 env_id。" };
    envId = i.projectDeviceId;
  } else if (i.messageTargetDeviceId || i.topicTargetDeviceId) envId = i.messageTargetDeviceId || i.topicTargetDeviceId;
  else if (single && !hasExplicitSenderReference(i.currentText)) envId = single;
  else {
    const prior = resolvePriorContextualComputerId({ currentText: i.currentText, priorUserTurns: i.priorUserTurns, envs: i.envs });
    if (prior) envId = prior;
    else if (i.sourceDeviceId) {
      if (i.getEnvDescriptor(i.sourceDeviceId)?.executionKind === "native-device") {
        envId = fallbackComputer(i.getEnvDescriptor, i.localEnvId, i.pickDefaultEnvId);
        routed = true;
      } else envId = i.sourceDeviceId;
    } else envId = i.pickDefaultEnvId();
  }
  const d = envId ? i.getEnvDescriptor(envId) : undefined;
  if (!d) return { ok: false, message: `找不到执行设备 '${envId ?? ""}'。` };
  if (!d.online) {
    const isSender = Boolean(i.sourceDeviceId && envId === i.sourceDeviceId && !i.requestedEnvId);
    return { ok: false, message: isSender ? `当前设备 '${d.name}' (${envId}) 执行通道离线；如需在主机执行请显式指定 env_id。` : `目标设备 '${d.name}' (${envId}) 当前离线。` };
  }
  if (d.executionKind === "native-device" || P.isWatchOsPlatform(d.platform)) {
    return { ok: false, message: `设备 '${d.name}' 是 ${P.mobileDeviceLabel(d.platform)}，不支持电脑本机操作。` };
  }
  return compact({ ok: true as const, envId: d.id, descriptor: d, routedToHubFallback: routed ? true : undefined });
}

export function verifyChatReadTargetEnv(i: {
  operation?: "bash" | "read" | "write" | "edit";
  explicitTarget?: string; envTargetId?: string; sourceId?: string; currentText?: string;
  priorUserTurns?: readonly PriorUserDeviceTurn[]; envs: readonly P.EnvNodeDescriptor[];
  localEnvId: string; isLocalEnv: (id: string) => boolean; hasLocalEnv: boolean; environment?: string;
}): { ok: true } | Err {
  const ctxEnv = !i.explicitTarget && i.envTargetId
    ? resolveNamedOrContextualEnv({ currentText: i.currentText, priorUserTurns: i.priorUserTurns, envs: i.envs, proposedEnvId: i.envTargetId })?.envId : undefined;
  const nativeSrc = Boolean(i.sourceId && i.envs.find((e) => e.id === i.sourceId)?.executionKind === "native-device");
  const phoneTarget = !i.explicitTarget && !ctxEnv && nativeSrc
    ? resolvePriorContextualComputerId({ currentText: i.currentText, priorUserTurns: i.priorUserTurns, envs: i.envs }) : undefined;
  const target = i.explicitTarget || ctxEnv
    || (nativeSrc ? phoneTarget : i.sourceId && i.isLocalEnv(i.sourceId) && !i.hasLocalEnv ? undefined : i.sourceId);
  const exp = target && i.isLocalEnv(target) ? "node:local" : target ? `pi-env:${target}` : undefined;
  if (!target || i.environment === exp) return { ok: true };
  if (i.operation === "bash") return {
    ok: false, code: "command_device_mismatch", guidance: "source_free_compute",
    message: "当前命令环境与目标设备不一致，命令未执行。若只需对已有数据计算，可在 kulo_batch_read 中指定 sources:[] 使用无数据源的 JavaScript 沙箱。需要设备操作时，请先核对目标和可用权限。",
  };
  return {
    ok: false, code: "read_device_mismatch", guidance: "verify_device_and_directory",
    message: i.operation === "write" || i.operation === "edit"
      ? "当前环境与目标设备不一致，未修改文件。请核对目标设备及目录权限。"
      : "当前环境与目标设备不一致，未读取文件。请核对目标设备及目录权限。",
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
  getEnvDescriptor: EnvLookup; pickDefaultEnvId: () => string; targetCwd?: string; mainWorkspaceDir: string;
  topicTargetDeviceId?: string; activeSettings: boolean; hubTrustMode: P.ExecutionTrustMode;
}): { candidateEnv: P.EnvNodeDescriptor; activeEnvId?: string; cwd: string; resolveLazy: (latestTrustMode: P.ExecutionTrustMode) => { envId: string; cwd: string } } | undefined {
  const usable = (d: P.EnvNodeDescriptor | undefined, mode = i.hubTrustMode) =>
    isOrchestratorComputerEnvUsable(d, { hubTrustMode: mode, activeSettings: i.activeSettings, isLocal: Boolean(d && i.isLocalEnv(d.id)) });
  const onlineCount = (list: readonly P.EnvNodeDescriptor[]) => list.filter(isOnlineComputer).length;
  const topicDesc = () => (!i.activeSettings && i.topicTargetDeviceId ? i.getEnvDescriptor(i.topicTargetDeviceId) : undefined);
  const cwdOf = (resolvedEnvId: string | undefined, envRootDir: string | undefined, onlineComputerCount: number) =>
    resolveOrchestratorDefaultCwd({
      targetCwd: i.targetCwd, mainWorkspaceDir: i.mainWorkspaceDir, localEnvId: i.localEnvId,
      resolvedEnvId, envRootDir, topicTargetDeviceId: i.topicTargetDeviceId, activeSettings: i.activeSettings, onlineComputerCount,
    });
  const envs = i.listEnvs(), usableEnvs = envs.filter((e) => usable(e));
  if (!usableEnvs.length) return undefined;
  const exp = topicDesc(), candidateEnv = exp && usable(exp) ? exp : usableEnvs[0]!;
  let defaultId: string | undefined;
  try { defaultId = i.pickDefaultEnvId(); } catch { defaultId = undefined; }
  const defDesc = defaultId ? i.getEnvDescriptor(defaultId) : undefined;
  const active = defaultId === undefined ? undefined
    : exp?.online && usable(exp) ? exp : defDesc?.online && usable(defDesc) ? defDesc : usableEnvs.find((e) => e.online);
  const eff = active ?? candidateEnv;
  return {
    candidateEnv, activeEnvId: active?.id, cwd: cwdOf(eff.id, eff.rootDir, onlineCount(envs)),
    resolveLazy: (latestMode) => {
      const latest = topicDesc();
      const envId = latest?.online && usable(latest, latestMode) ? latest.id : i.pickDefaultEnvId();
      return { envId, cwd: cwdOf(envId, i.getEnvDescriptor(envId)?.rootDir, onlineCount(i.listEnvs())) };
    },
  };
}
