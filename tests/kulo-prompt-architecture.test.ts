import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Harness, ROOT_CONVERSATION_ID, createRegistry, defineExtension, type ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  HISTORICAL_DEFAULT_ROLE_TEXTS as HIST_ROLES, areInternalRolesAtDefaults, defaultRolePresets,
  localizeDefaultRolePreset, resolveRolePresetFromPool, type IdentityRead, type RolePreset,
} from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { KULO_IDENTITY_TEMPLATES as TPL_EN, KULO_IDENTITY_TEMPLATES_ZH as TPL_ZH } from "../packages/hub/src/identity-files.js";
import {
  DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS, VOICE_FALLBACK_INSTRUCTIONS, buildPhilosophyPrompt,
  buildSettingsAssistantPrompt, buildVoiceCallInstructions, createOrchestratorSections,
} from "../packages/hub/src/prompts.js";
import { composeSubagentInstructions, composeWorkerInstructions } from "../packages/hub/src/prompts/worker.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/recent-work.js";
import {
  KuloSettingsDoc, applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import {
  collectContextTools, contentText, createHubFixture, createScriptedModels,
  reportTurn, textTurn, toolTurn, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
});
afterEach(() => vi.restoreAllMocks());

const secsOf = (r: TranscriptContext): Record<string, string> =>
  Object.assign({}, ...r.messages.flatMap((m) => (m.role === "system" ? [m.sections ?? {}] : [])));
const secOrder = (r: TranscriptContext) =>
  r.messages.flatMap((m) => (m.role === "system" && m.sections ? Object.keys(m.sections) : []));
const toolsOf = (r: TranscriptContext) => [...collectContextTools(r)];
const expectHas = (s: string | undefined, items: string[]) => {
  for (const x of items) expect(s).toContain(x);
};
const expectLacks = (s: string | undefined, items: string[]) => {
  for (const x of items) expect(s).not.toContain(x);
};
const expectNoTools = (list: string[], bad: string[]) => {
  for (const b of bad) expect(list).not.toContain(b);
};
const sysChars = (r: TranscriptContext) =>
  r.messages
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
    prefix: "kulo-p-", provider: "prompt-test", modelId: "test", ...rest,
    respond: (req) => {
      reqs.push(structuredClone(req));
      return reply ? reply(req) : textTurn("OK");
    },
  });
  return { ...f, reqs };
}

function makeSettings(patch: Partial<KuloDurableSettings> = {}): KuloDurableSettings {
  const doc = KuloSettingsDoc.definition.initial();
  hydrateSettingsFromConfig(doc, resolveHubConfig({}));
  return { ...doc, ...patch };
}

const orchSecs = (dir: string, extra: Partial<Parameters<typeof createOrchestratorSections>[0]> = {}) =>
  createOrchestratorSections({
    getIdentityDir: () => dir, getRoles: () => ({}), getEnvs: () => [],
    getMemoryConfig: () => resolveHubConfig({}).memory, ...extra,
  });

describe("Prompt architecture, budgets, bilingual Hub, and audience pruning", () => {
  it("enforces section order, tools, budgets, bilingual HTTP/live switching, toggles, and compaction focus", async () => {
    const isComp = (r: TranscriptContext) =>
      r.messages[0]?.role === "system" && typeof r.messages[0].content === "string"
        && r.messages[0].content.startsWith("You are a context summarization assistant.");
    let longReply = false;
    const f = await promptHub({
      enableLocalEnv: true,
      scripted: { models: [{ id: "test", contextWindow: 8_000 }] },
      reply: (req) => isComp(req)
        ? textTurn("## Goal\nTest\n## Next Steps\n1. Continue")
        : textTurn(longReply ? "Ack " + "detail ".repeat(400) : "Hello!"),
    });

    await (await f.hub.sendUserMessage("Hello")).wait(ctx);
    const first = f.reqs.find((r) => Boolean(secsOf(r).kulo_orchestrator))!;
    expect(secOrder(first)).toEqual([
      "kulo_identity", "kulo_orchestrator", "kulo_relationship", "kulo_memory",
      "kulo_roles", "kulo_skills", "kulo_envs", "kulo_projects",
    ]);
    const uText = contentText(first.messages.find((m) => m.role === "user")?.content);
    expect(uText).toMatch(
      /\[KULO_MESSAGE_SOURCE\]\n\{.*"sentAt":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}","weekday":"(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)"/,
    );
    const sec = secsOf(first);
    expect(sec.kulo_memory).toContain("Long-Term Memory (Built-in)");
    const hiddenSecs = [
      "kulo_media", "kulo_content", "kulo_voice",
      "kulo_history", "kulo_customization", "kulo_connections",
    ];
    for (const k of hiddenSecs) expect(sec[k]).toBeUndefined();
    expectLacks(Object.values(sec).join("\n"), ["kulo_board", "kulo_wait"]);
    expect(sec.kulo_skills).toContain("genui-cards");

    const tools = toolsOf(first);
    expect(tools).toHaveLength(21);
    expect(tools).toEqual(expect.arrayContaining([
      "kulo_dispatch", "kulo_steer", "kulo_stop", "kulo_status", "web_fetch", "web_search",
      "read", "write", "edit", "bash", "tool_search", "kulo_ui_show", "kulo_skill_read",
      "kulo_memory_recall", "kulo_memory_retain", "kulo_inspect_asset", "kulo_history_search",
      "kulo_history_read", "kulo_apple_health", "kulo_home_assistant", "kulo_lark_bridge",
    ]));
    expectNoTools(tools, ["kulo_health_write", "kulo_ui_diagram", "kulo_synthesize_speech"]);
    const callable = (await f.hub.rootConversation.agent(ctx)).callable.map((t) => t.name);
    expectNoTools(callable, ["kulo_skill_materialize", "kulo_device_invite", "kulo_synthesize_speech"]);
    expect(callable.some((t) => t.startsWith("hindsight_"))).toBe(false);
    const sLen = sysChars(first);
    const tLen = toolSchemaChars(first);
    expect(sLen).toBeGreaterThan(2_000);
    expect(sLen).toBeLessThan(11_000);
    expect(tLen).toBeGreaterThan(3_000);
    expect(tLen).toBeLessThan(21_000);
    expect(sLen + tLen).toBeLessThan(30_500);

    const { api } = await f.startHttpServer();
    const zhId = await api.get<IdentityRead>("/api/personality/identity?lang=zh-CN");
    expect(zhId).toMatchObject({
      status: 200,
      data: { exists: false, content: TPL_ZH["identity-agreement.md"] },
    });
    const tplRoutes: Array<[string, string]> = [
      ["/api/personality/identity?lang=en", TPL_EN["identity-agreement.md"]],
      ["/api/identity/file?file=relationship.md&lang=zh-CN", TPL_ZH["relationship.md"]],
      ["/api/identity/file?file=relationship.md&lang=en", TPL_EN["relationship.md"]],
      ["/api/personality/identity/preset?lang=zh-CN", TPL_ZH["identity-agreement.md"]],
      ["/api/personality/identity/preset?lang=en", TPL_EN["identity-agreement.md"]],
    ];
    for (const [rt, exp] of tplRoutes) {
      expect((await api.get<{ content: string }>(rt)).data.content).toBe(exp);
    }

    const setLang = async (language: "zh-CN" | "en", msg: string) => {
      const pres = f.hub.getSettingsView().blocks.presentation;
      await f.hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, language });
      await (await f.hub.sendUserMessage(msg)).wait(ctx);
      return secsOf(f.reqs.at(-1)!);
    };
    const sZh = await setLang("zh-CN", "你好");
    expect(sZh.kulo_identity).toContain("# 身份约定");
    expectHas(sZh.kulo_orchestrator, ["internal thinking/reasoning", "defaulting to Chinese"]);
    expect(sZh.kulo_roles).toContain("侦察员");
    const sEn = await setLang("en", "Hello");
    expect(sEn.kulo_identity).toContain("# Identity Agreement");
    expectHas(sEn.kulo_orchestrator, ["internal thinking/reasoning", "defaulting to English"]);
    expect(sEn.kulo_roles).toContain("Scout");
    const customDoc = "# Custom Identity\nKeep my own exact wording.\n";
    await f.hub.identityFiles.save({
      file: "identity-agreement.md",
      expected: zhId.data.version,
      content: customDoc,
      summary: "Save",
      dualSignConfirmed: true,
    });
    for (const lang of ["zh-CN", "en"]) {
      const res = await api.get<IdentityRead>(`/api/personality/identity?lang=${lang}`);
      expect(res.data.content).toBe(customDoc);
    }

    await f.hub.memoryRuntime.builtinMemory.setEnabled(false, 1, ctx);
    await (await f.hub.sendUserMessage("关闭后再测")).wait(ctx);
    const off = f.reqs.at(-1)!;
    expect(secsOf(off).kulo_memory).toBeFalsy();
    expect(toolsOf(off)).toHaveLength(19);
    expectNoTools(toolsOf(off), ["kulo_memory_recall", "kulo_memory_retain"]);

    const vs = await f.hub.voice.snapshot();
    await f.hub.voice.configure({
      expectedRevision: vs.revision,
      tts: {
        enabled: true, provider: "minimax-cn", modelId: "speech-2.8-turbo",
        voice: "male-qn-qingse", speed: vs.tts.speed, apiKey: "sk-tts-live-key-1234567890",
      },
    });
    longReply = true;
    await (await f.hub.sendUserMessage("After TTS")).wait(ctx);
    expect((await f.hub.rootConversation.agent(ctx)).deferred.map((t) => t.name)).toContain("kulo_synthesize_speech");
    for (let i = 0; i < 10; i++) await (await f.hub.sendUserMessage(`T${i} ${"context ".repeat(600)}`)).wait(ctx);
    const taskId = await f.hub.rootConversation.compact(undefined, ctx);
    expect((await f.hub.harness.waitForTask(taskId, ctx)).state.outcome.status).toBe("completed");
    const compReq = f.reqs.find(isComp);
    expect(compReq).toBeDefined();
    expect(JSON.stringify(compReq!.messages[1])).toContain(DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS);
  });

  it("prunes cross-audience tools on Workers/Subagents and respects legacy instructions", async () => {
    let spawned = false;
    const f = await promptHub({
      enableLocalEnv: true,
      reply: (req) => {
        const tools = toolsOf(req);
        if (tools.includes("kulo_subagent") && !spawned) {
          spawned = true;
          return toolTurn("kulo_subagent", {
            tasks: [{ name: "auth-scout", role: "临时工", goal: "Inspect auth", scope: "packages/protocol only" }],
          });
        }
        return tools.includes("kulo_report") ? reportTurn("Done.") : textTurn("Subagent done.");
      },
    });
    const ticket = await f.hub.dispatchTicket({
      commandId: "arch-mandate", title: "Arch", goal: "Verify",
      scope: "packages/protocol and packages/hub", acceptance: "All checks verified", role: "architect",
    });
    await waitFor(async () => {
      const cur = (await f.hub.getBoardSnapshot(ctx)).tickets.find((t) => t.id === ticket.id);
      return cur?.status === "ready" ? cur : null;
    }, 10_000);
    const wReq = f.reqs.find((r) => toolsOf(r).includes("kulo_report"))!;
    expect(secOrder(wReq)[0]).toBe("kulo_worker_mandate");
    expect(secsOf(wReq).kulo_worker_mandate).toContain("All checks verified");
    expect(secsOf(wReq).kulo_skills).toBeDefined();
    expect(secsOf(wReq).kulo_skills).not.toContain("genui-cards");
    expect(secsOf(wReq).instructions).toBeUndefined();
    const wTools = toolsOf(wReq);
    expect(wTools).toContain("tool_search");
    const st = (await f.hub.harness.snapshot(KuloStateDoc, ctx))!;
    const wConv = (await f.hub.harness.conversation(st.tickets[ticket.id]!.workerConversationId as ConversationId, ctx))!;
    const wAgent = await wConv.agent(ctx);
    expect(wAgent.deferred.map((t) => t.name)).toEqual(expect.arrayContaining(["kulo_skill_materialize", "kulo_publish_asset"]));
    const wBad = ["kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset", "kulo_synthesize_speech"];
    expectNoTools(wTools, wBad);
    expectNoTools(wAgent.callable.map((t) => t.name), wBad);
    const subReq = f.reqs.find((r) => !toolsOf(r).includes("kulo_report") && Boolean(secsOf(r).kulo_worker_mandate))!;
    const subM = secsOf(subReq).kulo_worker_mandate;
    expectHas(subM, ["Subagent Mandate", "Scout", "Sub-task Narrowed Scope: packages/protocol only"]);
    expectLacks(subM, ["kulo_subagent", "kulo_report"]);
    const subBad = [
      "kulo_report", "kulo_subagent", "kulo_wait",
      "kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset",
    ];
    expectNoTools(toolsOf(subReq), subBad);
    await wConv.configure({ instructions: "LEGACY_PRE_UPGRADE_MANDATE" }, ctx);
    const resolved = await wConv.agent(ctx);
    const sec = resolved.sections.find((s) => s.key === "kulo_worker_mandate")!;
    const legacyOut = await sec.render(
      { conversationId: wConv.id, agent: resolved, env: undefined, shown: {}, read: f.hub.harness },
      ctx,
    );
    expect(legacyOut).toBeUndefined();
  });

  it("enforces self-reference, bilingual prompts/roles, recent-work isolation, and V1-V5 migration", () => {
    const main = buildPhilosophyPrompt("Kulo", "zh-CN");
    const mainEn = buildPhilosophyPrompt("Kulo", "en");
    const renamed = buildPhilosophyPrompt("小墨", "zh-CN");
    const sConn = buildSettingsAssistantPrompt({ promptContext: "activeModule=connections", module: "connections" });
    const voice = buildVoiceCallInstructions({ agentName: "Kulo", personaSections: [], recalledMemory: "none" });
    for (const s of [main, renamed, sConn, voice, VOICE_FALLBACK_INSTRUCTIONS]) {
      expect(s).not.toMatch(/assistant in Kulo|voice interface of Kulo|operating in Kulo's/i);
      expect(s).toMatch(/unified first person|unified first-person/i);
    }
    expectHas(main, ["You are Kulo, the user's personal assistant", "internal thinking/reasoning", "defaulting to Chinese"]);
    expect(main).toMatch(/never split yourself from Kulo/i);
    expectHas(mainEn, ["internal thinking/reasoning", "defaulting to English"]);
    expect(renamed).toContain("You are 小墨, the user's personal assistant");
    expect(sConn).toContain("kulo_assistant_read");
    const sMod = buildSettingsAssistantPrompt({ promptContext: "activeModule=models", module: "models" });
    expectHas(sMod, ["kulo_assistant_read", "kulo_assistant_configure", "kulo_settings_read(section='models')"]);
    expect(TPL_ZH["identity-agreement.md"]).toContain("统一身份表述");
    expect(TPL_EN["identity-agreement.md"]).toContain("Unified self-reference");

    const enR = defaultRolePresets("en");
    const zhR = defaultRolePresets("zh-CN");
    const wTk = { id: "T-1", title: "Check", goal: "Inspect", scope: "packages/hub", envId: "local", workspaceDir: "/tmp/ws", scratchDir: "/tmp/sc" };
    expectHas(composeWorkerInstructions(wTk, enR.scout, { roles: enR, language: "zh-CN" }), [
      "internal thinking/reasoning", "defaulting to Chinese", "侦察员", "专注于快速、高信噪比的代码侦察与事实核查",
    ]);
    expectHas(composeWorkerInstructions(wTk, enR.scout, { roles: enR, language: "en" }), [
      "defaulting to English", "Scout", "Focus on fast, high-signal reconnaissance",
    ]);
    const cScout: RolePreset = { ...enR.scout!, label: "My Custom Scout", prompt: "Always inspect SQL schemas first." };
    expectHas(composeWorkerInstructions(wTk, cScout, { roles: enR, language: "zh-CN" }), ["My Custom Scout", "Always inspect SQL schemas first."]);
    expectHas(composeSubagentInstructions({
      parentTicket: wTk, subagentId: "s-1", subagentName: "scout-1", rolePreset: enR.scout, roleId: "scout", effectiveReadOnly: true, language: "zh-CN",
    }), ["internal thinking/reasoning", "侦察员"]);
    expect(Object.keys(zhR)).toEqual(Object.keys(enR));
    expect(areInternalRolesAtDefaults(enR)).toBe(true);
    expect(areInternalRolesAtDefaults(zhR)).toBe(true);
    expect(areInternalRolesAtDefaults({ ...enR, scout: zhR.scout!, coder: { ...enR.coder!, label: zhR.coder!.label } })).toBe(true);
    const cCoder = { ...enR.coder!, prompt: "Custom TDD." };
    expect(areInternalRolesAtDefaults({ ...enR, coder: cCoder })).toBe(false);
    expect(localizeDefaultRolePreset(cCoder, "zh-CN")).toMatchObject({ label: "开发者", whenToUse: zhR.coder!.whenToUse, prompt: "Custom TDD." });

    const doc = makeSettings();
    const basePres = { agentName: "Kulo", workbenchName: "Kulo's table" };
    applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      ...basePres,
      language: "zh-CN",
    });
    expect(doc.presentation.language).toBe("zh-CN");
    applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo Pro",
      workbenchName: "Kulo's table",
    });
    expect(doc.presentation).toEqual({
      agentName: "Kulo Pro",
      workbenchName: "Kulo's table",
      language: "zh-CN",
    });
    expect(() => applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo Pro",
      workbenchName: "Kulo's table",
      language: "fr",
    })).toThrow();

    const tk = (id: string, originTopicId: string, originConversationId: number, extra = {}) => ({
      id, commandId: id, title: id, goal: id, scope: "s", status: "running" as const, role: "coder", envId: "local",
      workspaceDir: "/" + id, workerConversationId: 100 + originConversationId, originTopicId, originConversationId,
      runEpoch: 1, createdAt: 1, updatedAt: 1, ...extra,
    });
    const top = (id: string, conversationId: number, extra = {}) => ({ id, conversationId, title: id, createdAt: 1, updatedAt: 1, ...extra });
    const proj = (id: string, extra = {}) => ({
      id, name: id, deviceId: "local", workspaceDir: "/" + id, directoryId: id, grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1, ...extra,
    });
    const state = {
      conversationToTicket: {}, conversationToSubagent: {},
      conversationToTopic: { "1": "root", "10": "t-a", "11": "t-b", "20": "t-p1", "30": "t-del" },
      topics: {
        root: top("root", 1, { master: true }), "t-a": top("t-a", 10), "t-b": top("t-b", 11),
        "t-p1": top("t-p1", 20, { projectId: "p1" }), "t-del": top("t-del", 30, { projectId: "p-del" }),
      },
      tickets: { "T-A": tk("T-A", "t-a", 10), "T-P1": tk("T-P1", "t-p1", 20, { projectId: "p1" }) },
      slots: { holders: [], max: 3 },
    };
    const projects = { projects: { p1: proj("p1"), "p-del": proj("p-del", { deletedAt: 99 }) }, cancellations: {} };
    const settings = {
      conversationId: 50,
      conversations: { "50": { view: { topicId: "settings-50", title: "S", createdAt: 1, updatedAt: 1 }, actions: [], turnContext: null, observedRevisions: {} } },
      actions: [], turnContext: null, observedRevisions: {},
    };
    const rows: Array<[number, string[], string[]]> = [
      [1, ["T-A", "T-P1"], ["kulo_board"]], [50, ["T-A", "T-P1"], []], [10, ["T-A"], ["T-P1"]],
      [11, ["No active or recent tickets in scope."], ["T-A", "T-P1"]], [20, ["T-P1"], ["T-A"]],
      [30, ["project linked to this conversation is unavailable"], ["T-A", "T-P1"]],
    ];
    for (const [conversationId, has, lacks] of rows) {
      const c = buildRecentWorkSnapshot({ state: state as never, projects: projects as never, settings: settings as never, conversationId }).content;
      expectHas(c, has);
      expectLacks(c, lacks);
    }

    const config = resolveHubConfig({});
    expect(enR.writer!.readOnly).toBe(false);
    expect(resolveRolePresetFromPool(enR, "临时工").roleId).toBe("scout");
    expect(resolveRolePresetFromPool(enR, "检验员").roleId).toBe("checker");
    const hist = (id: "scout" | "writer" | "coder", i: number, li = i, extra: Partial<RolePreset> = {}): RolePreset => ({
      ...enR[id]!, label: HIST_ROLES[id]!.labels[li]!,
      whenToUse: HIST_ROLES[id]!.whenToUse[i]!, prompt: HIST_ROLES[id]!.prompts[i]!, ...extra,
    });
    const scout = hist("scout", 0, 0, {
      enabled: false, readOnly: false, allowSubagents: true,
      provider: "openai", modelId: "gpt-custom", thinkingLevel: "high",
    });
    const coder: RolePreset = {
      ...enR.coder!,
      label: "我的专属开发",
      whenToUse: HIST_ROLES.coder!.whenToUse[0]!,
      prompt: "TDD中文。",
      readOnly: true,
    };
    const rolesV3 = { ...enR, scout, coder };
    const base = makeSettings();
    const persisted = makeSettings({
      rolesMigratedV2: true, rolesMigratedV3: true, rolesMigratedV4: false, rolesMigratedV5: false,
      globalRevision: 2, revisions: { ...base.revisions, roles: 2 }, roles: structuredClone(rolesV3),
      snapshots: [{
        revision: 2, block: "roles", summary: "prior", savedAt: 1,
        previousState: {
          presentation: base.presentation,
          executor: base.executor,
          roles: structuredClone(rolesV3),
          model: config.model,
          identityDirectory: "",
          memory: config.memory,
        },
      }],
    });
    hydrateSettingsFromConfig(persisted, config);
    expect(persisted).toMatchObject({ rolesMigratedV4: true, rolesMigratedV5: true });
    expect(persisted.roles.scout).toMatchObject({
      label: enR.scout!.label, whenToUse: enR.scout!.whenToUse, prompt: enR.scout!.prompt,
      enabled: false, readOnly: false, allowSubagents: true, provider: "openai", modelId: "gpt-custom", thinkingLevel: "high",
    });
    expect(persisted.roles.coder).toMatchObject({ label: "我的专属开发", prompt: "TDD中文。", whenToUse: enR.coder!.whenToUse, readOnly: true });
    rollbackSettingsToSnapshot(persisted, 2, 2, config.memory);
    expect(persisted.roles.scout).toMatchObject({ prompt: enR.scout!.prompt, readOnly: false });
    expect(persisted.roles.coder!.prompt).toBe("TDD中文。");

    const v4 = makeSettings({
      rolesMigratedV2: true, rolesMigratedV3: true, rolesMigratedV4: true, rolesMigratedV5: false,
      roles: {
        ...enR,
        writer: hist("writer", 1),
        coder: hist("coder", 2, 0),
        architect: { ...enR.architect!, prompt: "自定义架构。" },
      },
    });
    hydrateSettingsFromConfig(v4, config);
    expect(v4.rolesMigratedV5).toBe(true);
    expect(v4.roles.writer).toMatchObject({ whenToUse: enR.writer!.whenToUse, prompt: enR.writer!.prompt });
    expect(v4.roles.coder).toMatchObject({ whenToUse: enR.coder!.whenToUse, prompt: enR.coder!.prompt });
    expect(v4.roles.architect!.prompt).toBe("自定义架构。");
  });

  it("keeps transcript prefix cache, appends only changed sections, and guards identity files", async () => {
    const reqs: TranscriptContext[] = [];
    const scripted = createScriptedModels({
      modelId: "cache-model",
      respond: (req) => {
        reqs.push(structuredClone(req));
        return textTurn("已收到。");
      },
    });
    let rel = "偏好简短交流。";
    const ext = defineExtension({
      name: "test-personality-prompt",
      sections: orchSecs("/nonexistent-personality-test", {
        getPersonalityContext: async () => ({ identityAgreement: "身份：Kulo。", relationship: rel, recentWorkEnabled: false }),
      }),
    });
    const reg = createRegistry();
    reg.install(ext);
    const harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry: reg }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, { agent: { model: { provider: "openai", modelId: "cache-model" }, extensions: [ext], thinkingLevel: "off" } });
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    }, ctx);
    const send = async (content: string) => {
      await conv.submit({ type: "input", content }, ctx);
      await conv.waitForIdle(ctx);
    };
    await send("r1");
    await send("r2");
    rel = "偏好简短并给例子。";
    await send("r3");
    expect(reqs).toHaveLength(3);
    for (let i = 1; i < reqs.length; i++) {
      const prev = reqs[i - 1]!.messages;
      expect(reqs[i]!.messages.slice(0, prev.length)).toEqual(prev);
    }
    const sysSecs = (r: TranscriptContext) => r.messages.filter((m) => m.role === "system").map((m) => m.sections ?? {});
    expect(sysSecs(reqs[0]!)).toHaveLength(1);
    expect(sysSecs(reqs[1]!)).toHaveLength(1);
    expect(sysSecs(reqs[2]!)).toHaveLength(2);
    expect(Object.keys(sysSecs(reqs[2]!)[1]!)).toEqual(["kulo_relationship"]);
    expectHas(JSON.stringify(reqs[0]), ["kulo_identity", "kulo_relationship"]);
    expect(JSON.stringify(reqs[0])).not.toContain("kulo_recent_work");

    const emptySecs = orchSecs("/nonexistent-personality-test");
    const idSec = emptySecs.find((c) => c.key === "kulo_identity")!;
    const st = { conversationToTicket: { "99": "t1" }, conversationToSubagent: {}, conversationToTopic: {} };
    type RenderIn = Parameters<typeof idSec.render>[0];
    const mkIn = (conversationId: number) => ({ conversationId, read: { snapshot: async () => st } }) as unknown as RenderIn;
    expect(await idSec.render(mkIn(78), ctx)).toBeUndefined();
    for (const k of ["kulo_identity", "kulo_relationship"]) {
      expect(await emptySecs.find((c) => c.key === k)!.render(mkIn(99), ctx)).toBeUndefined();
    }
    expect(await idSec.render(mkIn(Number(ROOT_CONVERSATION_ID)), ctx)).toContain("persistent personal assistant");

    const dir = useTempDir("kulo-prompt-identity-");
    fs.writeFileSync(path.join(dir, "identity-agreement.md"), "用户认可的身份约定正文");
    fs.writeFileSync(path.join(dir, "relationship.md"), "用户的称呼偏好");
    fs.writeFileSync(path.join(dir, "extra.md"), "无关文档 SECRET_EXTRA");
    const fSecs = orchSecs(dir);
    const rootIn = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as unknown as RenderIn;
    const idText = await fSecs.find((i) => i.key === "kulo_identity")!.render(rootIn, ctx);
    const relText = await fSecs.find((i) => i.key === "kulo_relationship")!.render(rootIn, ctx);
    expect(idText).toContain("用户认可的身份约定正文");
    expect(relText).toContain("用户的称呼偏好");
    expect(`${idText}\n${relText}`).not.toContain("SECRET_EXTRA");
  });
});
