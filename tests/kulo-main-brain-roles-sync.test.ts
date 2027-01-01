import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalClientConnection,
  type RolePreset,
} from "@kulo/protocol";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import {
  planMainBrainTurnInstructions,
} from "../packages/hub/src/main-brain-delta-sync.js";
import {
  buildMainBrainEnvironmentView, buildMainBrainSessionSeed,
  buildMainBrainStaticPrompt,
} from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createScriptedModels, textTurn } from "./helpers/hub-harness.js";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await Promise.resolve(fn()).catch(() => {});
});

describe("Workspace member selection and native session isolation", () => {
  it("never promotes verified roles, raw clients or old policies into the session or the device directory", () => {
    const envs = [makeEnvDescriptor({ id: "local", name: "Mac", online: true, rootDir: "/tmp" })];
    const roles = { coder: makeRolePreset({
      id: "coder", label: "Old Specialist", whenToUse: "legacy-policy", enabled: true,
      external: { kind: "codex", envId: "local", verifiedAt: 1 }, modelId: "old-model",
    }) };
    const client: ExternalClientConnection = {
      id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, updatedAt: 1, models: [],
    };
    const ctx = { language: "en", envs, roles, externalClients: { [client.id]: client } };
    const seed = buildMainBrainSessionSeed(ctx);
    const env = buildMainBrainEnvironmentView(ctx);
    expect(seed).toContain("Mac(local)");
    expect(env.devices).toMatchObject([{ id: "local", online: true }]);
    expect(env).not.toHaveProperty("agents");
    expect(env).not.toHaveProperty("externalClients");
    expect(JSON.stringify({ seed, env })).not.toMatch(/Old Specialist|legacy-policy|old-model|codex:local/);
    const base = planMainBrainTurnInstructions({ promptCtx: ctx, reanchor: true });
    const resumed = planMainBrainTurnInstructions({
      promptCtx: { ...ctx, roles: {}, externalClients: {} }, reanchor: false,
      prev: { ...base, rolesHash: "legacy-only" } as never,
    });
    expect(resumed.contextDelta).toBeUndefined();
    expect(resumed.staticHash).toBe(base.staticHash);
    expect(resumed).not.toHaveProperty("rolesHash");
  });

  it.each(["zh", "en"])("only advertises the terminal to a trusted federated brain (%s)", language => {
    const ctx = { language, kind: "antigravity", posture: "federated_os" } as const;
    const restricted = buildMainBrainStaticPrompt({ ...ctx, executionTrustMode: "sandboxed" });
    expect(restricted).toContain("run_command");
    expect(restricted).toMatch(/workspace file tools|原生文件工具/);
    expect(restricted).toMatch(/read back to verify|读回自验/);
    expect(restricted).toMatch(/unmet prerequisites|缺少前提/);
    expect(restricted).not.toMatch(/local files\/terminal|本机文件\/终端/);
    expect(buildMainBrainStaticPrompt(ctx)).toBe(restricted);
    expect(buildMainBrainStaticPrompt({ ...ctx, executionTrustMode: "trusted" })).toMatch(/local files\/terminal|本机文件\/终端/);
    expect(buildMainBrainStaticPrompt({ ...ctx, posture: "isolated_brain", executionTrustMode: "trusted" })).toContain("run_command");
  });

  it.each(["zh", "en"])("limits scoped memory to original messages and makes member authority explicit (%s)", language => {
    const tools = ["kulo_memory", "kulo_dispatch", "kulo_tasks"];
    const member = { scoped: true, workspaceMemberId: "designer", language, enabledMcpTools: tools };
    const own = buildMainBrainStaticPrompt(member);
    expect(own).toMatch(/Never reassign|禁止转派/);
    expect(own).toContain("scope=conversation");
    expect(own).toContain("history_read");
    expect(own).not.toMatch(/action="members"|action="environment"|action=retain|recall\(limit=/);
    const noSearch = buildMainBrainStaticPrompt({ ...member, enabledMcpTools: [] });
    expect(noSearch).toMatch(/History search is off|历史检索关闭/);
    expect(noSearch).not.toMatch(/kulo_memory|kulo_dispatch|kulo_tasks/);
    const groupKulo = buildMainBrainStaticPrompt({ ...member, workspaceMemberId: "kulo" });
    expect(groupKulo).not.toMatch(/action="members"|member_id|assignment_versions|kulo_work/);
    expect(groupKulo).toContain('kulo_tasks(action="status")');
    expect(groupKulo).toMatch(/kulo_dispatch\([^)]*project_id[^)]*target_device/);
    expect(groupKulo).toContain("attachments");
    expect(groupKulo).not.toContain("member_work");
    expect(own).not.toContain("member_work");
    expect(groupKulo).not.toContain('action="environment"');
    expect(groupKulo).toMatch(/Deliver once|交付一次/);
  });

  it.each(["isolated_brain", "federated_os"] as const)("leaves coordination to Kulo's own execution under %s", posture => {
    for (const language of ["zh", "en"]) {
      const p = buildMainBrainStaticPrompt({ language, posture });
      expect(p).not.toMatch(/action="members"|member_id|assignment_versions|kulo_work/);
      expect(p).toContain('kulo_tasks(action="status").member_work');
      expect(p).toMatch(/your own execution|本人执行会话/);
      expect(p).toMatch(/original request|用户原话/);
      expect(p).toMatch(/No substitutions|勿替换/);
      expect(p).not.toMatch(/scout|checker|architect|coder|model_id|task_kind/);
    }
  });

  it("keeps an active ACP session free of obsolete roster updates across configuration changes", async () => {
    const registry = createRegistry();
    registry.install(defineExtension({
      name: "mb-roles-delta-test",
      docs: [MainBrainStateDoc],
      entries: [KuloUserEntry],
    }));
    const scripted = createScriptedModels("test-api", "test-model", [() => textTurn("unused")]);
    const harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry }, BG);
    cleanups.push(() => harness.close(BG));
    const conv = await harness.root(BG, { agent: { model: { provider: "test-api", modelId: "test-model" } } });
    const cid = Number(conv.id);

    let remoteOnline = true;
    let language: "en" | "zh-CN" = "en";
    const envs = () => [
      makeEnvDescriptor({ id: "local", name: "MacStudio", kind: "local", online: true, rootDir: "/tmp" }),
      makeEnvDescriptor({ id: "mac-remote", name: "MacBook", kind: "reverse-ws", online: remoteOnline, rootDir: "/tmp/rem" }),
    ];
    let roles: Record<string, RolePreset> = {
      coder: makeRolePreset({
        id: "coder", label: "Coder", whenToUse: "Build features and run tests", modelId: "gpt-5.4",
        enabled: true, readOnly: false, external: { kind: "codex", envId: "local", verifiedAt: 1 },
      }),
      scout: makeRolePreset({
        id: "scout", label: "Scout", whenToUse: "Read-only repo recon", enabled: false, readOnly: true,
        external: { kind: "claude-code", envId: "mac-remote", verifiedAt: 1 },
      }),
    };
    const agyClient: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local",
      models: [{ id: "gemini-4-neon", name: "Neon" }], updatedAt: 1, verifiedAt: 1,
    };
    const extraOpenCode: ExternalClientConnection = {
      id: "opencode:local", kind: "opencode", envId: "local",
      models: [], updatedAt: 1, verifiedAt: 1,
    };
    let externalClients: Record<string, ExternalClientConnection> = {
      [agyClient.id]: agyClient,
      [extraOpenCode.id]: extraOpenCode,
    };

    const seenRuns: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    const runner = new MainBrainAcpRunner({
      harness,
      pollIntervalMs: 5,
      envManager: {
        localEnvId: "local",
        getEnvDescriptor: (id) => envs().find((e) => e.id === id),
        listEnvs: () => envs(),
        requestExternalAgent: async (_envId, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          if (req.operation === "run") {
            seenRuns.push(req);
            return {
              type: "run",
              run: {
                id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: "antigravity",
                sessionId: req.sessionId ?? "agy-sess-1", state: "completed",
                text: `reply-${seenRuns.length}`, events: [], nextSequence: 1, permissions: [],
              },
            };
          }
          throw new Error(`Unexpected op: ${req.operation}`);
        },
      },
      getSettings: () => ({
        model: { mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" } },
        presentation: { agentName: "Kulo", language },
        roles,
        externalClients,
      }),
      onLiveChange: () => {},
    });
    cleanups.push(() => runner.close());

    const runTurn = async (text: string) => {
      const before = seenRuns.length;
      await runner.enqueueTurn({ topicId: "root", conversationId: cid, promptText: text }).done;
      expect(seenRuns.length, `turn "${text}" did not execute`).toBe(before + 1);
      return seenRuns.at(-1)!;
    };

    const initial = await runTurn("hello");
    expect(initial.sessionId).toBeUndefined();
    expect(initial.mainBrain?.reanchorInstructions).toBe(true);
    expect(initial.mainBrain?.staticPrompt).toMatch(/your own execution|本人执行会话/);
    expect(initial.mainBrain?.staticPrompt).not.toContain('kulo_tasks(action="members")');
    expect(initial.mainBrain?.sessionSeed).not.toMatch(/Coder|Scout|gpt-5.4|opencode:local/);
    for (const change of [
      () => { roles = { ...roles, scout: { ...roles.scout!, enabled: true } }; },
      () => { roles = { ...roles, coder: { ...roles.coder!, modelId: "gpt-5.4-pro", whenToUse: "legacy" } }; },
      () => { remoteOnline = false; },
      () => { remoteOnline = true; },
      () => { roles = {}; },
      () => { externalClients = { [agyClient.id]: agyClient }; },
    ]) {
      change();
      const next = await runTurn("continue");
      expect(next.sessionId).toBe("agy-sess-1");
      expect(next.mainBrain?.reanchorInstructions).toBe(false);
      expect(next.mainBrain?.contextDelta).toBeUndefined();
      expect(next.mainBrain?.sessionSeed).toBeUndefined();
      const state = (await harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(cid)]?.instructionState;
      expect(state).not.toHaveProperty("rolesHash");
    }
  });
});
