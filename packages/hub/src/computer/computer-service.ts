import * as P from "@kulo/protocol";
import { compact, isRecord } from "../core/validation.js";
import {
  defaultSurfaceName, sanitizeSurfaceName,
  type ComputerSurfaceRecord, type ComputerSurfaceRegistry,
} from "./computer-surfaces.js";
import {
  isCapableComputer, isComputerEnv, resolveComputerTarget,
  type ComputerTargetSource, type ComputerTargetSurfaceHint,
} from "./computer-target.js";

export class ComputerServiceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ComputerServiceError";
  }
}

export interface ComputerExecutionContext {
  scope: "main" | "worker";
  topicId: string;
  conversationId?: number;
  ticketId?: string;
  runEpoch?: number;
  /** Worker default device (`ticket.envId`); ignored as computer default for main brain. */
  workerDefaultEnvId?: string;
  source?: ComputerTargetSource;
  readOnly?: boolean;
  workerFrozenMode?: P.ExecutionTrustMode;
  actorId: string;
  signal?: AbortSignal;
  assertActive?: () => Promise<void>;
  supportsImages?: boolean;
}

export interface ComputerServiceDeps {
  registry: ComputerSurfaceRegistry;
  isEnabled(tool: P.ComputerUseTool): boolean;
  listEnvs(): readonly P.EnvNodeDescriptor[];
  getEnvDescriptor(envId: string): P.EnvNodeDescriptor | undefined;
  localEnvId: string;
  getHubTrustMode(): P.ExecutionTrustMode;
  getTopicTargetDeviceId(topicId: string): Promise<string | undefined>;
  requestComputerUse(envId: string, req: P.ComputerUseRequest, signal?: AbortSignal): Promise<P.ComputerUseResult>;
  markTicketDeviceStateTouched(ticketId: string, runEpoch?: number): Promise<void>;
  redact(text: string): string;
}

const RESTRICTED_DESKTOP_APPS = new Set([
  "messages", "com.apple.mobilesms", "com.apple.ichat", "信息", "消息",
  "mail", "com.apple.mail", "邮件",
]);
const DEVICES_PROBE_TIMEOUT_MS = 2_500;

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isRestrictedDesktopApp = (app?: string) => Boolean(app && RESTRICTED_DESKTOP_APPS.has(app.trim().toLowerCase()));

function toSurfaceHint(s: ComputerSurfaceRecord | undefined): ComputerTargetSurfaceHint | undefined {
  if (!s || s.state === "closed") return undefined;
  return compact({ id: s.id, name: s.name, tool: s.tool, envId: s.envId, mode: s.mode });
}

function extractUrlAndTitle(res: P.ComputerUseResult): { url?: string; title?: string; permissionRequired?: "accessibility" | "screen" } {
  const data = isRecord(res.data) ? res.data : undefined;
  const url = optStr(res.url) ?? optStr(data?.url);
  const title = optStr(res.title) ?? optStr(data?.title);
  const rawPerm = data?.permissionRequired;
  const permissionRequired: "accessibility" | "screen" | undefined =
    rawPerm === "accessibility" || rawPerm === "screen" ? rawPerm : undefined;
  return {
    ...(url !== undefined ? { url } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(permissionRequired !== undefined ? { permissionRequired } : {}),
  };
}

function extractScreenLocked(env: P.EnvNodeDescriptor, probeData?: unknown): boolean | undefined {
  if (isRecord(probeData) && typeof probeData.screenLocked === "boolean") return probeData.screenLocked;
  const raw = env as unknown as Record<string, unknown>;
  return typeof raw.screenLocked === "boolean" ? raw.screenLocked : undefined;
}

async function probeStatusBounded(
  fn: (signal: AbortSignal) => Promise<P.ComputerUseResult>,
  parentSignal?: AbortSignal,
): Promise<P.ComputerUseResult | undefined> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DEVICES_PROBE_TIMEOUT_MS);
  timer.unref?.();
  const onParent = () => ac.abort();
  parentSignal?.addEventListener("abort", onParent, { once: true });
  try {
    return await fn(ac.signal);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParent);
  }
}

/** Unified Hub execution service for `kulo_browser` & `kulo_desktop` across Main Brain, Workers, and built-in Pi tools. */
export class ComputerService {
  constructor(private readonly d: ComputerServiceDeps) {}

  #effectiveMode(env: P.EnvNodeDescriptor, workerFrozenMode?: P.ExecutionTrustMode): P.ExecutionTrustMode {
    const hubMode = this.d.getHubTrustMode();
    return P.resolveEffectiveExecutionMode({
      hubTrustMode: P.stricterExecutionTrustMode(hubMode, workerFrozenMode),
      descriptor: env,
      isLocal: env.id === this.d.localEnvId,
    });
  }

  async inspectDevices(tool: P.ComputerUseTool, ctx: ComputerExecutionContext): Promise<Record<string, unknown>> {
    const envs = this.d.listEnvs();
    const topicTargetDeviceId = await this.d.getTopicTargetDeviceId(ctx.topicId);
    const hubEnv = this.d.getEnvDescriptor(this.d.localEnvId);
    const browserOn = this.d.isEnabled("browser");
    const desktopOn = this.d.isEnabled("desktop");

    const computers = envs.filter(isComputerEnv);
    const onlineComputers = computers.filter((e) => e.online);

    const probes = await Promise.all(onlineComputers.map(async (env) => {
      const mode = this.#effectiveMode(env, ctx.workerFrozenMode);
      const hasBrowser = browserOn && env.capabilities.includes("agent-browser");
      const hasDesktop = desktopOn && env.capabilities.includes("agent-desktop");
      const browserRes = hasBrowser
        ? await probeStatusBounded((sig) => this.d.requestComputerUse(env.id, { tool: "browser", action: "status", executionMode: mode }, sig), ctx.signal)
        : undefined;
      const desktopRes = hasDesktop && tool === "desktop"
        ? await probeStatusBounded((sig) => this.d.requestComputerUse(env.id, { tool: "desktop", action: "status", executionMode: mode }, sig), ctx.signal)
        : undefined;
      const bData = isRecord(browserRes?.data) ? browserRes!.data : undefined;
      const dData = isRecord(desktopRes?.data) ? desktopRes!.data : undefined;
      const liveStatus: P.ComputerLiveStatus | undefined = browserRes?.liveStatus
        ?? (isRecord(bData?.liveStatus) ? (bData!.liveStatus as unknown as P.ComputerLiveStatus) : undefined);
      const liveState: P.ComputerLiveState | "unavailable" = !hasBrowser
        ? "unavailable"
        : mode !== "trusted"
          ? "requires_trusted_mode"
          : liveStatus?.state
            ?? (P.hasBrowserLiveCapability(env.capabilities) ? "remote_debugging_disabled" : "unsupported_browser");
      return compact({
        id: env.id,
        name: this.d.redact(env.name),
        platform: env.platform,
        online: true,
        local: env.id === this.d.localEnvId,
        executionMode: mode,
        screenLocked: extractScreenLocked(env, dData ?? bData),
        browser: compact({
          managed: hasBrowser,
          live: compact({
            supported: hasBrowser && P.hasBrowserLiveCapability(env.capabilities),
            state: liveState,
            browser: liveStatus?.browser,
            port: liveStatus?.port,
            detail: liveStatus?.detail ? this.d.redact(liveStatus.detail) : undefined,
          }),
        }),
        desktop: {
          state: hasDesktop ? (desktopRes?.ok === false ? "unavailable" : "ready") : "unavailable",
        },
      });
    }));

    const offlineComputers = computers.filter((e) => !e.online).map((e) => ({
      id: e.id, name: this.d.redact(e.name), platform: e.platform, online: false, local: e.id === this.d.localEnvId,
    }));

    const defaultTarget = resolveComputerTarget({
      tool,
      topicTargetDeviceId,
      workerDefaultEnvId: ctx.workerDefaultEnvId,
      source: ctx.source,
      envs,
      localEnvId: this.d.localEnvId,
      recentlyUsedEnvIds: this.d.registry.recentlyUsedEnvIds(ctx.topicId),
    });

    const surfaces = this.d.registry.list(ctx.topicId).map((s) => {
      const view = this.d.registry.listViews(ctx.topicId).find((v) => v.id === s.id);
      return compact({
        ...view,
        viewedByUser: s.viewerCount > 0,
      });
    });

    return compact({
      ok: true,
      tool,
      action: "devices",
      enabled: { browser: browserOn, desktop: desktopOn },
      sender: ctx.source ? compact({ deviceId: ctx.source.deviceId, name: ctx.source.name ? this.d.redact(ctx.source.name) : undefined, kind: ctx.source.kind }) : null,
      hub: hubEnv ? { id: hubEnv.id, name: this.d.redact(hubEnv.name), online: Boolean(hubEnv.online) } : { id: this.d.localEnvId, online: false },
      topicTargetDeviceId,
      defaultDevice: defaultTarget.ok
        ? { id: defaultTarget.envId, name: this.d.redact(defaultTarget.descriptor.name), via: defaultTarget.via }
        : { error: defaultTarget.code, message: defaultTarget.message },
      devices: [...probes, ...offlineComputers],
      surfaces,
    });
  }

  async execute(
    tool: P.ComputerUseTool,
    rawArgs: Record<string, unknown>,
    ctx: ComputerExecutionContext,
  ): Promise<unknown> {
    const args = P.normalizeComputerToolArgs(tool, rawArgs);
    const action = optStr(args.action);
    if (!action) throw new ComputerServiceError("invalid_arguments", "缺少有效的 action 参数。");
    if (action === "eval" || action === "evaluate") {
      throw new ComputerServiceError("invalid_arguments", "不支持任意脚本执行（eval/evaluate）。");
    }
    if (tool === "desktop" && (action === "permissions" || action === "permission-guide")) {
      throw new ComputerServiceError("capability_forbidden", "系统权限须由用户在设置中检查和授权。");
    }

    if (action === "devices") {
      await ctx.assertActive?.();
      return this.inspectDevices(tool, ctx);
    }

    if (!this.d.isEnabled(tool)) {
      throw new ComputerServiceError(
        "capability_disabled",
        `${tool === "browser" ? "浏览器" : "桌面"}操控已关闭，请在「工具与技能 → 电脑操控」中开启。`,
      );
    }

    await ctx.assertActive?.();
    ctx.signal?.throwIfAborted();

    const requestedDevice = optStr(args.device);
    const explicitSession = optStr(args.session);
    const rawMode = tool === "browser" ? optStr(args.mode) : undefined;
    if (rawMode !== undefined && rawMode !== "managed" && rawMode !== "live") {
      throw new ComputerServiceError("invalid_arguments", "mode 仅支持 managed 或 live。");
    }
    const explicitMode = rawMode as P.BrowserSurfaceMode | undefined;
    const rawName = defaultSurfaceName({
      tool, mode: explicitMode, scope: ctx.scope, ticketId: ctx.ticketId, explicitSession,
    });
    const surfaceName = sanitizeSurfaceName(rawName);
    const existingSurface = this.d.registry.getByName(ctx.topicId, tool, surfaceName);
    const effectiveMode: P.BrowserSurfaceMode | undefined =
      tool === "browser" ? (explicitMode ?? existingSurface?.mode ?? "managed") : undefined;

    if (action === "request_user") {
      const reason = optStr(args.reason);
      if (!reason) throw new ComputerServiceError("invalid_arguments", "request_user 需要提供 reason 说明请用户完成的操作。");
      let surface = existingSurface ?? (!explicitSession ? this.d.registry.latestForTool(ctx.topicId, tool) : undefined);
      if (!surface) {
        const target = resolveComputerTarget({
          tool, requestedDevice, explicitMode, mode: effectiveMode,
          topicTargetDeviceId: await this.d.getTopicTargetDeviceId(ctx.topicId),
          workerDefaultEnvId: ctx.workerDefaultEnvId,
          source: ctx.source, envs: this.d.listEnvs(), localEnvId: this.d.localEnvId,
          recentlyUsedEnvIds: this.d.registry.recentlyUsedEnvIds(ctx.topicId),
        });
        if (!target.ok) {
          return { ok: false, tool, action, error: { code: target.code, message: target.message }, ...(target.candidates ? { candidates: target.candidates } : {}) };
        }
        const created = await this.d.registry.resolveOrCreate({
          topicId: ctx.topicId, tool, name: surfaceName, envId: target.envId,
          mode: effectiveMode,
          ownerTicketId: ctx.scope === "worker" && !explicitSession ? ctx.ticketId : undefined,
          conversationId: ctx.conversationId,
          app: tool === "desktop" ? optStr(args.app) : undefined,
        });
        if (!created.ok) return { ok: false, tool, action, error: { code: created.code, message: created.message }, surfaces: created.surfaces };
        surface = created.surface;
        this.d.registry.touch(surface.id, { state: "ready" });
      }
      const cleanReason = this.d.redact(reason).slice(0, 400);
      this.d.registry.requestUser(surface.id, {
        reason: cleanReason,
        requestedBy: compact({ scope: ctx.scope, ticketId: ctx.ticketId }),
      });
      const devName = this.d.getEnvDescriptor(surface.envId)?.name ?? surface.envId;
      return compact({
        ok: true, tool, action: "request_user",
        surfaceId: surface.id, surfaceName: surface.name, envId: surface.envId, deviceName: this.d.redact(devName),
        reason: cleanReason,
        message: "已在实时预览中提示用户完成操作；用户可在预览中直接操作并点击「完成」继续。",
      });
    }

    if (action === "close") {
      if (!existingSurface) {
        return { ok: true, tool, action: "close", surfaceName, alreadyClosed: true };
      }
      const detached = existingSurface.mode === "live";
      await this.d.registry.close(existingSurface.id, { topicId: ctx.topicId, sendEnvClose: true });
      return compact({
        ok: true, tool, action: "close", surfaceId: existingSurface.id, surfaceName: existingSurface.name,
        envId: existingSurface.envId, mode: existingSurface.mode, detached: detached || undefined,
      });
    }

    const normalizedSteps = tool === "browser" && action === "batch" && Array.isArray(args.steps)
      ? args.steps.map((s) => (isRecord(s) ? P.normalizeBrowserBatchStep(s) : s))
      : undefined;
    if (ctx.readOnly && !P.isReadOnlyComputerAction(tool, action, { tab_op: optStr(args.tab_op), steps: normalizedSteps as P.BrowserBatchStep[] | undefined })) {
      throw new ComputerServiceError("capability_readonly", `当前角色只读，禁止修改${tool === "browser" ? "浏览器" : "桌面"}状态。`);
    }

    const topicTargetDeviceId = await this.d.getTopicTargetDeviceId(ctx.topicId);
    const target = resolveComputerTarget({
      tool, requestedDevice, explicitMode, mode: effectiveMode,
      existingSurface: toSurfaceHint(existingSurface),
      topicTargetDeviceId, workerDefaultEnvId: ctx.workerDefaultEnvId,
      source: ctx.source, envs: this.d.listEnvs(), localEnvId: this.d.localEnvId,
      recentlyUsedEnvIds: this.d.registry.recentlyUsedEnvIds(ctx.topicId),
    });
    if (!target.ok) {
      return compact({
        ok: false, tool, action,
        error: { code: target.code, message: target.message },
        candidates: target.candidates,
      });
    }

    const effectiveTrust = this.#effectiveMode(target.descriptor, ctx.workerFrozenMode);

    // I6 trusted-mode boundary for live Chrome and restricted desktop apps (Messages / Mail).
    if (tool === "browser" && effectiveMode === "live" && effectiveTrust !== "trusted") {
      return {
        ok: false, tool, action, envId: target.envId, deviceName: this.d.redact(target.descriptor.name),
        error: { code: "REQUIRES_TRUSTED_MODE", message: "连接用户正在使用的真实 Chrome（mode='live'）需要开启受信任模式（trusted）。" },
        liveStatus: { state: "requires_trusted_mode" as const },
      };
    }
    if (tool === "desktop" && effectiveTrust !== "trusted" && isRestrictedDesktopApp(optStr(args.app))) {
      return {
        ok: false, tool, action, envId: target.envId, deviceName: this.d.redact(target.descriptor.name),
        error: { code: "REQUIRES_TRUSTED_MODE", message: "沙箱模式下禁止桌面操控信息（Messages）和邮件（Mail），需要开启受信任模式（trusted）。" },
      };
    }

    if (action === "status") {
      const req: P.ComputerUseRequest = { tool, action: "status", executionMode: effectiveTrust };
      const res = await this.d.requestComputerUse(target.envId, req, ctx.signal);
      return compact({
        envId: target.envId, deviceName: this.d.redact(target.descriptor.name),
        ...res,
        targetNotice: res.targetNotice ?? target.targetNotice,
        overrodeTopicTarget: target.overrodeTopicTarget,
        surfaces: this.d.registry.listViews(ctx.topicId),
      });
    }

    // Handle surface switch (cross-device or mode change on same name) before opening the new surface.
    let switchedFrom: { envId: string; mode?: P.BrowserSurfaceMode } | undefined;
    if (target.switchFromSurface) {
      switchedFrom = compact({ envId: target.switchFromSurface.envId, mode: target.switchFromSurface.mode });
      await this.d.registry.close(target.switchFromSurface.id, { sendEnvClose: true });
    }

    const browserProfile: P.BrowserProfileMode | undefined =
      tool === "browser" ? (effectiveMode === "live" ? "user" : effectiveTrust === "trusted" ? "persistent" : "ephemeral") : undefined;

    const resolved = await this.d.registry.resolveOrCreate({
      topicId: ctx.topicId,
      tool,
      name: surfaceName,
      envId: target.envId,
      mode: effectiveMode,
      profile: browserProfile,
      ownerTicketId: ctx.scope === "worker" && !explicitSession ? ctx.ticketId : undefined,
      conversationId: ctx.conversationId,
      app: tool === "desktop" ? optStr(args.app) : undefined,
    });
    if (!resolved.ok) {
      return { ok: false, tool, action, envId: target.envId, error: { code: resolved.code, message: resolved.message }, surfaces: resolved.surfaces };
    }

    const { surface, created, evicted } = resolved;
    const wasError = surface.state === "error";
    const otherActorSinceLastCall = surface.lastActor && surface.lastActor.id !== ctx.actorId
      && (!surface.lastAgentCallAt || surface.lastActor.at >= surface.lastAgentCallAt)
      ? { ...surface.lastActor }
      : undefined;

    const buildArgs = tool === "browser" && action === "open" && effectiveMode === "live" && args.mode === undefined
      ? { ...args, mode: "live" }
      : args;
    const req = P.buildComputerUseRequest(tool, buildArgs, {
      sessionId: surface.sessionId,
      profile: browserProfile,
      executionMode: effectiveTrust,
    });
    if (!req) {
      if (created) await this.d.registry.close(surface.id, { sendEnvClose: false });
      throw new ComputerServiceError("invalid_arguments", `${tool === "browser" ? "浏览器" : "桌面"}操作参数无效。`);
    }
    if (req.tool === "browser" && req.action === "batch") {
      const refIssue = P.browserBatchRefError(req.steps);
      if (refIssue) {
        if (created) await this.d.registry.close(surface.id, { sendEnvClose: false });
        throw new ComputerServiceError("invalid_arguments", refIssue);
      }
    }

    // Preserve restart-gate protection: mark ticket deviceStateTouched on first mutating worker call.
    if (ctx.scope === "worker" && ctx.ticketId && !P.isReadOnlyComputerRequest(req)) {
      await this.d.markTicketDeviceStateTouched(ctx.ticketId, ctx.runEpoch);
    }

    // Attach live Chrome first without opening a new tab when the initial call on a live surface is not `open`.
    if (tool === "browser" && effectiveMode === "live" && action !== "open" && (created || wasError)) {
      const attachReq: P.ComputerUseRequest = {
        tool: "browser", action: "open", sessionId: surface.sessionId,
        mode: "live", profile: "user", executionMode: effectiveTrust,
      };
      const attachRes = await this.d.requestComputerUse(target.envId, attachReq, ctx.signal);
      await ctx.assertActive?.();
      if (!attachRes.ok) {
        if (created) await this.d.registry.close(surface.id, { sendEnvClose: false });
        return compact({
          envId: target.envId,
          deviceName: this.d.redact(target.descriptor.name),
          ...attachRes,
          targetNotice: attachRes.targetNotice ?? target.targetNotice,
          overrodeTopicTarget: target.overrodeTopicTarget,
          switchedFrom,
        });
      }
      const attachMeta = extractUrlAndTitle(attachRes);
      this.d.registry.touch(surface.id, compact({ state: "ready" as const, url: attachMeta.url, title: attachMeta.title }), { silentActivity: true });
    }

    const callAt = Date.now();
    const hubUserActivity = this.d.registry.consumeUserActivity(surface.id);
    const res = await this.d.requestComputerUse(target.envId, req, ctx.signal);
    await ctx.assertActive?.();

    const meta = extractUrlAndTitle(res);
    const appName = tool === "desktop" ? optStr(args.app) : undefined;
    if (created && !res.ok && tool === "browser") {
      await this.d.registry.close(surface.id, { sendEnvClose: false });
    } else if (created && !res.ok && tool === "desktop" && !meta.permissionRequired) {
      await this.d.registry.close(surface.id, { sendEnvClose: false });
    } else {
      this.d.registry.touch(surface.id, compact({
        state: res.ok ? ("ready" as const) : (surface.state === "opening" ? ("error" as const) : undefined),
        url: meta.url,
        title: meta.title,
        app: appName,
        permissionRequired: meta.permissionRequired ?? (res.ok && tool === "desktop" ? null : undefined),
        lastActor: { kind: "agent" as const, id: ctx.actorId, at: callAt },
        agentCall: { actorId: ctx.actorId, at: callAt },
        conversationId: ctx.conversationId,
      }));
    }

    // Compat with older Env releases that returned REF_NOT_AUTHORIZED.
    const normalizedRes: P.ComputerUseResult = !res.ok && res.error?.code === "REF_NOT_AUTHORIZED"
      ? {
          ...res,
          data: { steps: [], observationRequired: true },
          observationRequired: true,
          error: { code: "REF_NOT_AUTHORIZED", message: "No steps ran. Take a fresh snapshot and use the new refs." },
        }
      : res;

    const imageBlock = normalizedRes.ok && normalizedRes.image && ctx.supportsImages !== false
      ? { type: "image" as const, mimeType: normalizedRes.image.mimeType, data: normalizedRes.image.data }
      : undefined;
    const validImageBlock = imageBlock && P.isKuloMcpImageBlock(imageBlock) ? imageBlock : undefined;

    const { image: _omittedImage, ...restRes } = normalizedRes;
    const mergedUserActivity = hubUserActivity && normalizedRes.userActivity
      ? {
          since: Math.min(hubUserActivity.since, normalizedRes.userActivity.since),
          inputs: hubUserActivity.inputs + normalizedRes.userActivity.inputs,
          lastAt: Math.max(hubUserActivity.lastAt, normalizedRes.userActivity.lastAt),
        }
      : (normalizedRes.userActivity ?? hubUserActivity);
    const payload = compact({
      envId: target.envId,
      deviceName: this.d.redact(target.descriptor.name),
      surfaceId: surface.id,
      surfaceName: surface.name,
      mode: tool === "browser" ? surface.mode : undefined,
      ...(validImageBlock ? restRes : normalizedRes),
      userActivity: mergedUserActivity,
      targetNotice: normalizedRes.targetNotice ?? target.targetNotice,
      overrodeTopicTarget: target.overrodeTopicTarget,
      switchedFrom,
      otherActorSinceLastCall: otherActorSinceLastCall ?? normalizedRes.otherActorSinceLastCall,
      evicted: evicted?.length ? evicted : normalizedRes.evicted,
      sessionReset: normalizedRes.sessionReset || (wasError && normalizedRes.ok ? true : undefined),
    });

    if (validImageBlock) {
      return {
        __kuloMcpContent: "multimodal-v1" as const,
        data: payload,
        images: [validImageBlock],
      } satisfies P.KuloMcpMultimodalResult;
    }
    return payload;
  }

  /** Helper for callers (e.g. `resolveMainBrainMcpTools`) to check if ANY online computer supports a tool. */
  hasAnyOnlineCapableComputer(tool: P.ComputerUseTool): boolean {
    if (!this.d.isEnabled(tool)) return false;
    return this.d.listEnvs().some((e) => isCapableComputer(e, tool));
  }
}
