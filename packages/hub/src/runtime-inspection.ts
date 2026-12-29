import type { Context } from "@earendil-works/chord/context";
import { type EntryId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { KULO_VERSION, MANAGED_FILE_WRITE_PROTECTION, type ExecutionTrustMode, type AssistantBackgroundModelStatus, type EnvNodeDescriptor } from "@kulo/protocol";
import type { ChatDevicePlan } from "./env-routing-policy.js";
import { chatRoutingData } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { memoryCheckpoint } from "./background-observation.js";
import { modelLabel } from "./runtime-observation.js";
import { KuloWorkingMemoryDoc } from "./working-memory.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";

export type RuntimeRequest = {
  cid: number; first: number; toolTaskId?: number; path: "builtin" | "acp"; configured?: ReturnType<typeof modelLabel>;
  tools: readonly string[]; deferred?: readonly string[];
};
type Host = {
  inspectUpdate?: import("./tools-devices.js").HubDeviceController["inspectUpdate"];
  customization?: import("./config.js").KuloCustomizationConfig;
  harness: Harness; localEnvId: string; defaultExecutionMode: ExecutionTrustMode;
  environments: readonly EnvNodeDescriptor[]; memoryActive: boolean; commandPlan?: ChatDevicePlan;
  background: () => Promise<AssistantBackgroundModelStatus>;
};

async function currentRequest(tx: Tx, req: RuntimeRequest) {
  const st = await tx.doc(KuloStateDoc);
  const input = await tx.entry(req.first as EntryId);
  if (!isActiveRootConversation(req.cid, st) || !input || input.conversationId !== req.cid ||
    !isNaturalForegroundUserTurnEntries([input])) {
    throw new KuloHttpError(403, "runtime_scope_unavailable", "当前回合未开放主会话运行环境。");
  }
  return { st, input };
}

// An on-demand projection for the primary conversation. No arbitrary ticket,
// project, provider, path or conversation identifiers come from the model.
export async function inspectRuntime(host: Host, req: RuntimeRequest, ctx: Context) {
  // Keep file I/O outside the Hub write queue, with access checked on both
  // sides. No sampling or source lookup occurs on ordinary chat requests.
  const updates = new Map<string, ReturnType<NonNullable<Host["inspectUpdate"]>>>();
  if (host.customization || host.inspectUpdate) {
    const target = await host.harness.commit(async tx => {
      const { st, input } = await currentRequest(tx, req);
      return st.topics?.root ? st.topics.root.targetDeviceId : chatRoutingData(input).targetDeviceId;
    }, ctx);
    for (const id of new Set([host.localEnvId, target])) if (id && host.inspectUpdate) updates.set(id, host.inspectUpdate(id));
  }
  const build = host.customization
    ? await (await import("./runtime-build.js")).inspectRuntimeBuild(host.customization)
    : { worktree: "unverified" };
  const status = await host.background().then(
    b => b.mode === "off" ? "off" : b.running ? "running" : "unavailable", () => "unknown",
  );
  return host.harness.commit(async tx => {
    const { st, input } = await currentRequest(tx, req);
    const topic = st.topics?.root;
    const memory = await tx.doc(BuiltinMemoryDoc);
    const enabled = host.memoryActive && memory.enabled && !memory.unverifiedReplica && !memory.pendingRevokeAll;
    const history = enabled && memory.historyConsent && !memory.historyConsent.disabled && !memory.historyConsent.pausedAt;
    const { source, targetDeviceId } = chatRoutingData(input);
    const node = (id?: string) => {
      if (!id) return "unknown";
      const env = host.environments.find(e => e.id === id);
      const update = updates.get(id);
      if (!env) return update ? { location: "unavailable", update } : "unavailable";
      return compact({ location: id === host.localEnvId ? "hub" : "paired",
        online: !!env.online, platform: env.platform, version: env.kuloVersion, update,
        managedFileWrites: env.online && env.capabilities.includes(MANAGED_FILE_WRITE_PROTECTION) ? "protected" : "unverified" });
    };
    const plan = host.commandPlan;
    const selected = topic ? topic.targetDeviceId : targetDeviceId;
    const tool = (name: string) => req.tools.includes(name) ? "registered" : req.deferred?.includes(name) ? "discoverable" : "not_listed";
    return compact({
      version: KULO_VERSION, ...build, member: "kulo", topic: "root", path: req.path, configured: req.configured,
      defaultExecutionMode: host.defaultExecutionMode,
      inputDevice: source?.kind ?? "unknown", hub: node(host.localEnvId), target: selected ? node(selected) : "auto",
      routing: plan && {
        hub: host.localEnvId, sender: source?.deviceId ?? "unknown", selected: selected || "auto",
        command: plan.ok ? compact({ envId: plan.envId, via: plan.via, previousReference: plan.previousReference }) : { blockedBy: plan.code },
      },
      projectBound: !!topic?.projectId, memory: enabled ? "enabled" : "disabled", history: history ? "enabled" : "disabled",
      memoryMaintenance: enabled ? memoryCheckpoint((await tx.doc(KuloWorkingMemoryDoc)).cursors[String(req.cid)],
        { memory, cid: req.cid }) : undefined,
      background: status, evolver: st.workspaceAgents?.evolver?.enabled === false ? "disabled" : st.workspaceAgents?.evolver ? "enabled" : "unknown",
      tools: { discovery: req.tools.includes("tool_search"), registered: req.tools.length, deferred: req.deferred?.length ?? 0,
        read: tool("read"), command: tool("bash"), compute: tool("kulo_batch_read"), delegate: tool("kulo_dispatch"),
        history: !history ? "disabled" : tool(req.path === "builtin" ? "kulo_history_read" : "kulo_memory") },
      hint: "配置、实际请求、客户端回执和上游确认分开看。工具注册不授予执行权。历史关闭或过滤时，不能据此推断没有回复。build 标记已登记启动制品。worktree 仅比对获准的运行源码集合和锁文件，差异不能说明哪个更新，未核实不表示一致。"
        + (plan ? "auto 表示未固定设备。command 是本轮命令与文件工具的预计位置，实际执行以工具回执为准。" : "")
        + "默认执行模式不代表本次权限。managedFileWrites 表示设备声明的 Agent 进程写入保护。修改 Kulo 自身需用户确认，不能据此推断某次失败原因。"
        + "记忆整理单列最近两次结果。reservedAttempts 是已预留次数，末次结果未知。模型返回和工作记忆提交分开，新增零条不证明记住了具体内容。"
        + ([...updates.values()].some(update => update?.lastVerified)
          ? "lastVerified 是该设备上次核实的更新，current 按完整摘要比对当前进程。核实原问题请引用原消息查看 conversation 的尝试和交付。" : ""),
    });
  }, ctx);
}
