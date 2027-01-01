import * as P from "@kulo/protocol";
import { compact } from "../core/validation.js";

export interface ComputerTargetSource {
  deviceId?: string;
  name?: string;
  kind?: P.DeviceClientKind;
}

export interface ComputerTargetSurfaceHint {
  id: string;
  name: string;
  tool: P.ComputerUseTool;
  envId: string;
  mode?: P.BrowserSurfaceMode;
}

export interface ComputerTargetCandidate {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  local: boolean;
  capabilities: string[];
}

export interface ResolveComputerTargetInput {
  tool: P.ComputerUseTool;
  requestedDevice?: string;
  mode?: P.BrowserSurfaceMode;
  explicitMode?: P.BrowserSurfaceMode;
  existingSurface?: ComputerTargetSurfaceHint;
  topicTargetDeviceId?: string;
  workerDefaultEnvId?: string;
  source?: ComputerTargetSource;
  envs: readonly P.EnvNodeDescriptor[];
  localEnvId: string;
  recentlyUsedEnvIds?: readonly string[];
}

export type ResolveComputerTargetVia =
  | "explicit"
  | "surface"
  | "worker"
  | "topic"
  | "sender"
  | "hub"
  | "fallback";

export type ResolveComputerTargetErrorCode =
  | "DEVICE_NOT_FOUND"
  | "DEVICE_AMBIGUOUS"
  | "DEVICE_OFFLINE"
  | "CAPABILITY_UNAVAILABLE"
  | "LIVE_TARGET_REQUIRED"
  | "NO_AVAILABLE_DEVICE";

export type ResolveComputerTargetResult =
  | {
      ok: true;
      envId: string;
      descriptor: P.EnvNodeDescriptor;
      via: ResolveComputerTargetVia;
      overrodeTopicTarget?: boolean;
      switchFromSurface?: ComputerTargetSurfaceHint;
      targetNotice?: string;
    }
  | {
      ok: false;
      code: ResolveComputerTargetErrorCode;
      message: string;
      candidates?: ComputerTargetCandidate[];
    };

const requiredCapability = (tool: P.ComputerUseTool) => (tool === "browser" ? "agent-browser" : "agent-desktop");
const toolLabel = (tool: P.ComputerUseTool) => (tool === "browser" ? "浏览器" : "桌面");

export const isComputerEnv = (env: P.EnvNodeDescriptor | undefined): boolean =>
  Boolean(env && env.executionKind !== "native-device" && !P.isWatchOsPlatform(env.platform));

export const isCapableComputer = (env: P.EnvNodeDescriptor | undefined, tool: P.ComputerUseTool): boolean =>
  Boolean(env && isComputerEnv(env) && env.online && env.capabilities.includes(requiredCapability(tool)));

const toCandidate = (env: P.EnvNodeDescriptor, localEnvId: string): ComputerTargetCandidate => ({
  id: env.id,
  name: env.name,
  platform: env.platform,
  online: Boolean(env.online),
  local: env.id === localEnvId,
  capabilities: [...env.capabilities],
});

const normText = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/[\s_-]+/g, "");

export type DeviceMatchOutcome =
  | { kind: "matched"; env: P.EnvNodeDescriptor }
  | { kind: "ambiguous"; matches: P.EnvNodeDescriptor[] }
  | { kind: "none" };

/** Matches a requested device query by exact ID, exact name, or normalized prefix/substring among computers. */
export function matchComputerDevice(query: string, envs: readonly P.EnvNodeDescriptor[]): DeviceMatchOutcome {
  const raw = query.trim();
  if (!raw) return { kind: "none" };
  const lower = raw.toLowerCase();
  const exactId = envs.find((e) => e.id === raw) ?? envs.find((e) => e.id.toLowerCase() === lower);
  if (exactId) return { kind: "matched", env: exactId };

  const computers = envs.filter(isComputerEnv);
  const pool = computers.length ? computers : envs;

  const exactName = pool.filter((e) => e.name.trim().toLowerCase() === lower);
  if (exactName.length === 1) return { kind: "matched", env: exactName[0]! };
  if (exactName.length > 1) return { kind: "ambiguous", matches: exactName };

  const qNorm = normText(raw);
  if (!qNorm) return { kind: "none" };

  const normExact = pool.filter((e) => normText(e.name) === qNorm || normText(e.id) === qNorm);
  if (normExact.length === 1) return { kind: "matched", env: normExact[0]! };
  if (normExact.length > 1) return { kind: "ambiguous", matches: normExact };

  const prefix = pool.filter((e) => normText(e.name).startsWith(qNorm) || e.id.toLowerCase().startsWith(lower));
  if (prefix.length === 1) return { kind: "matched", env: prefix[0]! };
  if (prefix.length > 1) {
    const onlinePrefix = prefix.filter((e) => e.online);
    if (onlinePrefix.length === 1) return { kind: "matched", env: onlinePrefix[0]! };
    return { kind: "ambiguous", matches: prefix };
  }

  const contains = pool.filter((e) => normText(e.name).includes(qNorm) || e.id.toLowerCase().includes(lower));
  if (contains.length === 1) return { kind: "matched", env: contains[0]! };
  if (contains.length > 1) {
    const onlineContains = contains.filter((e) => e.online);
    if (onlineContains.length === 1) return { kind: "matched", env: onlineContains[0]! };
    return { kind: "ambiguous", matches: contains };
  }

  return { kind: "none" };
}

function sortFallbackCandidates(
  envs: readonly P.EnvNodeDescriptor[],
  localEnvId: string,
  recentlyUsedEnvIds?: readonly string[],
): P.EnvNodeDescriptor[] {
  const recency = new Map<string, number>();
  (recentlyUsedEnvIds ?? []).forEach((id, idx) => {
    if (!recency.has(id)) recency.set(id, idx);
  });
  return [...envs].sort((a, b) => {
    const ra = recency.get(a.id);
    const rb = recency.get(b.id);
    if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    if (a.id === localEnvId && b.id !== localEnvId) return -1;
    if (b.id === localEnvId && a.id !== localEnvId) return 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Pure target resolution for `kulo_browser` & `kulo_desktop` (Redesign Plan §4.2 Steps 0–6).
 * Zero Harness or Env I/O; deterministic given the snapshot of devices and surfaces.
 */
export function resolveComputerTarget(input: ResolveComputerTargetInput): ResolveComputerTargetResult {
  const {
    tool, requestedDevice, explicitMode, existingSurface, topicTargetDeviceId,
    workerDefaultEnvId, source, envs, localEnvId, recentlyUsedEnvIds,
  } = input;
  const effectiveMode: P.BrowserSurfaceMode | undefined =
    tool === "browser" ? (explicitMode ?? input.mode ?? existingSurface?.mode ?? "managed") : undefined;
  const isLive = tool === "browser" && effectiveMode === "live";
  const byId = (id?: string) => (id ? envs.find((e) => e.id === id) : undefined);
  const capableComputers = envs.filter((e) => isCapableComputer(e, tool));
  const allComputers = envs.filter(isComputerEnv);
  const capableCandidates = capableComputers.map((e) => toCandidate(e, localEnvId));
  const allCandidates = allComputers.map((e) => toCandidate(e, localEnvId));
  const cap = requiredCapability(tool);
  const label = toolLabel(tool);

  // Step 0: Explicit `device` parameter always takes precedence.
  const reqQuery = requestedDevice?.trim();
  if (reqQuery) {
    const matched = matchComputerDevice(reqQuery, envs);
    if (matched.kind === "none") {
      return {
        ok: false, code: "DEVICE_NOT_FOUND",
        message: `未找到名为「${reqQuery}」的设备。请从可用电脑中选择，或调用 action='devices' 查看列表。`,
        candidates: capableCandidates.length ? capableCandidates : allCandidates,
      };
    }
    if (matched.kind === "ambiguous") {
      return {
        ok: false, code: "DEVICE_AMBIGUOUS",
        message: `设备名称「${reqQuery}」匹配到多台设备，请使用准确的设备名称或 ID。`,
        candidates: matched.matches.map((e) => toCandidate(e, localEnvId)),
      };
    }
    const env = matched.env;
    if (!isComputerEnv(env)) {
      return {
        ok: false, code: "CAPABILITY_UNAVAILABLE",
        message: `设备「${env.name}」不是电脑设备，不支持${label}操控。`,
        candidates: capableCandidates,
      };
    }
    if (!env.online) {
      return {
        ok: false, code: "DEVICE_OFFLINE",
        message: `目标电脑「${env.name}」(${env.id}) 当前离线，无法执行${label}操作。`,
        candidates: capableCandidates,
      };
    }
    if (!env.capabilities.includes(cap)) {
      return {
        ok: false, code: "CAPABILITY_UNAVAILABLE",
        message: `目标电脑「${env.name}」(${env.id}) 未启用${label}操控能力（缺少 ${cap}）。`,
        candidates: capableCandidates,
      };
    }
    const needsSwitch = Boolean(
      existingSurface && (
        existingSurface.envId !== env.id
        || (tool === "browser" && explicitMode && existingSurface.mode && existingSurface.mode !== explicitMode)
      ),
    );
    return compact({
      ok: true as const,
      envId: env.id,
      descriptor: env,
      via: "explicit" as const,
      overrodeTopicTarget: topicTargetDeviceId && topicTargetDeviceId !== env.id ? true : undefined,
      switchFromSurface: needsSwitch ? existingSurface : undefined,
    });
  }

  let pendingSwitch: ComputerTargetSurfaceHint | undefined;
  const notices: string[] = [];

  // Step 1: Same-name surface continuity (with cross-computer `live` switch exception).
  if (existingSurface) {
    const senderComputerId = source?.kind === "computer" ? source.deviceId : undefined;
    if (isLive && senderComputerId && senderComputerId !== existingSurface.envId) {
      const senderEnv = byId(senderComputerId);
      if (senderEnv && isCapableComputer(senderEnv, tool)) {
        const oldName = byId(existingSurface.envId)?.name ?? existingSurface.envId;
        return {
          ok: true,
          envId: senderEnv.id,
          descriptor: senderEnv,
          via: "sender",
          switchFromSurface: existingSurface,
          targetNotice: `已断开「${oldName}」上的真实浏览器连接，并切换到当前发信电脑「${senderEnv.name}」。`,
        };
      }
    }
    const surfEnv = byId(existingSurface.envId);
    const modeSwitch = Boolean(tool === "browser" && explicitMode && existingSurface.mode && explicitMode !== existingSurface.mode);
    if (surfEnv && isCapableComputer(surfEnv, tool)) {
      return compact({
        ok: true as const,
        envId: surfEnv.id,
        descriptor: surfEnv,
        via: "surface" as const,
        switchFromSurface: modeSwitch ? existingSurface : undefined,
      });
    }
    pendingSwitch = existingSurface;
    notices.push(`原${label}面所在设备「${surfEnv?.name ?? existingSurface.envId}」当前不可用`);
  }

  // Worker default device (when not explicitly overridden and no existing surface hit).
  if (workerDefaultEnvId) {
    const workerEnv = byId(workerDefaultEnvId);
    if (workerEnv && isCapableComputer(workerEnv, tool)) {
      return compact({
        ok: true as const,
        envId: workerEnv.id,
        descriptor: workerEnv,
        via: "worker" as const,
        switchFromSurface: pendingSwitch,
        targetNotice: notices.length ? `${notices.join("；")}，已切换到任务设备「${workerEnv.name}」。` : undefined,
      });
    }
    notices.push(`任务绑定设备「${workerEnv?.name ?? workerDefaultEnvId}」当前不可用`);
  }

  // Step 2: Topic explicitly bound device (`topic.targetDeviceId`).
  if (topicTargetDeviceId) {
    const topicEnv = byId(topicTargetDeviceId);
    if (topicEnv && isCapableComputer(topicEnv, tool)) {
      return compact({
        ok: true as const,
        envId: topicEnv.id,
        descriptor: topicEnv,
        via: "topic" as const,
        switchFromSurface: pendingSwitch,
        targetNotice: notices.length ? `${notices.join("；")}，已切换到会话指定设备「${topicEnv.name}」。` : undefined,
      });
    }
    if (topicEnv && isComputerEnv(topicEnv)) {
      notices.push(`会话指定设备「${topicEnv.name}」当前离线或未开启${label}操控`);
    }
  }

  // Step 3: Sender computer priority (Option A core).
  if (source?.kind === "computer" && source.deviceId) {
    const senderEnv = byId(source.deviceId);
    if (senderEnv && isCapableComputer(senderEnv, tool)) {
      return compact({
        ok: true as const,
        envId: senderEnv.id,
        descriptor: senderEnv,
        via: "sender" as const,
        switchFromSurface: pendingSwitch,
        targetNotice: notices.length ? `${notices.join("；")}，已切换到发信电脑「${senderEnv.name}」。` : undefined,
      });
    }
    notices.push(`发信电脑「${source.name || senderEnv?.name || source.deviceId}」当前离线或未开启${label}操控`);
  }

  // Step 4: Mobile / watch / unknown sender -> Hub (`localEnvId`), with `live` exception.
  if (isLive) {
    return {
      ok: false,
      code: "LIVE_TARGET_REQUIRED",
      message: "连接用户正在使用的真实浏览器（mode='live'）需要明确目标电脑；请通过 device 参数指定具体电脑，或先询问用户想操作哪台电脑。",
      candidates: capableCandidates.length ? capableCandidates : allCandidates,
    };
  }
  const hubEnv = byId(localEnvId);
  if (hubEnv && isCapableComputer(hubEnv, tool)) {
    return compact({
      ok: true as const,
      envId: hubEnv.id,
      descriptor: hubEnv,
      via: "hub" as const,
      switchFromSurface: pendingSwitch,
      targetNotice: notices.length ? `${notices.join("；")}，已自动降级到中枢本机「${hubEnv.name}」。` : undefined,
    });
  }
  if (hubEnv) notices.push(`中枢本机「${hubEnv.name}」当前不可用或未开启${label}操控`);

  // Step 5: Fallback to any online capable computer (recently used first).
  const ordered = sortFallbackCandidates(capableComputers, localEnvId, recentlyUsedEnvIds);
  if (ordered.length > 0) {
    const fallback = ordered[0]!;
    return compact({
      ok: true as const,
      envId: fallback.id,
      descriptor: fallback,
      via: "fallback" as const,
      switchFromSurface: pendingSwitch,
      targetNotice: notices.length
        ? `${notices.join("；")}，已自动降级到在线电脑「${fallback.name}」。`
        : `已自动选择在线电脑「${fallback.name}」。`,
    });
  }

  // Step 6: No available capable computer.
  return {
    ok: false,
    code: "NO_AVAILABLE_DEVICE",
    message: `当前没有在线且具备${label}操控能力的电脑。请确认设备已连接并在设置中启用${label}操控。`,
    candidates: allCandidates,
  };
}
