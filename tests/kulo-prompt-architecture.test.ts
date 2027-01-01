import { saveFixtureMember } from "./helpers/fixture-member.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Harness, ROOT_CONVERSATION_ID, createRegistry, defineExtension, type ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, HISTORICAL_DEFAULT_ROLE_TEXTS as HIST_ROLES,
  VertexConfigError, areInternalRolesAtDefaults, buildVertexModelBaseUrl, defaultRolePresets,
  isOfficialVertexBaseUrl, localizeDefaultRolePreset, normalizeVertexConfig, resolveRolePresetFromPool,
  type IdentityRead, type RolePreset,
} from "@kulo/protocol";
import { startKuloHubServer } from "@kulo/hub";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { KULO_IDENTITY_TEMPLATES as TPL_EN, KULO_IDENTITY_TEMPLATES_ZH as TPL_ZH } from "../packages/hub/src/identity-files.js";
import { probeOpenAICompatibleGateway } from "../packages/hub/src/models.js";
import { buildPhilosophyPrompt, createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "../packages/hub/src/prompts/events-and-jobs.js";
import { DEVICES_INTERCONNECTION_GUIDE, VOICE_FALLBACK_INSTRUCTIONS, buildSettingsAssistantPrompt, buildVoiceCallInstructions } from "../packages/hub/src/prompts/surfaces.js";
import { arbitrateCapabilities } from "../packages/hub/src/capability-arbitrator.js";
import {
  buildExternalAgentPrompt, buildExternalAgentRunRequest, defaultExternalAgentRolePrompt, formatWorkerInitialPrompt,
} from "../packages/hub/src/prompts/external-agent.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  KuloSettingsDoc, applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/task-boards.js";
import { makeApiKeyCred, makeOAuthCred } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  collectContextTools, contentText, createHubApiClient, createHubFixture, createScriptedModels,
  reportTurn, sendAndWait, textTurn, toolTurn, waitForTicketStatus, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { defaultMockExternalClient, defaultMockExternalRole, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir, writeTree } from "./helpers/temp-env.js";
import { vertexPublicCatalogDocuments } from "./helpers/vertex-public-catalog.js";

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const no = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(false);
};
const has = (s: string | undefined, items: readonly string[]) => {
  for (const x of items) expect(s).toContain(x);
};
const lacks = (s: string | undefined, items: readonly string[]) => {
  for (const x of items) expect(s).not.toContain(x);
};
const noTools = (list: readonly string[], bad: readonly string[]) => {
  for (const b of bad) expect(list).not.toContain(b);
};
const secsOf = (r: TranscriptContext): Record<string, string> =>
  Object.assign({}, ...r.messages.flatMap((m) => (m.role === "system" ? [m.sections ?? {}] : [])));
const secOrder = (r: TranscriptContext) =>
  r.messages.flatMap((m) => (m.role === "system" && m.sections ? Object.keys(m.sections) : []));
const toolsOf = (r: TranscriptContext) => [...collectContextTools(r)];
const sysChars = (r: TranscriptContext) => r.messages
  .filter((m) => m.role === "system")
  .reduce((n, m) => n + (typeof m.instructions === "string" ? m.instructions.length : 0)
    + Object.values(m.sections ?? {}).reduce((a, t) => a + t.length, 0), 0);

function toolSchemaChars(r: TranscriptContext): number {
  const map = new Map<string, unknown>((r.tools ?? []).map((t) => [t.name, t]));
  for (const m of r.messages) {
    if (m.role !== "system") continue;
    for (const rem of m.toolsRemoved ?? []) {
      const name = typeof rem === "string" ? rem : (rem as { name?: string })?.name;
      if (name) map.delete(name);
    }
    for (const t of m.toolsAdded ?? []) map.set(t.name, t);
  }
  return JSON.stringify([...map.values()]).length;
}

async function promptHub(opts: HubFixtureOptions & { reply?: (req: TranscriptContext) => ReturnType<typeof textTurn> } = {}) {
  const reqs: TranscriptContext[] = [];
  const { reply, ...rest } = opts;
  const f = await createHubFixture({
    prefix: "k-p-", provider: "prompt-test", modelId: "test", ...rest,
    respond: (req) => {
      reqs.push(structuredClone(req));
      return reply ? reply(req) : textTurn("OK");
    },
  });
  return { ...f, reqs };
}

const makeSettings = (patch: Partial<KuloDurableSettings> = {}): KuloDurableSettings => {
  const doc = KuloSettingsDoc.definition.initial();
  hydrateSettingsFromConfig(doc, resolveHubConfig({}));
  return { ...doc, ...patch };
};
const orchSecs = (dir: string, extra: Partial<Parameters<typeof createOrchestratorSections>[0]> = {}) =>
  createOrchestratorSections({
    getIdentityDir: () => dir, getRoles: () => ({}), getEnvs: () => [],
    getMemoryConfig: () => resolveHubConfig({}).memory, ...extra,
  });

describe("Prompt architecture, budgets, bilingual Hub & pruning", () => {
  it.each(["en", "zh-CN"] as const)("separates inline Markdown documents, examples and real file delivery (%s)", language => {
    for (const prompt of [
      buildPhilosophyPrompt("Kulo", language),
      buildMainBrainStaticPrompt({ language }),
      buildMainBrainStaticPrompt({ language, scoped: true, workspaceMemberId: "writer", enabledMcpTools: [] }),
    ]) {
      expect(prompt.match(/markdown-document/g)).toHaveLength(1);
      expect(prompt).toMatch(/md\/markdown/);
      expect(prompt).toMatch(/longer than|长于/);
      expect(prompt).toMatch(/summarize.*\.md|\.md.*只简述/i);
    }
    expect(buildPhilosophyPrompt("Kulo", language)).toContain("kulo_publish_asset");
    expect(buildMainBrainStaticPrompt({ language, enabledMcpTools: ["kulo_present"] })).toContain("kulo_present(publish_asset");
  });

  it("enforces order, tools, budgets, bilingual Hub, toggles, compaction", async () => {
    const isComp = (r: TranscriptContext) =>
      r.messages[0]?.role === "system" && typeof r.messages[0].content === "string"
        && r.messages[0].content.startsWith("You are a context summarization assistant.");
    let longReply = false;
    const f = await promptHub({
      // Both bilingual system prompts and tools must fit before testing compaction.
      enableLocalEnv: true, scripted: { models: [{ id: "test", contextWindow: 16_384, maxTokens: 2_048 }] },
      config: { model: { compaction: { enabled: true, reserveTokens: 2_048, keepRecentTokens: 2_048, backgroundTokens: 4_096 } } },
      reply: (req) => (isComp(req)
        ? textTurn("## Goal\nTest\n## Next Steps\n1. Continue")
        : textTurn(longReply ? "Ack " + "detail ".repeat(400) : "Hello!")),
    });
    await sendAndWait(f.hub, "Hello");
    const first = f.reqs.find((r) => Boolean(secsOf(r).kulo_orchestrator))!;
    eq(secOrder(first), [
      "kulo_soul", "kulo_orchestrator", "kulo_memory",
      "kulo_skills",
    ]);
    const uTxt = contentText(first.messages.findLast((m) => m.role === "user")?.content);
    has(contentText(first.messages.find(m => m.role === "user")?.content), ["<kulo_envs>", "<kulo_projects>"]);
    expect(uTxt).toMatch(
      /\[KULO_MESSAGE_SOURCE\]\n\{.*"sentAt":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}","weekday":"(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)"/,
    );
    const sec = secsOf(first);
    has(sec.kulo_memory, ["Long-Term Memory (Built-in)"]);
    has(sec.kulo_skills, ["genui-cards"]);
    for (const k of ["kulo_media", "kulo_content", "kulo_voice", "kulo_history", "kulo_customization", "kulo_connections"]) {
      eq(sec[k], undefined);
    }
    lacks(Object.values(sec).join("\n"), ["kulo_board", "kulo_wait"]);

    const tools = toolsOf(first);
    eq(tools.length, 24);
    eq(tools, expect.arrayContaining([
      "kulo_dispatch", "kulo_steer", "kulo_stop", "kulo_status", "web_fetch", "web_search",
      "read", "write", "edit", "bash", "kulo_tool_output_read", "tool_search", "kulo_ui_show", "kulo_skill_read",
      "kulo_memory_recall", "kulo_memory_retain", "kulo_inspect_asset", "kulo_history_search",
      "kulo_history_read", "kulo_apple_health", "kulo_home_assistant", "kulo_lark_bridge", "kulo_service", "kulo_evolve",
    ]));
    noTools(tools, ["kulo_health_write", "kulo_ui_diagram", "kulo_synthesize_speech"]);
    const callable = (await f.hub.rootConversation.agent(ctx)).callable.map((t) => t.name);
    noTools(callable, ["kulo_skill_materialize", "kulo_device_invite", "kulo_synthesize_speech"]);
    const [sLen, tLen] = [sysChars(first), toolSchemaChars(first)];
    ok(sLen > 2_000, tLen > 3_000);
    expect(sLen, "system instructions").toBeLessThan(11_000);
    expect(tLen, "tool schemas").toBeLessThan(21_000);
    expect(sLen + tLen, "total initial prompt").toBeLessThan(30_500);

    const { api } = await f.startHttpServer();
    const zhId = await api.get<IdentityRead>("/api/soul?lang=zh-CN");
    mo(zhId, { status: 200, data: { exists: false, content: TPL_ZH["SOUL.md"] } });
    for (const [rt, exp] of [
      ["/api/soul?lang=en", TPL_EN["SOUL.md"]],
      ["/api/identity/file?file=proactive-preferences.md&lang=zh-CN", TPL_ZH["proactive-preferences.md"]],
      ["/api/identity/file?file=proactive-preferences.md&lang=en", TPL_EN["proactive-preferences.md"]],
      ["/api/soul/preset?lang=zh-CN", TPL_ZH["SOUL.md"]],
      ["/api/soul/preset?lang=en", TPL_EN["SOUL.md"]],
    ] as const) eq((await api.get<{ content: string }>(rt)).data.content, exp);

    const cv = f.hub.rootConversation;
    const key = (await cv.agent(ctx)).model!;
    const setTail = (keepRecentTokens: number) => cv.configure({ compaction: { modelOverrides: {
      [key.provider + "/" + key.modelId]: { keepRecentTokens },
    } } }, ctx);
    await setTail(1);
    for (const [language, msg, idHdr, langHint, roleTxt] of [
      ["zh-CN", "你好", "# SOUL.md", "defaulting to Chinese", "侦察员"],
      ["en", "Hello", "# SOUL.md", "defaulting to English", "Scout"],
    ] as const) {
      const pres = f.hub.getSettingsView().blocks.presentation;
      await f.hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, language });
      // Explicitly install a new baseline instead of depending on the old
      // undersized fixture to force compaction on each language switch.
      await cv.waitForIdle(ctx);
      const task = await f.hub.harness.waitForTask(await cv.compact(undefined, ctx), ctx);
      if (task.state.outcome.status !== "completed" || !task.state.outcome.result.submissionId) throw new Error("missing summary");
      await (await f.hub.harness.submission(task.state.outcome.result.submissionId, ctx))!.wait(ctx);
      expect((await sendAndWait(f.hub, msg)).status).toBe("done");
      const s = secsOf(f.reqs.findLast(r => !!secsOf(r).kulo_orchestrator)!);
      has(s.kulo_soul, [idHdr]);
      has(s.kulo_orchestrator, [langHint]);
      has(s.kulo_orchestrator, ["internal thinking/reasoning"]);
      eq(s.kulo_roles, undefined);
      lacks(s.kulo_orchestrator, [roleTxt, "Worker Roles"]);
      lacks(s.kulo_orchestrator, ['kulo_status(action="members")', "member_id", "assignment_versions", "kulo_work"]);
      has(s.kulo_orchestrator, ["kulo_publish_asset", "published", "kulo_dispatch", "background_running"]);
      has(s.kulo_memory, ["kulo_history_search", "kulo_history_read", "kulo_memory_recall"]);
    }
    await setTail(2_048);
    const customDoc = "# Custom Identity\nKeep my own exact wording.\n";
    await f.hub.identityFiles.save({
      file: "SOUL.md", expected: zhId.data.version, content: customDoc, summary: "Save", dualSignConfirmed: true,
    });
    for (const lang of ["zh-CN", "en"]) {
      eq((await api.get<IdentityRead>(`/api/soul?lang=${lang}`)).data.content, customDoc);
    }

    await f.hub.memoryRuntime.builtinMemory.setEnabled(false, 1, ctx);
    await sendAndWait(f.hub, "关闭后再测");
    const off = f.reqs.at(-1)!;
    no(Boolean(secsOf(off).kulo_memory));
    eq(toolsOf(off).length, 22);
    noTools(toolsOf(off), ["kulo_memory_recall", "kulo_memory_retain"]);

    const vs = await f.hub.voice.snapshot();
    await f.hub.voice.configure({
      expectedRevision: vs.revision,
      tts: {
        enabled: true, provider: "minimax-cn", modelId: "speech-2.8-turbo",
        voice: "male-qn-qingse", speed: vs.tts.speed, apiKey: "sk-tts-live-key-1234567890",
      },
    });
    longReply = true;
    await sendAndWait(f.hub, "After TTS");
    expect((await f.hub.rootConversation.agent(ctx)).deferred.map((t) => t.name)).toContain("kulo_synthesize_speech");
    for (let i = 0; i < 10; i++) expect((await sendAndWait(f.hub, `T${i} ${"context ".repeat(600)}`)).status).toBe("done");
    const taskId = await f.hub.rootConversation.compact(undefined, ctx);
    eq((await f.hub.harness.waitForTask(taskId, ctx)).state.outcome.status, "completed");
    const compReq = f.reqs.find(isComp);
    expect(compReq).toBeDefined();
    has(JSON.stringify(compReq!.messages[1]), [DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS]);
  });

  it("keeps ordinary chat lean and provides file delivery on a requested report turn", async () => {
    const f = await promptHub({ enableLocalEnv: true });
    await sendAndWait(f.hub, "你好");
    expect(toolsOf(f.reqs.at(-1)!)).not.toContain("kulo_publish_asset");
    await sendAndWait(f.hub, "请做一份可下载的 HTML 对比报告");
    const report = f.reqs.at(-1)!;
    expect(toolsOf(report)).toContain("kulo_publish_asset");
    expect(secsOf(report).kulo_orchestrator).toMatch(/published/);
    expect(secsOf(report).kulo_orchestrator).toMatch(/本地路径|local paths/);
  });

  it("prunes cross-audience tools and capabilities on External Workers & scopes", async () => {
    const extClient = defaultMockExternalClient({ kind: "codex", envId: "local" });
    const archRole: RolePreset = {
      ...defaultMockExternalRole({ id: "architect", kind: "codex", envId: "local", clientId: extClient.id, allowSubagents: true }),
      dispatchPolicy: undefined,
    };
    const capturedReqs: Array<{ developerInstructions?: string; prompt?: string; enabledMcpTools?: string[]; skillBundlePaths?: string[] }> = [];
    const mockWorker = installMockExternalWorker({
      onRun: async (run) => {
        capturedReqs.push({
          developerInstructions: run.req.developerInstructions,
          prompt: run.req.prompt,
          enabledMcpTools: run.req.enabledMcpTools,
          skillBundlePaths: run.req.skillBundlePaths,
        });
        await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "Done." });
        run.finish("completed");
      },
    });
    const f = await promptHub({
      enableLocalEnv: true,
      config: { roles: { architect: archRole }, externalClients: { [extClient.id]: extClient } },
    });
    const architect = await saveFixtureMember(f.hub, "Architect");
    const ticket = await f.hub.dispatchTicket({
      commandId: "arch-mandate", title: "Arch", goal: "Verify",
      scope: "packages/protocol and packages/hub", acceptance: "All checks verified", memberId: architect.id,
    });
    await waitForTicketStatus(f.hub, ticket.id, "ready", { timeoutMs: 10_000 });
    expect(mockWorker.spy).toHaveBeenCalled();
    const wReq = capturedReqs[0]!;
    has(wReq.developerInstructions ?? "", ['Act as "Architect"', "Never delegate"]);
    has(wReq.prompt ?? "", ["All checks verified"]);
    lacks(wReq.developerInstructions ?? "", ["genui-cards", "kulo_ui_show", "kulo_synthesize_speech"]);
    const wTools = wReq.enabledMcpTools ?? [];
    expect(wTools).toContain("kulo_task_report");
    noTools(wTools, [
      "kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset", "kulo_synthesize_speech",
      "kulo_dispatch", "kulo_life", "kulo_memory_ingest",
    ]);

    const projCaps = arbitrateCapabilities({
      scope: "worker_project",
      host: {
        memoryEnabled: true, allowCollab: true, browserEnabled: true, desktopEnabled: false,
        androidOnline: false, hasSkills: true, hasConnections: true,
      },
      promptCapabilities: { image: true },
    });
    expect(projCaps.enabledMcpTools).toEqual(expect.arrayContaining(["kulo_task_context", "kulo_task_report", "kulo_memory_recall", "kulo_child_task", "kulo_connections"]));
    eq([projCaps.suppressedReasons.kulo_memory_ingest, projCaps.suppressedReasons.kulo_present], ["tier2_readonly", "main_only"]);
    noTools(projCaps.enabledMcpTools, ["kulo_agents", "kulo_request_collaboration", "kulo_collab_call", "kulo_dispatch", "kulo_desktop", "kulo_android", "kulo_memory_ingest"]);

    const ephReadOnlyCaps = arbitrateCapabilities({
      scope: "worker_ephemeral",
      host: {
        memoryEnabled: true, allowCollab: false, browserEnabled: true, desktopEnabled: false,
        androidOnline: false, hasSkills: false, hasConnections: false,
      },
      nativeBrowser: true,
      posture: "federated_os",
      nativeWebSearch: true,
    });
    eq([
      ephReadOnlyCaps.suppressedReasons.kulo_memory_recall,
      ephReadOnlyCaps.suppressedReasons.kulo_collab_call,
      ephReadOnlyCaps.suppressedReasons.kulo_browser,
      ephReadOnlyCaps.suppressedReasons.kulo_web,
    ], ["ephemeral_scope", "collab_disabled", "native_browser", "native_web_search"]);

    const lwRunReq = buildExternalAgentRunRequest({
      requestId: "lw-1",
      runEpoch: 1,
      ticket: {
        id: "T-LW", commandId: "cmd-lw", title: "Quick read", goal: "Check status", scope: "packages/hub",
        role: "scout", status: "running", readOnly: true, envId: "local", workspaceDir: "/tmp/kulo/table/T-LW",
        createdAt: 1, updatedAt: 1, originTopicId: "root", originConversationId: Number(ROOT_CONVERSATION_ID),
        externalExecution: { binding: { kind: "codex", envId: "local" }, workspaceMode: "read_only", promptMode: "read_only", status: "running", startedAt: 1 },
      },
      binding: { kind: "codex", envId: "local" },
      instructions: "Read only.",
      workspaceMode: "read_only",
      cwd: "/tmp/ws",
      materialized: [],
      allowSubagents: false,
      memoryEnabled: true,
      hasConnections: false,
      envCapabilities: [EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY],
      enabledMcpTools: ["kulo_task_context", "kulo_web"],
    });
    eq(lwRunReq.taskTools, false);
    has(lwRunReq.developerInstructions ?? "", ["Read-only mode: reply directly without modifying files."]);
    lacks(lwRunReq.developerInstructions ?? "", ["kulo_task_report", "kulo_memory_recall", "kulo_living_summary", "kulo_collab_call"]);
    expect(lwRunReq.enabledMcpTools).toContain("kulo_web");
  });

  it("avoids repeating a long goal as the scope without dropping independent task restrictions", () => {
    const goal = "Read the following rows. " + "Example row. ".repeat(250) + "</task>";
    const ticket = {
      id: "T-scope", commandId: "cmd-scope", title: "Analyze", goal, scope: goal, projectId: "p",
      acceptance: "Report the subtotal.", role: "scout", status: "running" as const, envId: "local",
      workspaceDir: "/tmp/ws", createdAt: 1, updatedAt: 1,
    };
    const render = (scope: string) => buildExternalAgentPrompt({
      ticket: { ...ticket, scope }, bindingKind: "acp", workspaceMode: "read_only", materialized: [],
    }).userPrompt;
    const same = render(goal);
    expect(same.match(/Read the following rows/g)).toHaveLength(1);
    has(same, ["&lt;/task>", "Authorized Scope: Same as the goal above.", "Acceptance Criteria: Report the subtotal."]);
    const distinct = render(goal + " Only use the first column.");
    expect(distinct.match(/Read the following rows/g)).toHaveLength(2);
    has(distinct, ["Authorized Scope: Read the following rows.", "&lt;/task> Only use the first column."]);
  });

  it("enforces self-ref, bilingual roles, recent-work, V1-V5 migration", async () => {
    const main = buildPhilosophyPrompt("Kulo", "zh-CN");
    const mainEn = buildPhilosophyPrompt("Kulo", "en");
    const renamed = buildPhilosophyPrompt("小墨", "zh-CN");
    const sConn = buildSettingsAssistantPrompt({ promptContext: "activeModule=connections", module: "connections" });
    const voice = buildVoiceCallInstructions({ agentName: "Kulo", personaSections: [], recalledMemory: "none" });
    for (const s of [main, renamed, sConn, voice, VOICE_FALLBACK_INSTRUCTIONS]) {
      expect(s).not.toMatch(/assistant in Kulo|voice interface of Kulo|operating in Kulo's/i);
      expect(s).toMatch(/unified first person|unified first-person/i);
      lacks(s, ["platform restricting you"]);
    }
    has(main, ["You are Kulo, the user's personal assistant", "internal thinking/reasoning", "defaulting to Chinese"]);
    expect(main).toMatch(/never split yourself from Kulo/i);
    has(mainEn, ["internal thinking/reasoning", "defaulting to English"]);
    has(renamed, ["You are 小墨, the user's personal assistant"]);
    has(sConn, ["kulo_assistant_read", "kulo_settings_read(action_id=", "owner"]);
    lacks(sConn + DEVICES_INTERCONNECTION_GUIDE, ["full Hub command authority", "Every paired device belongs to the same owner"]);
    const models = buildSettingsAssistantPrompt({ promptContext: "activeModule=models", module: "models" });
    has(models, ["kulo_assistant_read", "kulo_settings_read(section='models')", "Subconscious model", "Kulo's Agent editor"]);
    lacks(models, ["confirmed=true", "Configure via `kulo_assistant_configure`"]);
    const sWorkers = buildSettingsAssistantPrompt({ promptContext: "activeModule=workers", module: "workers" });
    has(sWorkers, ["Third-Party Agent connection", "Only Kulo can delegate"]);
    lacks(sWorkers, ["run on the built-in engine"]);
    const roleSec = orchSecs(useTempDir("kulo-roles-cap-"), {
      getRoles: () => ({
        coder: { ...defaultRolePresets("en").coder!, allowSubagents: true, external: { kind: "codex", envId: "local", verifiedAt: 1 } },
        checker: { ...defaultRolePresets("en").checker!, allowSubagents: true, readOnly: true, external: { kind: "codex", envId: "local", verifiedAt: 1 } },
      }),
    }).find((s) => s.key === "kulo_roles")!;
    expect(roleSec).toBeUndefined();
    has(TPL_ZH["SOUL.md"], ["Match the user's language", "You're becoming someone"]);
    has(TPL_EN["SOUL.md"], ["Match the user's language", "You're becoming someone"]);

    const [enR, zhR] = [defaultRolePresets("en"), defaultRolePresets("zh-CN")];
    const wTk = {
      id: "T-1", title: "C", goal: "I", scope: "packages/hub", envId: "local", workspaceDir: "/tmp/ws", scratchDir: "/tmp/sc",
      commandId: "cmd-w", role: "scout", status: "running" as const, readOnly: true, createdAt: 1, updatedAt: 1,
      originTopicId: "root", originConversationId: Number(ROOT_CONVERSATION_ID),
      senderSource: { deviceId: "laptop-a", name: "MBA" },
    };
    const builtEn = buildExternalAgentPrompt({
      ticket: wTk,
      bindingKind: "codex",
      instructions: defaultExternalAgentRolePrompt("en", enR.scout) ?? enR.scout?.prompt,
      workspaceMode: "read_only",
      materialized: [],
      localEnvId: "local",
    });
    has(builtEn.developerInstructions, [
      "Cross-Device Guard", "MBA", "Workspace Mode: read_only", "Do not delegate or start new work",
    ]);
    const cScout: RolePreset = { ...enR.scout!, label: "My Custom Scout", prompt: "Always inspect SQL schemas first." };
    const builtCustom = buildExternalAgentPrompt({
      ticket: { ...wTk, readOnly: false, projectId: "p1" },
      bindingKind: "codex",
      instructions: cScout.prompt,
      workspaceMode: "staged",
      materialized: [],
      allowSubagents: true,
    });
    has(builtCustom.developerInstructions, ["Always inspect SQL schemas first.", "staged", "kulo_task_report"]);
    has(formatWorkerInitialPrompt({
      ...wTk,
      externalExecution: { binding: { kind: "codex", envId: "local" }, workspaceMode: "read_only", promptMode: "read_only", status: "running", startedAt: 1 },
    }), ["Begin executing ticket", "kulo_task_report"]);
    eq(Object.keys(zhR), Object.keys(enR));
    const cCoder = { ...enR.coder!, prompt: "Custom TDD." };
    ok(
      areInternalRolesAtDefaults(enR), areInternalRolesAtDefaults(zhR),
      areInternalRolesAtDefaults({ ...enR, scout: zhR.scout!, coder: { ...enR.coder!, label: zhR.coder!.label } }),
    );
    no(areInternalRolesAtDefaults({ ...enR, coder: cCoder }));
    mo(localizeDefaultRolePreset(cCoder, "zh-CN"), { label: "开发者", whenToUse: zhR.coder!.whenToUse, prompt: "Custom TDD." });

    const doc = makeSettings();
    const updP = (v: Record<string, unknown>) => applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, v);
    updP({ agentName: "Kulo", workbenchName: "Kulo's table", language: "zh-CN" });
    eq(doc.presentation.language, "zh-CN");
    updP({ agentName: "Kulo Pro", workbenchName: "Kulo's table" });
    eq(doc.presentation, { agentName: "Kulo Pro", workbenchName: "Kulo's table", language: "zh-CN" });
    expect(() => updP({ agentName: "Kulo Pro", workbenchName: "Kulo's table", language: "fr" })).toThrow();

    const tk = (id: string, originTopicId: string, cId: number, x = {}) => ({
      id, commandId: id, title: id, goal: id, scope: "s", status: "running" as const, role: "coder", envId: "local",
      workspaceDir: "/" + id, workerConversationId: 100 + cId, originTopicId, originConversationId: cId, runEpoch: 1, createdAt: 1, updatedAt: 1, ...x,
    });
    const top = (id: string, conversationId: number, x = {}) => ({ id, conversationId, title: id, createdAt: 1, updatedAt: 1, ...x });
    const proj = (id: string, x = {}) => ({
      id, name: id, deviceId: "local", workspaceDir: "/" + id, directoryId: id, grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1, ...x,
    });
    const state = {
      conversationToTicket: {}, conversationToSubagent: {},
      conversationToTopic: { "1": "root", "10": "t-a", "11": "t-b", "20": "t-p1", "30": "t-del" },
      topics: {
        root: top("root", 1, { master: true }), "t-a": top("t-a", 10), "t-b": top("t-b", 11),
        "t-p1": top("t-p1", 20, { projectId: "p1" }), "t-del": top("t-del", 30, { projectId: "p-del" }),
      },
      tickets: { "T-A": tk("T-A", "t-a", 10), "T-P1": tk("T-P1", "t-p1", 20, {
        projectId: "p1", directoryId: "p1", workspaceDir: "/p1", grantRevision: 1,
      }) },
      slots: { holders: [], max: 3 },
    };
    const projects = {
      projects: { p1: proj("p1"), "p-del": proj("p-del", { deletedAt: 99 }) }, cancellations: {},
      bindings: {}, cleanup: {}, needsAuthorization: {}, errors: {},
    };
    const settings = {
      conversationId: 50, actions: [], turnContext: null, observedRevisions: {},
      conversations: { "50": { view: { topicId: "settings-50", title: "S", createdAt: 1, updatedAt: 1 }, actions: [], turnContext: null, observedRevisions: {} } },
    };
    for (const [conversationId, want, omit] of [
      [1, ["T-A", "T-P1"], ["kulo_board"]], [50, ["T-A", "T-P1"], []], [10, ["T-A"], ["T-P1"]],
      [11, ["No active or recent tickets in scope."], ["T-A", "T-P1"]], [20, ["T-P1"], ["T-A"]],
      [30, ["directory linked to this conversation is unavailable"], ["T-A", "T-P1"]],
    ] as Array<[number, string[], string[]]>) {
      const c = buildRecentWorkSnapshot({ state: state as never, projects: projects as never, settings: settings as never, conversationId }).content;
      has(c, want);
      lacks(c, omit);
    }

    const config = resolveHubConfig({});
    no(enR.writer!.readOnly);
    eq([resolveRolePresetFromPool(enR, "临时工").roleId, resolveRolePresetFromPool(enR, "检验员").roleId], ["scout", "checker"]);
    const hist = (id: "scout" | "writer" | "coder", i: number, li = i, x: Partial<RolePreset> = {}): RolePreset => ({
      ...enR[id]!, label: HIST_ROLES[id]!.labels[li]!, whenToUse: HIST_ROLES[id]!.whenToUse[i]!, prompt: HIST_ROLES[id]!.prompts[i]!, ...x,
    });
    const rolesV3 = {
      ...enR,
      scout: hist("scout", 0, 0, { enabled: false, readOnly: false, allowSubagents: true, provider: "openai", modelId: "gpt-custom", thinkingLevel: "high" }),
      coder: { ...enR.coder!, label: "我的专属开发", whenToUse: HIST_ROLES.coder!.whenToUse[0]!, prompt: "TDD中文。", readOnly: true },
    };
    const base = makeSettings();
    const persisted = makeSettings({
      rolesMigratedV2: true, rolesMigratedV3: true, rolesMigratedV4: false, rolesMigratedV5: false,
      globalRevision: 2, revisions: { ...base.revisions, roles: 2 }, roles: structuredClone(rolesV3),
      snapshots: [{
        revision: 2, block: "roles", summary: "prior", savedAt: 1,
        previousState: {
          presentation: base.presentation, executor: base.executor, roles: structuredClone(rolesV3),
          model: config.model, identityDirectory: "", memory: config.memory,
        },
      }],
    });
    hydrateSettingsFromConfig(persisted, config);
    mo(persisted, { rolesMigratedV4: true, rolesMigratedV5: true });
    mo(persisted.roles.scout, {
      label: enR.scout!.label, whenToUse: enR.scout!.whenToUse, prompt: enR.scout!.prompt,
      enabled: false, readOnly: false, allowSubagents: true, provider: "openai", modelId: "gpt-custom", thinkingLevel: "high",
    });
    mo(persisted.roles.coder, { label: "我的专属开发", prompt: "TDD中文。", whenToUse: enR.coder!.whenToUse, readOnly: true });
    rollbackSettingsToSnapshot(persisted, 2, 2, config.memory);
    mo(persisted.roles.scout, { prompt: enR.scout!.prompt, readOnly: false });
    eq(persisted.roles.coder!.prompt, "TDD中文。");

    const v4 = makeSettings({
      rolesMigratedV2: true, rolesMigratedV3: true, rolesMigratedV4: true, rolesMigratedV5: false,
      roles: { ...enR, writer: hist("writer", 1), coder: hist("coder", 2, 0), architect: { ...enR.architect!, prompt: "自定义架构。" } },
    });
    hydrateSettingsFromConfig(v4, config);
    ok(v4.rolesMigratedV5);
    mo(v4.roles.writer, { whenToUse: enR.writer!.whenToUse, prompt: enR.writer!.prompt });
    mo(v4.roles.coder, { whenToUse: enR.coder!.whenToUse, prompt: enR.coder!.prompt });
    eq(v4.roles.architect!.prompt, "自定义架构。");
  });

  it("keeps prefix cache, appends changed sections, guards identity files", async () => {
    const reqs: TranscriptContext[] = [];
    const scripted = createScriptedModels({
      modelId: "cache-model",
      respond: (req) => {
        reqs.push(structuredClone(req));
        return textTurn("已收到。");
      },
    });
    let prefs = "# 主动提醒偏好\n偏好简短交流。";
    const ext = defineExtension({
      name: "test-personality-prompt",
      sections: orchSecs("/nonexistent-personality-test", {
        getPersonalityContext: async () => ({ soul: "身份：Kulo。", proactivePreferences: prefs, recentWorkEnabled: false }),
      }),
    });
    const reg = createRegistry();
    reg.install(ext);
    const harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry: reg }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, {
      agent: { model: { provider: "openai", modelId: "cache-model" }, extensions: [ext], thinkingLevel: "off" },
    });
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    }, ctx);
    const send = async (content: string) => {
      await conv.submit({ type: "input", content }, ctx);
      await conv.waitForIdle(ctx);
    };
    await send("r1");
    await send("r2");
    prefs = "# 主动提醒偏好\n偏好简短并给例子。";
    await send("r3");
    eq(reqs.length, 3);
    for (let i = 1; i < reqs.length; i++) eq(reqs[i]!.messages.slice(0, reqs[i - 1]!.messages.length), reqs[i - 1]!.messages);
    const sysSecs = (r: TranscriptContext) => r.messages.filter((m) => m.role === "system").map((m) => m.sections ?? {});
    eq(reqs.map((r) => sysSecs(r).length), [1, 1, 2]);
    eq(Object.keys(sysSecs(reqs[2]!)[1]!), ["kulo_preferences"]);
    has(JSON.stringify(reqs[0]), ["kulo_soul", "kulo_preferences"]);
    lacks(JSON.stringify(reqs[0]), ["kulo_recent_work", "kulo_relationship"]);

    const emptySecs = orchSecs("/nonexistent-personality-test");
    const idSec = emptySecs.find((c) => c.key === "kulo_soul")!;
    const st = { conversationToTicket: { "99": "t1" }, conversationToSubagent: {}, conversationToTopic: {} };
    type RenderIn = Parameters<typeof idSec.render>[0];
    const mkIn = (conversationId: number) => ({ conversationId, read: { snapshot: async () => st } }) as unknown as RenderIn;
    eq(await idSec.render(mkIn(78), ctx), undefined);
    for (const k of ["kulo_soul", "kulo_preferences"]) {
      eq(await emptySecs.find((c) => c.key === k)!.render(mkIn(99), ctx), undefined);
    }
    has(await idSec.render(mkIn(Number(ROOT_CONVERSATION_ID)), ctx), ["You're becoming someone"]);

    const dir = useTempDir("k-pid-");
    writeTree(dir, { "SOUL.md": "用户认可的身份约定正文", "proactive-preferences.md": "用户的免打扰偏好", "extra.md": "无关文档 SECRET_EXTRA" });
    const fSecs = orchSecs(dir);
    const rootIn = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as unknown as RenderIn;
    const idText = await fSecs.find((i) => i.key === "kulo_soul")!.render(rootIn, ctx);
    const prefsText = await fSecs.find((i) => i.key === "kulo_preferences")!.render(rootIn, ctx);
    has(idText, ["用户认可的身份约定正文"]);
    has(prefsText, ["用户的免打扰偏好"]);
    lacks(`${idText}\n${prefsText}`, ["SECRET_EXTRA"]);
  });
});

const [VTX, GW, OD, HOST, DOCS] = ["google-vertex" as const, "kulo-gateway", "official-documentation", "aiplatform.googleapis.com", "https://docs.cloud.google.com"];
const OFF = `https://${HOST}`;
const DOC_URL = `${DOCS}/gemini/platform/models/model-versions?hl=en`;
const [PROJ, NP] = [{ vertexProject: "kulo-proj", vertexLocation: "global" }, { vertexProject: "123456789012", vertexLocation: "us-central1" }];
const P_PATH = "/v1/projects/kulo-proj/locations/global";
const MODEL = "gemini-2.5-pro";
const PUB = `/publishers/google/models/${MODEL}`;
const PUB_LIST = "/v1beta1/publishers/google/models?listAllVersions=true&view=PUBLISHER_MODEL_VIEW_FULL&pageSize=100";
const [PID, REAL_FETCH, probe] = ["api-vp", globalThis.fetch, probeOpenAICompatibleGateway];
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);

const vCfg = (baseUrl = OFF, gw = false, proj = true, ids = [MODEL], def = ids[0]!): KuloModelConfig => {
  const p = proj ? PROJ : {};
  const models = ids.map((id) => ({ id, reasoning: false }));
  return {
    ...resolveHubConfig().model, baseUrl, apiMode: VTX, apiKey: "gw-k",
    defaultProvider: gw ? GW : PID, defaultModel: def, thinkingLevel: "off",
    contextWindow: 100_000, ...(gw ? p : {}), gatewayDisabled: !gw, gatewayModels: models,
    customProviders: gw ? [] : [{ id: PID, name: "V", preset: VTX, api: VTX, baseUrl, ...p, models }],
  };
};
const mkMgr = (model?: KuloModelConfig) => {
  const m = new KuloProviderManager({ stateDir: useTempDir("kulo-v-") });
  if (model) m.syncProviders(model, {});
  return m;
};
function stubDocs(opts: { ids?: string[], status?: number, ct?: string, body?: string } = {}) {
  const docs = vertexPublicCatalogDocuments(opts.ids ?? ["gemini-pub"], ["gemini-prev"]);
  const fn = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    if (u.hostname === "127.0.0.1") return REAL_FETCH(input, init);
    eq([u.origin, u.search], [DOCS, "?hl=en"]);
    const h = new Headers(init?.headers);
    no(h.has("x-goog-api-key") || h.has("Authorization") || h.has("x-goog-user-project"));
    if (opts.status || opts.body !== undefined) {
      return new Response(opts.body ?? "down", { status: opts.status ?? 200, headers: { "Content-Type": opts.ct ?? "text/html" } });
    }
    return new Response(docs.get(u.pathname)!, { headers: { "Content-Type": "text/html" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}
async function mockVertex(initStatus = 200) {
  let status = initStatus;
  const calls: Array<{ method: string, url: string, key?: string, auth?: string, body?: unknown }> = [];
  const okBody = {
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
  const srv = await createMockHttpServer((req) => {
    const k = req.headers["x-goog-api-key"];
    calls.push({
      method: req.method, url: req.url.pathname + req.url.search,
      key: typeof k === "string" ? k : undefined, auth: req.headers.authorization,
      ...(req.text ? { body: req.json() } : {}),
    });
    if (req.method === "GET") return { publisherModels: [{ name: `publishers/google/models/${MODEL}` }] };
    if (req.pathname.includes(":streamGenerateContent") && status === 200) {
      return { status: 200, headers: { "Content-Type": "text/event-stream" }, body: `data: ${JSON.stringify(okBody)}\n\n` };
    }
    return { status, body: status === 200 ? okBody : { error: { code: status, message: "invalid" } } };
  });
  return {
    origin: srv.origin, calls, posts: () => calls.filter((c) => c.method === "POST"),
    reset: (s = 200) => {
      status = s;
      calls.length = 0;
    },
  };
}
const disc = (m: KuloProviderManager, r: Record<string, unknown>) => m.discoverModels({ api: VTX, ...r });
const gen = (m: KuloProviderManager, model: ReturnType<KuloProviderManager["models"]["getModel"]>) =>
  m.models.completeSimple(model!, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { signal: AbortSignal.timeout(2_000) });
const stubVertexEnv = () => {
  const ks = ["KULO_API_KEY", "OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  stubEnv(Object.fromEntries(ks.flatMap((k) => [[k, ""], [k.toLowerCase(), ""]])));
};

describe("Vertex config, URL allowlist, and settings lifecycle", () => {
  beforeEach(stubVertexEnv);
  it("validates URLs, normalizes projects, builds routes, and handles settings rollback/strip", () => {
    for (const u of [OFF, `${OFF}${P_PATH}`, `https://us-central1-${HOST}/v1`, `https://asia-southeast1-${HOST}`]) {
      expect(isOfficialVertexBaseUrl(u), u).toBe(true);
    }
    for (const u of [`http://${HOST}`, `${OFF}:8443`, `${OFF}.evil`, `https://u@${HOST}`, `${OFF}?k=1`, `${OFF}#f`, "bad"]) {
      expect(isOfficialVertexBaseUrl(u), u).toBe(false);
    }
    for (const [inp, out] of [
      [{}, undefined], [{ vertexProject: " ", vertexLocation: "" }, undefined],
      [{ vertexProject: " kulo-proj ", vertexLocation: " global " }, PROJ], [NP, NP],
    ] as const) eq(normalizeVertexConfig(inp), out);

    eq(buildVertexModelBaseUrl(OFF, {}), OFF);
    for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/us-central1"]) {
      eq(buildVertexModelBaseUrl(`${OFF}${s}`, PROJ), `${OFF}${P_PATH}`);
    }
    const badCfg: Array<[unknown, unknown]> = [
      ["kulo-proj", undefined],
      ...[undefined, "", null, 123456789012, "../p", "p/locations/global", "p%2fb", "p?k=1", "Bad Proj"].map((p): [unknown, unknown] => [p, "global"]),
      ...["../g", "g?k=1", "us--c1"].map((l): [unknown, unknown] => ["kulo-proj", l]),
    ];
    for (const [vertexProject, vertexLocation] of badCfg) {
      expect(() => normalizeVertexConfig({ vertexProject, vertexLocation })).toThrow(VertexConfigError);
    }

    const model = { ...vCfg(), ...PROJ };
    const resolved = resolveHubConfig({ stateDir: useTempDir("kulo-vc-"), model });
    mo(resolved.model, { ...PROJ, customProviders: [PROJ] });
    const doc = KuloSettingsDoc.definition.initial();
    hydrateSettingsFromConfig(doc, resolved);
    mo(toPublicSettingsView(doc, "/tmp/id").blocks.model.value, { ...PROJ, customProviders: [PROJ] });
    applySettingsBlockUpdate(doc, "model", 1, { vertexProject: "new-proj", vertexLocation: "us-central1" });
    eq(doc.model.apiKey, "gw-k");
    const rel = structuredClone(doc);
    hydrateSettingsFromConfig(rel, resolved);
    eq(rel.model.vertexProject, "new-proj");
    rollbackSettingsToSnapshot(rel, rel.globalRevision, rel.globalRevision);
    mo(rel.model, PROJ);
    const snap = JSON.stringify(rel);
    expect(() => applySettingsBlockUpdate(rel, "model", rel.revisions.model, { apiMode: VTX, vertexProject: "only", vertexLocation: "" })).toThrow();
    eq(JSON.stringify(rel), snap);
    applySettingsBlockUpdate(rel, "model", rel.revisions.model, {
      apiMode: "openai-responses", vertexProject: "", vertexLocation: "",
      customProviders: [{ ...model.customProviders[0]!, api: "openai-responses" }],
    });
    for (const o of [rel.model, rel.model.customProviders![0]]) {
      eq(["vertexProject" in o!, "vertexLocation" in o!], [false, false]);
    }
  });
});

describe("Vertex public directory, routing, probes, and Hub HTTP routes", () => {
  beforeEach(stubVertexEnv);
  it("discovers public docs anonymously, preserves creds/models, classifies errors, and locks origin", async () => {
    const oauth = makeOAuthCred("a", "r", Date.now() + 60_000);
    let mgr!: KuloProviderManager;
    for (const gw of [false, true]) {
      const fn = stubDocs({ ids: ["gemini-pub"] });
      const m = mkMgr(vCfg(OFF, gw, false, ["g-manual"], "g-manual"));
      const id = gw ? GW : PID;
      if (!gw) {
        mgr = m;
        mo(await m.refreshProvider(id), { authenticated: false, modelCatalogSource: OD, configuredModels: [{ id: "g-manual" }] });
      }
      await m.credentials.modify(id, async () => makeApiKeyCred("saved", { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" }));
      const readSpy = vi.spyOn(m.credentials, "read");
      const r = await disc(m, { providerId: id, apiKey: "draft", vertexProject: "bad/p" });
      mo(r, { ok: true, source: OD, sourceUrl: DOC_URL });
      eq([r.models.every((x) => x.api === VTX), r.models.map((x) => x.id), readSpy.mock.calls.length, fn.mock.calls.length], [
        true, ["gemini-pub", "gemini-prev"], 0, gw ? 3 : 6,
      ]);
      if (!gw) {
        await m.credentials.modify("openai-codex", async () => oauth);
        m.syncProviders(vCfg(OFF, false, false, ["g-manual"], MODEL), {});
        await m.setApiKey(PID, "new-k");
        await m.refreshProvider(PID);
        mo(await m.credentials.read(PID), { key: "new-k", env: { KULO_API_KEY_ORIGIN: OFF, CUSTOM: "kept" } });
        eq([await m.credentials.read("openai-codex"), (await m.models.getAuth(PID))?.auth.apiKey], [oauth, "new-k"]);
        eq(m.models.getModels(PID).map((x) => x.id), expect.arrayContaining(["g-manual", MODEL, "gemini-pub"]));
      }
    }

    for (const [opts, token, checkRefresh] of [
      [{ status: 401 }, "HTTP 401", true],
      [{ status: 503 }, "HTTP 503", true],
      [{ ct: "text/plain", body: "txt" }, "HTML", false],
    ] as const) {
      stubDocs(opts);
      const fail = await disc(mgr, { baseUrl: OFF, apiKey: "k", ...PROJ });
      mo(fail, { ok: false, models: [] });
      has(fail.error, [token]);
      lacks(fail.error, ["认证", "API Key", "权限", "密钥"]);
      if (checkRefresh) {
        has(fail.error, ["官方模型文档"]);
        await expect(mgr.refreshProvider(PID)).rejects.toThrow("官方模型文档");
      }
    }

    vi.unstubAllGlobals();
    const [ep, other] = [await mockVertex(), await mockVertex()];
    mgr.syncProviders(vCfg(ep.origin, false, false), {});
    await mgr.credentials.modify(PID, async () => makeApiKeyCred("3p-k", { KULO_API_KEY_ORIGIN: ep.origin }));
    eq([(await disc(mgr, { providerId: PID })).ok, ep.calls.at(-1)?.key], [true, "3p-k"]);
    await disc(mgr, { providerId: PID, baseUrl: other.origin });
    eq(other.calls.at(-1)?.key, undefined);
  });

  it("probes & streams Express/project Vertex, origin-locks keys, and validates Hub HTTP routes", async () => {
    const [ep, other] = [await mockVertex(), await mockVertex()];
    const pingBody = { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } };
    for (const s of ["", "/v1", "/v1beta1"]) {
      ep.reset(200);
      eq((await probe(vCfg(ep.origin + s, false, false), { apiKey: "vk" })).ok, true);
      eq(ep.calls, [{ method: "POST", url: `${s || "/v1"}${PUB}:generateContent`, key: "vk", auth: undefined, body: pingBody }]);
    }
    ep.reset(200);
    const mgr = mkMgr(vCfg(ep.origin, false, false));
    await mgr.setApiKey(PID, "vk");
    const out = await gen(mgr, mgr.models.getModel(PID, MODEL));
    eq(out.stopReason, "stop");
    expect(out.content).toContainEqual({ type: "text", text: "ok" });
    eq(ep.posts(), [oc({ url: `/v1${PUB}:streamGenerateContent?alt=sse`, key: "vk", auth: undefined })]);

    ep.reset(403);
    const bad = await probe(vCfg(ep.origin, false, false), { apiKey: "bad" });
    eq([bad.ok, Boolean(bad.rawDetail?.includes("403")), ep.calls.length], [false, true, 1]);
    ep.reset(401);
    stubEnv({ KULO_API_KEY: "env-k", OPENAI_API_KEY: "oa-env" });
    mo(await probe(vCfg(OFF, false, false), { baseUrl: ep.origin }), { ok: false, title: "需要重新输入接口密钥" });
    eq(ep.calls[0]?.key ?? ep.calls[0]?.auth, undefined);

    ep.reset(200);
    eq((await probe(vCfg(ep.origin), { model: MODEL }, undefined, { api: VTX, baseUrl: ep.origin, model: MODEL, ...PROJ })).ok, true);
    mo(ep.calls[0], { url: `${P_PATH}${PUB}:generateContent`, key: undefined });

    for (const gw of [false, true]) {
      ep.reset(200);
      const init = { ...vCfg(ep.origin, gw), apiKey: undefined };
      const m = mkMgr(init);
      const id = gw ? GW : PID;
      await m.setApiKey(id, "vk");
      const oldM = m.models.getModel(id, MODEL)!;
      eq(oldM.baseUrl, `${ep.origin}${P_PATH}`);
      const patch = (b: KuloModelConfig, p: Record<string, unknown>) =>
        (gw ? { ...b, ...p } : { ...b, customProviders: [{ ...b.customProviders[0]!, ...p }] });
      const next = patch(init, NP);
      m.syncProviders(next, {});
      eq([(await m.models.getAuth(id))?.auth.apiKey, (await gen(m, oldM)).stopReason], ["vk", "stop"]);
      eq(ep.posts(), [oc({ url: `/v1/projects/123456789012/locations/us-central1${PUB}:streamGenerateContent?alt=sse`, key: "vk" })]);
      for (const s of ["", "/v1", "/v1beta1", "/v1/projects/old/locations/global"]) {
        await disc(m, { providerId: id, baseUrl: `${ep.origin}${s}`, ...NP });
      }
      ok(ep.calls.filter((c) => c.method === "GET").every((c) => c.url === PUB_LIST && !c.auth));
      m.syncProviders(patch(next, { baseUrl: other.origin }), {});
      eq((await m.resolveProbeApiKey(id, other.origin)) ?? (await m.models.getAuth(id)), undefined);
    }

    ep.reset(200);
    const pubId = "api-vpub";
    const base = vCfg(ep.origin);
    const hub = await openTestHub({
      config: {
        stateDir: useTempDir("kulo-vh-"), enableLocalEnv: false, authToken: HUB_TEST_ADMIN_TOKEN,
        memory: { ...resolveHubConfig().memory, enabled: false },
        model: { ...base, apiKey: "", customProviders: [...base.customProviders, { id: pubId, name: "Pub", preset: VTX, api: VTX, baseUrl: OFF, models: [{ id: MODEL }] }] },
      },
    });
    const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    registerCleanup(async () => {
      try {
        await srv.close();
      } finally {
        await hub.close();
      }
    });
    const api = createHubApiClient(srv.url, HUB_TEST_ADMIN_TOKEN);
    const post = (p: string, b?: unknown) => api.post<Record<string, any>>(p, b);

    const fn = stubDocs({ ids: ["gemini-http"] });
    const pub = await post("/api/providers/discover-models", { providerId: pubId, api: VTX, vertexProject: "bad/p" });
    mo(pub.data, { ok: true, source: OD, sourceUrl: DOC_URL });
    const ms = pub.data.models as Array<{ id: string, api: string }>;
    eq([pub.status, ms.map((m) => m.id), ms.every((m) => m.api === VTX), fn.mock.calls.filter(([u]) => String(u).includes("docs.cloud")).length], [
      200, ["gemini-http", "gemini-prev"], true, 3,
    ]);
    eq([(await post(`/api/providers/${pubId}/vertex-catalog-auth`)).status, (await api.del(`/api/providers/${pubId}/vertex-catalog-auth`)).status], [404, 404]);

    vi.unstubAllGlobals();
    await hub.setProviderApiKey(PID, "saved-vk");
    eq((await post("/api/providers/discover-models", { providerId: PID, api: VTX, ...PROJ })).data.models.map((m: { id: string }) => m.id), [MODEL]);
    eq((await post("/api/providers/discover-models", { api: VTX, baseUrl: ep.origin, vertexProject: "kulo-proj" })).status, 400);
    const pRes = await post("/api/model/probe", { providerId: PID, model: MODEL, vertexProject: "proj-2", vertexLocation: "us-central1" });
    eq([pRes.status, pRes.data.ok], [200, true]);
    mo(ep.posts().at(-1), { url: `/v1/projects/proj-2/locations/us-central1${PUB}:generateContent`, key: "saved-vk" });
    eq((await post("/api/model/probe", { providerId: PID, model: MODEL, vertexProject: "../bad", vertexLocation: "global" })).status, 400);
  });
});
