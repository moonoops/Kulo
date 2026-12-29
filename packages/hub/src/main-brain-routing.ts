import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { compact } from "./core/validation.js";
import type { MainBrainRunnerDeps, MainBrainSettingsSlice } from "./main-brain-acp-runner.js";
import * as DS from "./main-brain-delta-sync.js";
import { resolveEffectiveMainBrainPosture } from "./main-brain-posture.js";
import { mainBrainTopic, MainBrainScopeError } from "./main-brain-scope.js";
import { getMainBrainBinding, getMainBrainWatermarks, isDetachedOwner } from "./main-brain-state.js";
import { relayAssistantForRequest } from "./scheduler-relay.js";
import { cloneDurable } from "./ticket-card-view.js";
import { workspacePrompt } from "./workspace-context.js";
import { RESELECT_KULO_MODEL } from "./settings-roles.js";
import { isSystemSpecialist, workspaceSpeakerEnabled } from "./workspace-system-agents.js";
import { contextAuthorityStampInTx, nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { BuiltinMemoryDoc, historySearchEnabled } from "./summary-source-doc.js";
import { KuloStateDoc, isTicketUnfinished } from "./state.js";

export async function routeMainTurn(d: MainBrainRunnerDeps, cid: number, requestId?: string) {
  const fallback = d.getSettings().model.mainBrain;
  return d.harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    const topic = mainBrainTopic(st, st.conversationToTopic?.[String(cid)] ?? "", cid);
    if (!workspaceSpeakerEnabled(st, topic)) throw new MainBrainScopeError("当前成员已停用或不可用。");
    const assigned = topic?.assistant;
    const owner = requestId ? await relayAssistantForRequest(tx, cid, requestId) : undefined;
    const current = assigned ?? (fallback && { mainBrain: fallback, thinkingLevel: fallback.thinkingLevel, defaultModel: "" });
    const route = owner ?? current;
    // A restored native session, queued relay or missing topic can bypass the editor.
    // Only an explicitly bound independent member may use the wider chat catalog.
    if (route?.mainBrain && !P.isKuloMainBrainProvider(route.mainBrain.provider)) {
      const scope = topic?.collaboration;
      const id = scope?.kind === "direct" ? scope.members[0] : st.workspaceReplies?.[String(cid)]?.author.id;
      const member = id && scope?.members.includes(id) && st.workspaceAgents?.[id];
      if (!topic || topic.id === "root" || topic.master || topic.archivedFromRoot || !assigned || !member || member.id !== id
        || id === "kulo" || isSystemSpecialist(id) || (scope?.kind === "direct" && (scope.members.length !== 1 || member.topicId !== topic.id))
        || member.assistant?.mainBrain?.provider !== route.mainBrain.provider || !route.mainBrain.clientId
        || member.assistant.mainBrain.clientId !== route.mainBrain.clientId) throw new MainBrainScopeError(RESELECT_KULO_MODEL);
    }
    const detached = isDetachedOwner(cid, current, owner);
    const prev = route && await getMainBrainBinding(tx, cid, route);
    const watermarks = !detached ? await getMainBrainWatermarks(tx, cid) : undefined;
    const pending = !detached && !requestId && topic && Object.values(st.tickets ?? {})
      .filter(t => t.originConversationId === cid && t.projectId === (topic.projectId ?? undefined) && isTicketUnfinished(t))
      .slice(0, 4).map(t => t.id);
    const memory = await tx.doc(BuiltinMemoryDoc);
    const workspace = workspacePrompt(st, cid, d.getSettings().presentation?.agentName, "chat", memory.enabled && !memory.unverifiedReplica);
    if (workspace.scoped && !workspace.author) throw new MainBrainScopeError("无法确认当前发言成员，消息未发送。");
    const nativeIdentity = workspace.scoped
      ? { agentName: "member", memberId: workspace.author!.id }
      : { agentName: "kulo-main" };
    if (workspace.author && st.workspaceReplies?.[String(cid)]?.author.id === workspace.author.id) {
      workspace.author = st.workspaceReplies[String(cid)]!.author;
    }
    // Stamp the exact transaction that produced the workspace projection.
    const authority = await contextAuthorityStampInTx(tx, cid), memoryScope = await nativeMemoryScopeInTx(tx);
    return cloneDurable({ authority, memoryScope, historyEnabled: historySearchEnabled(memory),
      mb: route?.mainBrain, workspace, nativeIdentity, prev, watermarks, detached, pinned: !!assigned || !!owner, revision: topic?.assistantRevision ?? 0, pending });
  }, BG);
}

type MainRun = { runId: string; runEpoch?: number; conversationId: number };
export function verifyCodexRun(snap: P.ExternalAgentRun, active: MainRun, target: string, verifying: boolean) {
  if (snap.kind !== "codex" || snap.id !== active.runId || !active.runEpoch || snap.runEpoch !== active.runEpoch
    || snap.taskId !== `main-brain-conv-${active.conversationId}` || (snap.confirmedModelId !== target
    && (snap.confirmedModelId || !verifying || snap.text || snap.permissions.length || snap.clarifications?.length
      || !["starting", "failed", "cancelled", "uncertain"].includes(snap.state)))) {
    throw new MainBrainScopeError("Codex 未能确认所选型号，已停止。请重新验证。");
  }
  return snap.confirmedModelId === target;
}

// The first native tool request can beat the initial polling response.
export async function confirmPendingMainTool(
  envs: Pick<MainBrainRunnerDeps["envManager"], "requestExternalAgent">,
  a: MainRun & { envId: string; assistant?: P.TopicAssistant; assertScope?: () => Promise<void> },
) {
  const target = a.assistant?.mainBrain;
  if (!a.runEpoch || !a.runId || !a.assertScope || target?.provider !== "acp:codex") return false;
  await a.assertScope();
  const res = await envs.requestExternalAgent(a.envId, { operation: "inspect", runId: a.runId, compact: true });
  return res.type === "run" && (res.run.state === "running" || res.run.state === "waiting")
    && verifyCodexRun(res.run, a, target.modelId, false);
}

const SAFE_RUNNER_PERM_TITLES = new Set([
  "search_web", "web_search",
  ...P.MAIN_BRAIN_MCP_TOOL_NAMES.flatMap((t) => [
    `mcp_kulo-brain_${t}`, `mcp__kulo-brain__${t}`, `Run mcp_kulo-brain_${t}`, `Run mcp__kulo-brain__${t}`,
    `mcp_kulo_brain_${t}`, `mcp__kulo_brain__${t}`, `Run mcp_kulo_brain_${t}`, `Run mcp__kulo_brain__${t}`,
  ]),
]);
export function pickRunnerFallbackPermissionChoice(perm: P.ExternalAgentPermission): string {
  const allow = SAFE_RUNNER_PERM_TITLES.has(perm.title.trim());
  const text = (c: { id: string; label: string; kind?: string }) => `${c.kind ?? ""} ${c.id} ${c.label}`.toLowerCase();
  const isRej = (c: { id: string; label: string; kind?: string }) => /reject|deny|cancel/.test(text(c));
  if (allow) {
    const ok = perm.choices.filter((c) => !isRej(c) && /allow/.test(text(c)));
    return (ok.find((c) => c.kind === "allow_once") ?? ok.find((c) => !/always|session|permanent/.test(text(c))) ?? ok[0])?.id ?? "";
  }
  const rej = perm.choices.filter(isRej);
  return (rej.find((c) => c.kind === "reject_once") ?? rej.find((c) => !/always/.test(text(c))) ?? rej[0])?.id ?? "";
}

export async function mainSkillBundles(d: MainBrainRunnerDeps, settings: MainBrainSettingsSlice, kind: P.ExternalAgentKind) {
  const paths = await (d.getSkillBundlePaths ?? settings.getSkillBundlePaths)?.(kind).catch(() => []) ?? [];
  return paths.filter(p => typeof p === "string" && path.isAbsolute(p) && !p.split(/[\\/]/).includes(".."));
}

export function selectMainClient(
  deps: MainBrainRunnerDeps,
  settings: MainBrainSettingsSlice,
  kind: P.ExternalAgentKind,
  boundId?: string,
  requiredEnvId?: string,
): P.ExternalClientConnection | undefined {
  const chosen = settings.model.mainBrain;
  if (!chosen) return;
  const clients = Object.values(settings.externalClients ?? {}).filter(c => c.kind === kind && settings.externalClients?.[c.id] === c
    && P.verifiedChatModel(c, { ...chosen, clientId: chosen.clientId ?? c.id }));
  // An unpinned legacy selection must not move to another computer when a device goes offline.
  if (!chosen.clientId && !boundId && clients.length !== 1) return;
  const online = clients.filter(c => deps.envManager.getEnvDescriptor(c.envId)?.online && (!requiredEnvId || c.envId === requiredEnvId));
  if (kind === "codex") return chosen.clientId ? online.find(c =>
    deps.envManager.getEnvDescriptor(c.envId)?.capabilities.includes(P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY)) : undefined;
  return !chosen.clientId && boundId ? online.find(c => c.id === boundId) : online[0];
}

export async function prewarmMainClient(deps: MainBrainRunnerDeps, envId?: string, binding?: P.ExternalAgentBinding): Promise<P.ExternalAgentDetection | undefined> {
  const settings = deps.getSettings();
  const mb = settings.model.mainBrain;
  const targetKind = P.parseMainBrainProviderId(mb?.provider);
  if (!P.isKuloMainBrainKind(targetKind) || (binding && binding.kind !== targetKind)) return;
  const client = selectMainClient(deps, settings, targetKind, undefined, envId);
  if (!client || (binding && binding.envId !== client.envId)) return;
  const resolvedBinding = DS.clientToExternalBinding(client);
  const targetEnvId = client.envId;
  const posture = resolveEffectiveMainBrainPosture(resolvedBinding.kind, mb?.posture, mb?.postureExplicit === true);
  const safeSkillBundles = await mainSkillBundles(deps, settings, targetKind);
  const envDesc = deps.envManager.getEnvDescriptor(targetEnvId);
  const prewarmCwd = posture === "federated_os"
    ? (envDesc?.rootDir && path.isAbsolute(envDesc.rootDir) ? envDesc.rootDir : "/")
    : "/";
  try {
    const res = await deps.envManager.requestExternalAgent(targetEnvId, compact({
      operation: "prewarm" as const,
      binding: resolvedBinding,
      cwd: prewarmCwd,
      modelId: mb?.modelId,
      thinkingLevel: mb?.thinkingLevel,
      ...(safeSkillBundles.length ? { skillBundlePaths: safeSkillBundles } : {}),
      mainBrain: {
        mode: "main_brain" as const,
        agentName: "kulo-main",
        posture,
      },
    }));
    return res.type === "detection" ? res.detection : undefined;
  } catch {
    return undefined;
  }
}
