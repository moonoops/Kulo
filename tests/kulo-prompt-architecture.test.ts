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
import { DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS } from "../packages/hub/src/prompts/events-and-jobs.js";
import { VOICE_FALLBACK_INSTRUCTIONS, buildSettingsAssistantPrompt, buildVoiceCallInstructions } from "../packages/hub/src/prompts/surfaces.js";
import { buildPhilosophyPrompt, createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { composeSubagentInstructions, composeWorkerInstructions } from "../packages/hub/src/prompts/worker.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/task-boards.js";
import {
  KuloSettingsDoc, applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import {
  collectContextTools, contentText, createHubFixture, createScriptedModels,
  reportTurn, sendAndWait, textTurn, toolTurn, waitForTicketStatus, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, writeTree } from "./helpers/temp-env.js";

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
});
afterEach(() => vi.restoreAllMocks());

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
  it("enforces order, tools, budgets, bilingual Hub, toggles, compaction", async () => {
    const isComp = (r: TranscriptContext) =>
      r.messages[0]?.role === "system" && typeof r.messages[0].content === "string"
        && r.messages[0].content.startsWith("You are a context summarization assistant.");
    let longReply = false;
    const f = await promptHub({
      enableLocalEnv: true, scripted: { models: [{ id: "test", contextWindow: 8_000 }] },
      reply: (req) => (isComp(req)
        ? textTurn("## Goal\nTest\n## Next Steps\n1. Continue")
        : textTurn(longReply ? "Ack " + "detail ".repeat(400) : "Hello!")),
    });
    await sendAndWait(f.hub, "Hello");
    const first = f.reqs.find((r) => Boolean(secsOf(r).kulo_orchestrator))!;
    eq(secOrder(first), [
      "kulo_identity", "kulo_orchestrator", "kulo_relationship", "kulo_memory",
      "kulo_roles", "kulo_skills", "kulo_envs", "kulo_projects",
    ]);
    const uTxt = contentText(first.messages.find((m) => m.role === "user")?.content);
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
    eq(tools.length, 21);
    eq(tools, expect.arrayContaining([
      "kulo_dispatch", "kulo_steer", "kulo_stop", "kulo_status", "web_fetch", "web_search",
      "read", "write", "edit", "bash", "tool_search", "kulo_ui_show", "kulo_skill_read",
      "kulo_memory_recall", "kulo_memory_retain", "kulo_inspect_asset", "kulo_history_search",
      "kulo_history_read", "kulo_apple_health", "kulo_home_assistant", "kulo_lark_bridge",
    ]));
    noTools(tools, ["kulo_health_write", "kulo_ui_diagram", "kulo_synthesize_speech"]);
    const callable = (await f.hub.rootConversation.agent(ctx)).callable.map((t) => t.name);
    noTools(callable, ["kulo_skill_materialize", "kulo_device_invite", "kulo_synthesize_speech"]);
    no(callable.some((t) => t.startsWith("hindsight_")));
    const [sLen, tLen] = [sysChars(first), toolSchemaChars(first)];
    ok(sLen > 2_000, sLen < 11_000, tLen > 3_000, tLen < 21_000, sLen + tLen < 30_500);

    const { api } = await f.startHttpServer();
    const zhId = await api.get<IdentityRead>("/api/personality/identity?lang=zh-CN");
    mo(zhId, { status: 200, data: { exists: false, content: TPL_ZH["identity-agreement.md"] } });
    for (const [rt, exp] of [
      ["/api/personality/identity?lang=en", TPL_EN["identity-agreement.md"]],
      ["/api/identity/file?file=relationship.md&lang=zh-CN", TPL_ZH["relationship.md"]],
      ["/api/identity/file?file=relationship.md&lang=en", TPL_EN["relationship.md"]],
      ["/api/personality/identity/preset?lang=zh-CN", TPL_ZH["identity-agreement.md"]],
      ["/api/personality/identity/preset?lang=en", TPL_EN["identity-agreement.md"]],
    ] as const) eq((await api.get<{ content: string }>(rt)).data.content, exp);

    for (const [language, msg, idHdr, langHint, roleTxt] of [
      ["zh-CN", "你好", "# 身份约定", "defaulting to Chinese", "侦察员"],
      ["en", "Hello", "# Identity Agreement", "defaulting to English", "Scout"],
    ] as const) {
      const pres = f.hub.getSettingsView().blocks.presentation;
      await f.hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, language });
      await sendAndWait(f.hub, msg);
      const s = secsOf(f.reqs.at(-1)!);
      has(s.kulo_identity, [idHdr]);
      has(s.kulo_orchestrator, ["internal thinking/reasoning", langHint]);
      has(s.kulo_roles, [roleTxt]);
    }
    const customDoc = "# Custom Identity\nKeep my own exact wording.\n";
    await f.hub.identityFiles.save({
      file: "identity-agreement.md", expected: zhId.data.version, content: customDoc, summary: "Save", dualSignConfirmed: true,
    });
    for (const lang of ["zh-CN", "en"]) {
      eq((await api.get<IdentityRead>(`/api/personality/identity?lang=${lang}`)).data.content, customDoc);
    }

    await f.hub.memoryRuntime.builtinMemory.setEnabled(false, 1, ctx);
    await sendAndWait(f.hub, "关闭后再测");
    const off = f.reqs.at(-1)!;
    no(Boolean(secsOf(off).kulo_memory));
    eq(toolsOf(off).length, 19);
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
    for (let i = 0; i < 10; i++) await sendAndWait(f.hub, `T${i} ${"context ".repeat(600)}`);
    const taskId = await f.hub.rootConversation.compact(undefined, ctx);
    eq((await f.hub.harness.waitForTask(taskId, ctx)).state.outcome.status, "completed");
    const compReq = f.reqs.find(isComp);
    expect(compReq).toBeDefined();
    has(JSON.stringify(compReq!.messages[1]), [DEFAULT_COMPACTION_FOCUS_INSTRUCTIONS]);
  });

  it("prunes cross-audience tools on Workers/Subagents & legacy", async () => {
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
    await waitForTicketStatus(f.hub, ticket.id, "ready", { timeoutMs: 10_000 });
    const wReq = f.reqs.find((r) => toolsOf(r).includes("kulo_report"))!;
    const wS = secsOf(wReq);
    eq([secOrder(wReq)[0], wS.instructions], ["kulo_worker_mandate", undefined]);
    ok(Boolean(wS.kulo_skills));
    has(wS.kulo_worker_mandate, ["All checks verified"]);
    lacks(wS.kulo_skills, ["genui-cards"]);
    const wTools = toolsOf(wReq);
    expect(wTools).toContain("tool_search");
    const st = (await f.hub.harness.snapshot(KuloStateDoc, ctx))!;
    const wConv = (await f.hub.harness.conversation(st.tickets[ticket.id]!.workerConversationId as ConversationId, ctx))!;
    const wAgent = await wConv.agent(ctx);
    eq(wAgent.deferred.map((t) => t.name), expect.arrayContaining(["kulo_skill_materialize", "kulo_publish_asset"]));
    const wBad = ["kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset", "kulo_synthesize_speech"];
    noTools(wTools, wBad);
    noTools(wAgent.callable.map((t) => t.name), wBad);

    const subReq = f.reqs.find((r) => !toolsOf(r).includes("kulo_report") && Boolean(secsOf(r).kulo_worker_mandate))!;
    const subM = secsOf(subReq).kulo_worker_mandate;
    has(subM, ["Subagent Mandate", "Scout", "Sub-task Narrowed Scope: packages/protocol only"]);
    lacks(subM, ["kulo_subagent", "kulo_report"]);
    noTools(toolsOf(subReq), [
      "kulo_report", "kulo_subagent", "kulo_wait",
      "kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset",
    ]);
    await wConv.configure({ instructions: "LEGACY_PRE_UPGRADE_MANDATE" }, ctx);
    const resolved = await wConv.agent(ctx);
    const sec = resolved.sections.find((s) => s.key === "kulo_worker_mandate")!;
    const out = await sec.render({ conversationId: wConv.id, agent: resolved, env: undefined, shown: {}, read: f.hub.harness }, ctx);
    eq(out, undefined);
  });

  it("enforces self-ref, bilingual roles, recent-work, V1-V5 migration", () => {
    const main = buildPhilosophyPrompt("Kulo", "zh-CN");
    const mainEn = buildPhilosophyPrompt("Kulo", "en");
    const renamed = buildPhilosophyPrompt("小墨", "zh-CN");
    const sConn = buildSettingsAssistantPrompt({ promptContext: "activeModule=connections", module: "connections" });
    const voice = buildVoiceCallInstructions({ agentName: "Kulo", personaSections: [], recalledMemory: "none" });
    for (const s of [main, renamed, sConn, voice, VOICE_FALLBACK_INSTRUCTIONS]) {
      expect(s).not.toMatch(/assistant in Kulo|voice interface of Kulo|operating in Kulo's/i);
      expect(s).toMatch(/unified first person|unified first-person/i);
    }
    has(main, ["You are Kulo, the user's personal assistant", "internal thinking/reasoning", "defaulting to Chinese"]);
    expect(main).toMatch(/never split yourself from Kulo/i);
    has(mainEn, ["internal thinking/reasoning", "defaulting to English"]);
    has(renamed, ["You are 小墨, the user's personal assistant"]);
    has(sConn, ["kulo_assistant_read"]);
    has(buildSettingsAssistantPrompt({ promptContext: "activeModule=models", module: "models" }), [
      "kulo_assistant_read", "kulo_assistant_configure", "kulo_settings_read(section='models')",
    ]);
    has(TPL_ZH["identity-agreement.md"], ["统一身份表述"]);
    has(TPL_EN["identity-agreement.md"], ["Unified self-reference"]);

    const [enR, zhR] = [defaultRolePresets("en"), defaultRolePresets("zh-CN")];
    const wTk = { id: "T-1", title: "C", goal: "I", scope: "packages/hub", envId: "local", workspaceDir: "/tmp/ws", scratchDir: "/tmp/sc" };
    has(composeWorkerInstructions(wTk, enR.scout, { roles: enR, language: "zh-CN" }), [
      "internal thinking/reasoning", "defaulting to Chinese", "侦察员", "专注于快速、高信噪比的代码侦察与事实核查",
    ]);
    has(composeWorkerInstructions(wTk, enR.scout, { roles: enR, language: "en" }), [
      "defaulting to English", "Scout", "Focus on fast, high-signal reconnaissance",
    ]);
    const cScout: RolePreset = { ...enR.scout!, label: "My Custom Scout", prompt: "Always inspect SQL schemas first." };
    has(composeWorkerInstructions(wTk, cScout, { roles: enR, language: "zh-CN" }), ["My Custom Scout", "Always inspect SQL schemas first."]);
    has(composeSubagentInstructions({
      parentTicket: wTk, subagentId: "s-1", subagentName: "scout-1",
      rolePreset: enR.scout, roleId: "scout", effectiveReadOnly: true, language: "zh-CN",
    }), ["internal thinking/reasoning", "侦察员"]);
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
      tickets: { "T-A": tk("T-A", "t-a", 10), "T-P1": tk("T-P1", "t-p1", 20, { projectId: "p1" }) },
      slots: { holders: [], max: 3 },
    };
    const projects = { projects: { p1: proj("p1"), "p-del": proj("p-del", { deletedAt: 99 }) }, cancellations: {} };
    const settings = {
      conversationId: 50, actions: [], turnContext: null, observedRevisions: {},
      conversations: { "50": { view: { topicId: "settings-50", title: "S", createdAt: 1, updatedAt: 1 }, actions: [], turnContext: null, observedRevisions: {} } },
    };
    for (const [conversationId, want, omit] of [
      [1, ["T-A", "T-P1"], ["kulo_board"]], [50, ["T-A", "T-P1"], []], [10, ["T-A"], ["T-P1"]],
      [11, ["No active or recent tickets in scope."], ["T-A", "T-P1"]], [20, ["T-P1"], ["T-A"]],
      [30, ["project linked to this conversation is unavailable"], ["T-A", "T-P1"]],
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
    rel = "偏好简短并给例子。";
    await send("r3");
    eq(reqs.length, 3);
    for (let i = 1; i < reqs.length; i++) eq(reqs[i]!.messages.slice(0, reqs[i - 1]!.messages.length), reqs[i - 1]!.messages);
    const sysSecs = (r: TranscriptContext) => r.messages.filter((m) => m.role === "system").map((m) => m.sections ?? {});
    eq(reqs.map((r) => sysSecs(r).length), [1, 1, 2]);
    eq(Object.keys(sysSecs(reqs[2]!)[1]!), ["kulo_relationship"]);
    has(JSON.stringify(reqs[0]), ["kulo_identity", "kulo_relationship"]);
    lacks(JSON.stringify(reqs[0]), ["kulo_recent_work"]);

    const emptySecs = orchSecs("/nonexistent-personality-test");
    const idSec = emptySecs.find((c) => c.key === "kulo_identity")!;
    const st = { conversationToTicket: { "99": "t1" }, conversationToSubagent: {}, conversationToTopic: {} };
    type RenderIn = Parameters<typeof idSec.render>[0];
    const mkIn = (conversationId: number) => ({ conversationId, read: { snapshot: async () => st } }) as unknown as RenderIn;
    eq(await idSec.render(mkIn(78), ctx), undefined);
    for (const k of ["kulo_identity", "kulo_relationship"]) {
      eq(await emptySecs.find((c) => c.key === k)!.render(mkIn(99), ctx), undefined);
    }
    has(await idSec.render(mkIn(Number(ROOT_CONVERSATION_ID)), ctx), ["persistent personal assistant"]);

    const dir = useTempDir("k-pid-");
    writeTree(dir, { "identity-agreement.md": "用户认可的身份约定正文", "relationship.md": "用户的称呼偏好", "extra.md": "无关文档 SECRET_EXTRA" });
    const fSecs = orchSecs(dir);
    const rootIn = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as unknown as RenderIn;
    const idText = await fSecs.find((i) => i.key === "kulo_identity")!.render(rootIn, ctx);
    const relText = await fSecs.find((i) => i.key === "kulo_relationship")!.render(rootIn, ctx);
    has(idText, ["用户认可的身份约定正文"]);
    has(relText, ["用户的称呼偏好"]);
    lacks(`${idText}\n${relText}`, ["SECRET_EXTRA"]);
  });
});
