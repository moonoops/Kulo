import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import type { RemoteBridgeIngressClient } from "./ingress-client.js";
import type { PersonalBridgeManager } from "./personal-bridge.js";
import {
  DEFAULT_REMOTE_CAPABILITIES,
  type RemoteAgentDriver,
  type RemoteAgentProbeResult,
} from "./types.js";

export function createPersonalBridgeDriver(
  kind: P.PersonalExternalAgentKind,
  bridge: PersonalBridgeManager,
  ingress: RemoteBridgeIngressClient,
): RemoteAgentDriver {
  return {
    kind,
    plane: "hub",
    requiresPublicIngress: true,
    async probe(ctx): Promise<RemoteAgentProbeResult> {
      const status = ingress.getStatus();
      const snap = await bridge.getSnapshotView();
      const accountId = ctx.binding.bridgeAccountId?.trim() || `${kind}:default`;
      const acc = snap.accounts.find((a) => a.accountId === accountId && a.agentKind === kind);
      if (!acc || !acc.enabled || !acc.hasToken) {
        return {
          ok: false,
          authenticated: false,
          models: [],
          capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
          error: `尚未在 Personal Bridge 中配置或启用账号「${accountId}」。`,
        };
      }
      if (!status.publicMcpUrl) {
        return {
          ok: false,
          authenticated: true,
          models: [],
          capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
          error: "Personal Bridge 尚未配置公网 HTTPS 入口（Cloudflare Tunnel / 自有 VPS / Official Relay）。",
        };
      }
      return {
        ok: true,
        version: `personal-bridge-${status.mode}`,
        authenticated: true,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
      };
    },
    async start(ctx) {
      if (P.isPersonalBotReceiveOnlyKind(kind)) {
        throw new KuloHttpError(400, "bridge_receive_only", "该个人助理当前仅支持接收消息，暂不支持从 Kulo 派发任务。");
      }
      const accountId = ctx.binding.bridgeAccountId?.trim() || `${kind}:default`;
      const snap = await bridge.getSnapshotView();
      const acc = snap.accounts.find((a) => a.accountId === accountId && a.enabled);
      if (!acc) {
        throw new KuloHttpError(409, "bridge_account_unavailable", `Personal Bridge 账号「${accountId}」不存在或已停用。`);
      }
      const viaOfficialRelay = ingress.isOfficialRelayActive();
      const effectiveTier: P.RemoteAgentPrivacyTier = viaOfficialRelay ? "public_safe" : ctx.privacyTier;
      await bridge.enqueueTask({
        runId: ctx.runId,
        taskId: ctx.taskId,
        runEpoch: ctx.runEpoch,
        accountId,
        agentKind: kind,
        title: ctx.title,
        goal: ctx.goal,
        scope: ctx.scope,
        acceptance: ctx.acceptance,
        contextSummary: ctx.contextSummary,
        followUp: ctx.sessionId ? ctx.prompt : undefined,
        privacyTier: effectiveTier,
        viaOfficialRelay,
        directSdkDelivery: Boolean(kind === "muse" && acc.hasMuseSdk),
        webhookRef: ctx.binding.webhookRef,
        attachments: ctx.attachments,
      });
      return {
        externalTaskId: ctx.runId,
        sessionId: ctx.runId,
        state: "running",
        progressSummary: kind === "muse"
          ? acc.hasMuseSdk
            ? "已通过官方 Muse Link SDK 实时推送给 Meta Muse，等待回复…"
            : "任务已入队 Personal Bridge，等待 Meta Muse 查收…"
          : kind === "grok-bot" && acc.hasWebhook
            ? "已通过官方 Webhook 实时推送给 Grok Bot，等待回复…"
            : `已通过 Personal Bridge 唤醒 ${P.EXTERNAL_CLIENT_KIND_LABELS[kind]}，等待认领执行…`,
        pollAfterMs: 60_000,
        metadata: { accountId, bridgeMode: true },
      };
    },
    async poll() {
      return { state: "running", pollAfterMs: 60_000 };
    },
    async reply(ctx) {
      await bridge.notifyFollowUp(ctx.runId, ctx.message, ctx.binding.webhookRef);
      return { state: "running", progressSummary: "已通过 Personal Bridge 发送补充指令。", pollAfterMs: 60_000 };
    },
    async cancel(ctx) {
      await bridge.cancelTask(ctx.runId, ctx.binding.webhookRef);
    },
  };
}
