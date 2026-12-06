import { createHash } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, num, oneOf, opt, str } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { AgentConfigurationPatch, KuloAgentConfiguration } from "./agent-configuration.js";
import { jsonToolResult, optBool, optEnum, optStr, strEnum, toolObj, type ToolArgsOf } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import { isSafeConfigId } from "./provider-connections.js";

export interface AgentConfigurationToolsOptions {
  service: Pick<KuloAgentConfiguration, "workspace" | "scan" | "quickConnect" | "prepare" | "updateDraft" | "detect" | "probe" | "authenticate" | "verify" | "save" | "remove" | "discard" | "readGuide">;
  context: (expectedConversationId?: number) => Promise<P.SettingsAssistantContext>;
}

const cmdId = (callId: string) => (isSafeConfigId(callId) ? callId : `agent-call-${createHash("sha256").update(callId).digest("hex")}`);
const AGENT_FIELDS = {
  label: optStr(), when_to_use: optStr(), prompt: optStr(), model_id: optStr(), thinking_level: optStr(),
  allow_subagents: optBool(), executable: optStr(), agent_ref: optStr(), cdp_url: optStr(), experimental: optBool(),
  default_for: opt(arr(oneOf(P.AGENT_TASK_KINDS), { maxItems: P.AGENT_TASK_KINDS.length })),
  project_ids: opt(arr(str(), { maxItems: 200 })),
};

const mapPatch = (a: Record<string, unknown>, fillDefault: boolean): AgentConfigurationPatch => compact({
  label: a.label, whenToUse: a.when_to_use, prompt: a.prompt, modelId: a.model_id, thinkingLevel: a.thinking_level,
  allowSubagents: a.allow_subagents, executable: a.executable, agentRef: a.agent_ref, cdpUrl: a.cdp_url,
  experimental: a.experimental, kind: a.client_kind, envId: a.env_id,
  dispatchPolicy: a.default_for !== undefined || a.project_ids !== undefined
    ? compact({ defaultFor: (a.default_for ?? (fillDefault ? [] : undefined)) as P.AgentDispatchPolicy["defaultFor"], projectIds: a.project_ids as string[] | undefined }) : undefined,
}) as AgentConfigurationPatch;

export function createAgentConfigurationToolsExtension(options: AgentConfigurationToolsOptions) {
  const scope = async (expectedConvId?: number) => {
    const cap = await options.context(expectedConvId);
    if (cap.module !== "workers" || cap.active !== true || !Number.isSafeInteger(cap.pageGeneration) || cap.pageGeneration! < 1) {
      throw new Error("请在智能体设置页面发起外部 Agent 配置。");
    }
    return {
      clientId: cap.clientId,
      guard: async () => {
        const cur = await options.context(expectedConvId);
        if (cur.clientId !== cap.clientId || cur.module !== "workers" || cur.active !== true
          || cur.pageGeneration !== cap.pageGeneration || cur.target?.kind !== cap.target?.kind || cur.target?.id !== cap.target?.id) {
          throw new Error("智能体设置页面或配置目标已切换，请重新发起操作。");
        }
      },
    };
  };
  type Scope = Awaited<ReturnType<typeof scope>>;
  const tool = <T extends object>(name: string, description: string, parameters: T, run: (a: ToolArgsOf<T>, s: Scope, callId: string) => Promise<unknown>, replay?: "safe") =>
    defineTool<T>({ name, description, parameters, ...(replay ? { replay } : {}), execute: async (a, api) => jsonToolResult(await run(a, await scope(Number(api.conversationId)), api.callId)) });
  const svc = options.service;
  return defineExtension({
    name: "kulo-agent-configuration",
    sections: [section("kulo_agent_configuration", async () => { await scope(); return svc.readGuide(); }, { tag: false })],
    tools: [
      tool("kulo_agent_configuration_scan",
        "Scan online computer devices (or one `env_id`) for installed local external Agent clients (codex, claude-code, antigravity, grok, cursor, opencode, gemini-cli, kiro, copilot, dsh) and report which are already connected vs. ready to connect. Always call this FIRST when the user wants to connect an Agent client, before asking questions.",
        toolObj({ env_id: optStr() }), ({ env_id }, s) => svc.scan(compact({ clientId: s.clientId, envId: env_id || undefined }), s.guard), "safe"),
      tool("kulo_agent_configuration_connect",
        "One-step protocol probe, optional minimal roundtrip verification (`run_test: true` only with user consent; `false` saves disabled), and save for a detected external Agent client using client-native defaults (explicit-naming-only dispatch unless specified). Call directly after the user confirms which scanned client(s) to connect.",
        toolObj({ client_kind: strEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS), env_id: str(), run_test: bool(), ...AGENT_FIELDS }),
        (a, s, id) => svc.quickConnect({ ...mapPatch(a, true), clientId: s.clientId, kind: a.client_kind, envId: a.env_id, commandId: cmdId(id), runTest: a.run_test } as P.ExternalAgentQuickConnectRequest & { clientId: string }, s.guard)),
      tool("kulo_agent_configuration_read",
        "Read the current window's external Agent draft, connected devices, projects, and saved Agent default dispatch scopes; pass optional `client_kind` to also read that client's bundled local integration guide (Agents Settings page only; never returns credentials).",
        toolObj({ client_kind: optEnum(P.EXTERNAL_AGENT_KINDS) }),
        async ({ client_kind }, s) => { const ws = await svc.workspace(s.clientId, s.guard); return client_kind ? { ...ws, guide: await svc.readGuide(client_kind) } : ws; }, "safe"),
      tool("kulo_agent_configuration_prepare",
        "Create or resume the current window's external Agent draft on a connected computer (`env_id`); pass `agent_id` when editing a saved external Agent.",
        toolObj({ client_kind: strEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS), env_id: str(), agent_id: optStr() }),
        (a, s, id) => svc.prepare({ clientId: s.clientId, kind: a.client_kind, envId: a.env_id, agentId: a.agent_id || undefined, commandId: cmdId(id) }, s.guard)),
      tool("kulo_agent_configuration_update",
        "Update an external Agent draft's label, role instructions, default dispatch scope (`default_for: []` = explicit naming only; `project_ids: []` = all projects & ungrouped tasks on bound device), optional `model_id`/`thinking_level` (empty or `auto` uses native client default), and `allow_subagents` (Hub collaboration only; native tools/MCP/permissions remain client-managed; never accepts secrets or arbitrary commands).",
        toolObj({ expected_revision: num(), client_kind: optEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS), env_id: optStr(), ...AGENT_FIELDS }),
        (a, s) => svc.updateDraft({ clientId: s.clientId, expectedRevision: a.expected_revision, patch: mapPatch(a, false) }, s.guard)),
      tool("kulo_agent_configuration_detect",
        "Detect external client installation, version, and public auth status on the bound device after reading the latest draft revision (runs no generation).",
        toolObj({ expected_revision: num() }), ({ expected_revision }, s) => svc.detect(s.clientId, expected_revision, s.guard), "safe"),
      tool("kulo_agent_configuration_probe",
        "Probe native protocol handshake and declared capabilities without sending a model generation request (protocol success does not prove roundtrip execution).",
        toolObj({ expected_revision: num() }), ({ expected_revision }, s) => svc.probe(s.clientId, expected_revision, s.guard)),
      tool("kulo_agent_configuration_authenticate",
        "Return device-side native sign-in instructions for the selected client without reading or modifying credentials.",
        toolObj({}), (_a, s) => svc.authenticate(s.clientId, s.guard)),
      tool("kulo_agent_configuration_verify",
        "With explicit user consent (`run_test: true`), run one minimal live roundtrip nonce check (may consume client quota; verifies message I/O only, not individual native tools).",
        toolObj({ expected_revision: num(), run_test: bool() }),
        ({ expected_revision, run_test }, s, id) => {
          if (!run_test) throw new Error("真实收发测试需要用户明确同意；只检查协议请使用 probe。");
          return svc.verify({ clientId: s.clientId, expectedRevision: expected_revision, commandId: cmdId(id), runTest: true }, s.guard);
        }),
      tool("kulo_agent_configuration_save",
        "Save a detected and protocol-probed external Agent (enabled by default only for roundtrip-verified supported drivers; protocol-only or experimental configs save disabled).",
        toolObj({ expected_revision: num() }), ({ expected_revision }, s, id) => svc.save({ clientId: s.clientId, expectedRevision: expected_revision, commandId: cmdId(id) }, s.guard)),
      tool("kulo_agent_configuration_remove",
        "Remove a saved external Agent entry on explicit user request (`expected_revision` from `roles` block; leaves native client, sessions, and accounts untouched).",
        toolObj({ agent_id: str(), expected_revision: num() }), ({ agent_id, expected_revision }, s, id) => svc.remove({ clientId: s.clientId, agentId: agent_id, expectedRevision: expected_revision, commandId: cmdId(id) }, s.guard)),
      tool("kulo_agent_configuration_cancel",
        "Discard the current window's external Agent configuration draft.",
        toolObj({ expected_revision: num() }), async ({ expected_revision }, s) => { await svc.discard(s.clientId, expected_revision, s.guard); return { discarded: true }; }),
    ],
  });
}
