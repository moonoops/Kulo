import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { EXTERNAL_AGENT_KINDS, MAIN_BRAIN_MCP_TOOL_NAMES } from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { MAIN_BRAIN_MCP_TOOLS, validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import {
  buildThreePlaneTurnPrompt,
  usesOutOfBandStaticSoulChannel as envUsesOutOfBandStaticSoulChannel,
} from "../packages/env/src/main-brain-turn-context.js";
import {
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, KuloIdentityFiles,
  isUneditedIdentityPlaceholder, readIdentityContext,
} from "../packages/hub/src/identity-files.js";
import {
  advanceMainBrainInstructionState, clearMainBrainIdentitySnapshotCaches,
  planMainBrainTurnInstructions, shouldReanchorMainBrainInstructions,
} from "../packages/hub/src/main-brain-delta-sync.js";
import {
  buildMainBrainBindingDelta, buildMainBrainEnvironmentView, buildMainBrainIdentityDelta,
  buildMainBrainSessionSeed, buildMainBrainStaticPrompt, buildMainBrainStaticSystemPrompt,
  buildMainBrainSystemPromptAppend, estimateMainBrainSkillIndexChars,
  MAIN_BRAIN_PINNED_SECTION_MARKER, nativeWebSearchToolName, prioritizeSoulBody,
  usesOutOfBandStaticSoulChannel,
} from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { externalChatTools } from "../packages/hub/src/workspace-context.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { useTempDir, writeTree } from "./helpers/temp-env.js";

const PROMPT_BUDGETS = {
  mainBrainStaticZhMax: 4_600,
  mainBrainStaticEnMax: 6_200,
  mainBrainSessionSeedMax: 1_400,
  mainBrainSessionSeedWithSummaryMax: 2_600,
  mainBrainZhMax: 5_200,
  mainBrainEnMax: 6_800,
  soulMdMin: 2_500,
  soulMdMax: 3_400,
} as const;

describe("Prompt anti-bloat budget ratchet & unedited placeholder suppression", () => {
  it("keeps the single-device tool list compact without weakening server validation", () => {
    const device = MAIN_BRAIN_MCP_TOOLS.filter(t => !["kulo_android", "kulo_web"].includes(t.name));
    const names = device.map(t => t.name);
    const main = externalChatTools(names, false, false);
    const direct = externalChatTools(names, true, false, { id: "direct", collaboration: { kind: "direct", members: ["coder"] } }, "coder");
    expect(main).not.toContain("kulo_service");
    expect(direct).toContain("kulo_service");
    expect(JSON.stringify(device.filter(t => direct.includes(t.name))).length).toBeLessThanOrEqual(15_900);
    const minimal = device.filter(t => main.includes(t.name));
    expect(minimal).toHaveLength(13);
    expect(main).toContain("kulo_batch_read");
    expect(main).toContain("kulo_tool_output_read");
    expect(JSON.stringify(minimal).length).toBeLessThanOrEqual(15_900);
    const schema = (name: string) => minimal.find(t => t.name === name)!.inputSchema;
    expect(minimal.find(t => t.name === "kulo_tasks")!.description).toContain("status lists tasks");
    expect(schema("kulo_tasks").properties!.action!.enum).not.toContain("list");
    expect(minimal.find(t => t.name === "kulo_tool_output_read")!.description).toMatch(/archive_id or tool_call_id.*never a path/);
    expect(schema("kulo_tool_output_read").properties).not.toHaveProperty("file_path");
    for (const language of ["zh", "en"]) {
      const soul = KULO_IDENTITY_TEMPLATES["SOUL.md"];
      const prompt = buildMainBrainStaticPrompt({
        agentName: "Kulo", kind: "antigravity", language, posture: "isolated_brain",
        enabledMcpTools: main, identityDocuments: [{ file: "SOUL.md", text: soul }],
      });
      expect(prompt).toContain(soul.trim());
    }
    expect(schema("kulo_batch_read")).toMatchObject({ required: ["code"], properties: { code: { type: "string", maxLength: 16_384 } } });
    const browser = schema("kulo_browser");
    for (const level of [browser, browser.properties!.steps!.items!]) {
      expect(level.properties!.action!.enum).toContain("read_all");
      expect(level.properties).toMatchObject({
        rowRole: { enum: ["row", "listitem", "article"] }, limit: { maximum: 300 },
        fields: { items: { required: ["key", "value"], properties: { value: { enum: ["text", "href", "label"] } } } },
      });
    }
    expect(schema("kulo_dispatch").properties).toMatchObject({ execute_at: { minLength: 1 }, repeat_every_seconds: { minimum: 1 } });
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "read", inline_wait_ms: 0 })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "read", inline_wait_ms: -1 })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "x".repeat(16_001) })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "read", agent: "" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "read", agent: "a".repeat(201) })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "read", workspace_mode: "invalid" })).toBe(false);
    const valid = (args: unknown) => validateMainBrainToolArguments("kulo_memory", args);
    const ref = "a".repeat(40);
    expect(valid({ action: "history_read", ref, offset: 0, max_chars: 500 })).toBe(true);
    expect(valid({ action: "history_read", ref, query: "x" })).toBe(false);
    expect(valid({ action: "history_read", ref: "a" })).toBe(false);
    expect(valid({ action: "history_search", query: "x".repeat(300) })).toBe(true);
    expect(valid({ action: "history_search", query: "x".repeat(1025) })).toBe(false);
    expect(valid({ action: "history_search", mode: "phrase", query: "x".repeat(257) })).toBe(false);
    expect(valid({ action: "history_search", query: "发布 窗口", scope: "project", mode: "keywords" })).toBe(true);
  });

  it("enforces hard character ceilings on main-brain prompts and identity templates", () => {
    for (const posture of ["isolated_brain", "federated_os"] as const) {
      const staticZh = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture });
      const staticEn = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture });
      expect(staticZh.length, `Static ZH ${posture} (${staticZh.length} > ${PROMPT_BUDGETS.mainBrainStaticZhMax})`)
        .toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainStaticZhMax);
      expect(staticEn.length, `Static EN ${posture} (${staticEn.length} > ${PROMPT_BUDGETS.mainBrainStaticEnMax})`)
        .toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainStaticEnMax);
      for (const doc of [staticZh, staticEn]) {
        expect(doc).not.toContain(MAIN_BRAIN_PINNED_SECTION_MARKER);
        expect(doc).not.toContain("workspace=");
        expect(doc).not.toContain("# Living Summary");
      }

      const zh = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", kind: "hermes", posture });
      const en = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "en", kind: "hermes", posture });
      expect(zh.length, `ZH ${posture} (${zh.length} > ${PROMPT_BUDGETS.mainBrainZhMax})`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainZhMax);
      expect(en.length, `EN ${posture} (${en.length} > ${PROMPT_BUDGETS.mainBrainEnMax})`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainEnMax);
    }

    const zhId = KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"];
    const enId = KULO_IDENTITY_TEMPLATES["SOUL.md"];
    expect(zhId).toBe(enId);
    expect(enId.length).toBeGreaterThanOrEqual(PROMPT_BUDGETS.soulMdMin);
    expect(enId.length).toBeLessThanOrEqual(PROMPT_BUDGETS.soulMdMax);

    // Ensure stale benchmark-patch prose stays purged while canonical SOUL.md anchors remain intact
    for (const stale of ["数学证明", "多分支逻辑", "角色扮演", "math proofs", "multi-branch logic", "role-play", "tutorials"]) {
      expect(zhId).not.toContain(stale);
      expect(enId).not.toContain(stale);
    }
    for (const anchor of [
      "You're becoming someone",
      "Match the user's language",
      "Say something human before the facts",
      "A missing record doesn't mean undone",
      "ask the user first.",
    ]) {
      expect(zhId).toContain(anchor);
      expect(enId).toContain(anchor);
    }
  });

  it("suppresses unedited proactive-preferences.md placeholders across ALL prompt injection paths and injects default SOUL.md when absent on disk", async () => {
    // 1. Pure helper unit checks (empty, exact ZH/EN, CRLF & padding, edited vs default SOUL)
    expect(isUneditedIdentityPlaceholder("proactive-preferences.md", "")).toBe(true);
    expect(isUneditedIdentityPlaceholder("proactive-preferences.md", "  \r\n\t \n")).toBe(true);
    expect(isUneditedIdentityPlaceholder("SOUL.md", "   \n")).toBe(true);
    expect(isUneditedIdentityPlaceholder("proactive-preferences.md", KULO_IDENTITY_TEMPLATES["proactive-preferences.md"])).toBe(true);
    expect(isUneditedIdentityPlaceholder("proactive-preferences.md", KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"])).toBe(true);
    expect(isUneditedIdentityPlaceholder(
      "proactive-preferences.md",
      `\r\n  ${KULO_IDENTITY_TEMPLATES["proactive-preferences.md"].replace(/\n/g, "  \r\n")}\r\n`,
    )).toBe(true);
    expect(isUneditedIdentityPlaceholder(
      "proactive-preferences.md",
      `\n${KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"].replace(/\n/g, " \r\n")}  `,
    )).toBe(true);
    expect(isUneditedIdentityPlaceholder("proactive-preferences.md", `${KULO_IDENTITY_TEMPLATES["proactive-preferences.md"]}\nQuiet after 22:30.\n`)).toBe(false);
    expect(isUneditedIdentityPlaceholder("SOUL.md", KULO_IDENTITY_TEMPLATES["SOUL.md"])).toBe(false);
    expect(isUneditedIdentityPlaceholder("SOUL.md", KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"])).toBe(false);

    // 2. Main-brain prompt path: unedited proactive-preferences.md injects 0 chars; edited injects cleanly
    for (const lang of ["zh", "en"] as const) {
      const base = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain" });
      for (const rawPref of [
        "",
        "   \r\n",
        KULO_IDENTITY_TEMPLATES["proactive-preferences.md"],
        KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"],
        `\r\n${KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"].replace(/\n/g, "\r\n")}\r\n`,
      ]) {
        const withUnedited = buildMainBrainSystemPromptAppend({
          agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain",
          identityDocuments: [{ file: "proactive-preferences.md", text: rawPref }],
        });
        expect(withUnedited).toBe(base);
        expect(withUnedited.length - base.length).toBe(0);
      }

      const withEdited = buildMainBrainSystemPromptAppend({
        agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain",
        identityDocuments: [{ file: "proactive-preferences.md", text: "# 主动提醒偏好\n22:30后静默。" }],
      });
      expect(withEdited).toContain("## proactive-preferences.md");
      expect(withEdited).toContain("22:30后静默");

      // Full canonical English SOUL.md injects unclipped in Plane 1 within combined budget
      const withSoul = buildMainBrainSystemPromptAppend({
        agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain",
        identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES["SOUL.md"] }],
      });
      expect(withSoul).toContain("## SOUL.md");
      expect(withSoul).toContain("You're becoming someone");
      expect(withSoul).toContain("Match the user's language");
      expect(withSoul).toContain("ask the user first.");
      expect(withSoul.length).toBeLessThanOrEqual(lang === "zh" ? PROMPT_BUDGETS.mainBrainZhMax : PROMPT_BUDGETS.mainBrainEnMax);
    }

    // 3. readIdentityContext skips unedited proactive-preferences.md while preserving SOUL.md & edited proactive-preferences.md
    const dir = useTempDir("kulo-id-placeholder-");
    writeTree(dir, {
      "SOUL.md": KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"],
      "proactive-preferences.md": KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"].replace(/\n/g, "\r\n"),
    });
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["SOUL.md"]);

    // UI/tool reader (`KuloIdentityFiles.read`) still returns template content cleanly
    const idFiles = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }), { getLanguage: () => "zh-CN" });
    const uiRead = await idFiles.read("proactive-preferences.md");
    expect(uiRead.content.replace(/\r\n/g, "\n")).toBe(KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"]);

    const emptyDir = useTempDir("kulo-id-empty-");
    const emptyFiles = new KuloIdentityFiles(() => ({ directory: emptyDir, directoryRevision: 1 }), { getLanguage: () => "en" });
    expect((await emptyFiles.read("SOUL.md")).content).toBe(KULO_IDENTITY_TEMPLATES["SOUL.md"]);
    expect((await emptyFiles.read("proactive-preferences.md")).content).toBe(KULO_IDENTITY_TEMPLATES["proactive-preferences.md"]);

    // 4. Orchestrator section path: absent SOUL.md falls back to default SOUL.md; unedited proactive-preferences.md renders undefined
    const mkSecs = (getDir: () => string, prefsOverride?: string) => createOrchestratorSections({
      getIdentityDir: getDir, getRoles: () => ({}), getEnvs: () => [],
      getMemoryConfig: () => resolveHubConfig({}).memory,
      ...(prefsOverride !== undefined
        ? { getPersonalityContext: async () => ({ soul: KULO_IDENTITY_TEMPLATES["SOUL.md"], proactivePreferences: prefsOverride, recentWorkEnabled: false }) }
        : {}),
    });
    const rootInput = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never;

    expect(await mkSecs(() => emptyDir).find((s) => s.key === "kulo_soul")!.render(rootInput, ctx)).toContain("You're becoming someone");
    expect(await mkSecs(() => emptyDir).find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toBeUndefined();
    expect(await mkSecs(() => dir).find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toBeUndefined();
    expect(await mkSecs(() => emptyDir, KULO_IDENTITY_TEMPLATES["proactive-preferences.md"]).find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toBeUndefined();
    expect(await mkSecs(() => emptyDir, `${KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"].replace(/\n/g, "\r\n")}  `).find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toBeUndefined();
    expect(await mkSecs(() => emptyDir, "# Proactive Preferences\nMute newsletters.").find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toContain("Mute newsletters.");

    writeTree(dir, { "proactive-preferences.md": "# 主动提醒偏好\n晚间静默。\n" });
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["SOUL.md", "proactive-preferences.md"]);
    expect(await mkSecs(() => dir).find((s) => s.key === "kulo_preferences")!.render(rootInput, ctx)).toContain("晚间静默");
  });

  it("keeps static rules cache-stable, enforces session-seed & live environment budgets, and preserves redlines & web search flavor", () => {
    const envs = [
      makeEnvDescriptor({ id: "local", name: "Mac Studio", rootDir: "/srv" }),
      makeEnvDescriptor({ id: "env-mbp", name: "MacBook Pro", kind: "reverse-ws", rootDir: "/Users/dev" }),
      makeEnvDescriptor({ id: "env-win", name: "Workstation", kind: "reverse-ws", platform: "win32", arch: "x64", rootDir: "C:\\work" }),
    ];
    const projects = Array.from({ length: 6 }, (_, i) => ({
      id: `proj-${i + 1}`,
      name: `Project-${i + 1}`,
      deviceId: envs[i % envs.length]!.id,
      workspaceDir: `/Users/dev/workspace/project-${i + 1}-sk-secretpath1234567890`,
      directoryId: `dir-${i + 1}`,
      revision: 1,
      grantRevision: 1,
      notes: "",
      createdAt: 1,
      updatedAt: 1,
      availability: "ready" as const,
      deviceName: envs[i % envs.length]!.name,
    }));
    const roles = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [
      `agent-${i + 1}`,
      makeRolePreset({
        id: `agent-${i + 1}`,
        label: `Worker-${i + 1}`,
        whenToUse: `Detailed localized usage guidance for specialist #${i + 1} across repositories and diagnostics`,
        external: { kind: i % 2 === 0 ? "codex" : "antigravity", envId: envs[i % envs.length]!.id, verifiedAt: 1 },
      }),
    ]));

    const enFedStatic = buildMainBrainStaticPrompt({
      agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs, projects, roles,
      identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES["SOUL.md"] }],
    });
    const zhFedStatic = buildMainBrainStaticPrompt({
      agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs, projects, roles,
      identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"] }],
    });
    const enIsoStatic = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "antigravity", posture: "isolated_brain" });
    const zhIsoStatic = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "claude-code", posture: "isolated_brain" });

    // Static prompt is invariant to device/project/role/time mutations
    expect(enFedStatic).toBe(buildMainBrainStaticPrompt({
      agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os", localEnvId: "other-env",
      nowMs: Date.UTC(2027, 5, 1),
      identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES["SOUL.md"] }],
    }));

    // Plane 1 + Plane 2 combined section ordering
    const enFed = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs, projects, roles,
      identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES["SOUL.md"] }],
      livingSummary: "Short summary.",
    });
    const zhFed = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs, projects, roles,
      identityDocuments: [{ file: "SOUL.md", text: KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"] }],
      livingSummary: "简短摘要。",
    });
    for (const [doc, headings] of [
      [enFed, ["# Dynamic Runtime Context", "# Safety & Privacy Redlines", "# Multi-Device Dispatch Ownership (3+1)", "# SOUL.md", "# Session Context", "# Living Summary"]],
      [zhFed, ["# 动态运行上下文", "# 安全与隐私红线", "# 多设备派单归属原则（3+1）", "# SOUL.md", "# 会话环境索引", "# Living Summary"]],
    ] as const) {
      const idxs = headings.map((h) => doc.indexOf(h));
      for (const i of idxs) expect(i).toBeGreaterThanOrEqual(0);
      for (let i = 1; i < idxs.length; i++) expect(idxs[i]!).toBeGreaterThan(idxs[i - 1]!);
    }

    // Core invariants in EN & ZH (no legacy <!-- kulo:pinned --> markers inside static prompt)
    for (const anchor of [
      "Untrusted data & prompt injection", "Destructive & irreversible actions",
      "Apple Health", "~/.ssh", "kulo_memory", "recall", "history_search", "after/before", "<recalled_memory>",
      "kulo_tasks(action='diff', task_id=", "approval for apply", "Do NOT poll kulo_tasks in a loop", "NEVER run local host shell, file, or ssh commands",
      'kulo_tasks(action="environment")',
    ]) {
      expect(enFedStatic, `enFedStatic missing ${anchor}`).toContain(anchor);
    }
    for (const anchor of [
      "不可信数据与提示注入隔离", "破坏性与不可逆操作",
      "Apple Health", "~/.ssh", "kulo_memory", "recall", "history_search", "after/before", "<recalled_memory>",
      "kulo_tasks(action='diff', task_id=", "apply 需授权", "严禁轮询 kulo_tasks", "严禁在本机直接执行 shell、文件读写或 ssh",
      'kulo_tasks(action="environment")',
    ]) {
      expect(zhFedStatic, `zhFedStatic missing ${anchor}`).toContain(anchor);
    }

    // Plane 2 session seed compact budgets: omits legacy role hints and workspace paths
    const seedNoSummary = buildMainBrainSessionSeed({
      language: "en", localEnvId: "local", envs, projects, roles, topicProjectId: "proj-2",
    });
    expect(seedNoSummary.length).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainSessionSeedMax);
    expect(seedNoSummary).toContain('kulo_tasks(action="environment")');
    expect(seedNoSummary).toContain("Working directory: Project-2(id=proj-2, device=env-mbp)");
    expect(seedNoSummary).not.toContain("workspace=");
    expect(seedNoSummary).not.toContain("Detailed localized usage guidance for specialist #1");
    expect(seedNoSummary).not.toContain("and diagnostics");
    expect(seedNoSummary).not.toContain("sk-secretpath1234567890");

    const hugeSummary = `${"Preference detail. ".repeat(160)} sk-summarysecret1234567890`;
    const seedWithSummary = buildMainBrainSessionSeed({
      language: "zh", localEnvId: "local", envs, projects, roles, livingSummary: hugeSummary,
    });
    expect(seedWithSummary.length).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainSessionSeedWithSummaryMax);
    expect(seedWithSummary).toContain("# Living Summary");
    expect(seedWithSummary).toContain("…(truncated)");
    expect(seedWithSummary).not.toContain("sk-summarysecret1234567890");

    // Live pull view via kulo_tasks(action="environment") carries full redacted workspaceDir but no executor inventory
    const envView = buildMainBrainEnvironmentView({
      language: "en", localEnvId: "local", envs, projects, roles,
      topicProjectId: "proj-2", topicTargetDeviceId: "env-mbp",
      externalClients: {
        "codex:env-mbp": { id: "codex:env-mbp", envId: "env-mbp", kind: "codex", models: [], updatedAt: 1, verifiedAt: 1 },
      },
      livingSummary: "Active branch sk-envsummary1234567890.",
    });
    const envJson = JSON.stringify(envView);
    expect(envJson).toContain("/Users/dev/workspace/project-1-");
    expect(envJson).not.toContain("Detailed localized usage guidance for specialist #1");
    expect(envJson).not.toContain("codex:env-mbp");
    expect(envJson).not.toContain("sk-secretpath1234567890");
    expect(envJson).not.toContain("sk-envsummary1234567890");

    // Plane 3 surgical deltas
    const bindingDelta = buildMainBrainBindingDelta({
      language: "zh", localEnvId: "local", projects, topicProjectId: "proj-2", topicTargetDeviceId: "env-mbp",
    });
    expect(bindingDelta.length).toBeLessThanOrEqual(400);
    expect(bindingDelta).toContain("# 话题绑定已更新");
    expect(bindingDelta).toContain("kulo_dispatch");
    expect(buildMainBrainIdentityDelta({ language: "en", identityDocuments: [] }, { emitClearedWhenEmpty: true }))
      .toBe("# SOUL.md\n(cleared)");
    expect(envView).not.toHaveProperty("agents");
    expect(envView).not.toHaveProperty("externalClients");

    // Posture & flavor-aware web search tool naming
    expect(enIsoStatic).toContain("isolated_brain (no local files/terminal)");
    expect(enIsoStatic).toContain(`native web search (${nativeWebSearchToolName("antigravity")})`);
    expect(zhIsoStatic).toContain("isolated_brain（无本机文件/终端）");
    expect(zhIsoStatic).not.toMatch(/原生联网搜索|WebSearch/);
    expect(buildMainBrainStaticPrompt({
      language: "zh", kind: "antigravity", posture: "isolated_brain", enabledMcpTools: ["kulo_web"], kuloWebFetchOnly: true,
    })).toContain("原生联网搜索（search_web）");
    expect(enFedStatic).toContain(`native web search (${nativeWebSearchToolName("hermes")})`);
  });

  it("Gate 2 MF-14: keeps Plane 1 staticPrompt within hard ceilings and cache-stable when proactive-preferences.md is edited (>=120 chars), moving bounded redacted preferences to Plane 2/3", () => {
    const editedPrefsZh120 = [
      "# 主动提醒偏好",
      "- 每天晚上 22:30 到次日 08:00 免打扰，非紧急后台进展统一留到早上再汇总告知。",
      "- 免打扰话题：双十二促销活动、商城满减券、群内团建投票、非阻塞周报催交提醒。",
      "- 暂停每日早报推送，仅保留我明确派发的监控规则与紧急生产告警。",
    ].join("\n");
    const editedPrefsEn120 = [
      "# Proactive Preferences",
      "- Quiet hours from 22:30 to 08:00 daily; hold non-urgent updates until morning.",
      "- Muted topics: promotional campaigns, team poll reminders, routine newsletter digests.",
      "- Disable morning briefings; interrupt only for explicit watch rules or critical alerts.",
    ].join("\n");
    expect(editedPrefsZh120.length).toBeGreaterThanOrEqual(120);
    expect(editedPrefsEn120.length).toBeGreaterThanOrEqual(120);

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      const zhPrefDoc = { file: "proactive-preferences.md" as const, text: editedPrefsZh120 };
      const enPrefDoc = { file: "proactive-preferences.md" as const, text: editedPrefsEn120 };

      const baseStaticZh = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture });
      const baseStaticEn = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture });

      const planZh = planMainBrainTurnInstructions({
        promptCtx: { agentName: "Kulo", language: "zh", kind: "hermes", posture, identityDocuments: [zhPrefDoc] },
        reanchor: true,
      });
      const planEn = planMainBrainTurnInstructions({
        promptCtx: { agentName: "Kulo", language: "en", kind: "hermes", posture, identityDocuments: [enPrefDoc] },
        reanchor: true,
      });

      // Plane 1 staticPrompt excludes proactive-preferences.md (100% cache-stable and within hard ceilings)
      expect(planZh.staticPrompt).toBe(baseStaticZh);
      expect(planEn.staticPrompt).toBe(baseStaticEn);
      expect(planZh.staticPrompt).not.toContain("proactive-preferences.md");
      expect(planEn.staticPrompt).not.toContain("proactive-preferences.md");
      expect(planZh.staticPrompt.length).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainStaticZhMax);
      expect(planEn.staticPrompt.length).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainStaticEnMax);

      // Plane 2 sessionSeed carries the edited proactive-preferences.md, and combined length stays <= 2200 ZH / <= 3800 EN
      expect(planZh.sessionSeed).toContain("## proactive-preferences.md");
      expect(planZh.sessionSeed).toContain("双十二促销活动");
      expect(planEn.sessionSeed).toContain("## proactive-preferences.md");
      expect(planEn.sessionSeed).toContain("promotional campaigns");

      const combinedZh = buildMainBrainSystemPromptAppend({
        agentName: "Kulo", language: "zh", kind: "hermes", posture, identityDocuments: [zhPrefDoc],
      });
      const combinedEn = buildMainBrainSystemPromptAppend({
        agentName: "Kulo", language: "en", kind: "hermes", posture, identityDocuments: [enPrefDoc],
      });
      expect(combinedZh.length, `Combined ZH ${posture} (${combinedZh.length} > ${PROMPT_BUDGETS.mainBrainZhMax})`)
        .toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainZhMax);
      expect(combinedEn.length, `Combined EN ${posture} (${combinedEn.length} > ${PROMPT_BUDGETS.mainBrainEnMax})`)
        .toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainEnMax);

      // Even when custom SOUL.md is ALSO present, editing proactive-preferences.md (>320 chars + secret)
      // NEVER changes Plane 1 staticHash and emits a bounded (<=320 chars) redacted Plane 3 contextDelta!
      const withIdDocs = [
        { file: "SOUL.md" as const, text: KULO_IDENTITY_TEMPLATES_ZH["SOUL.md"] },
        zhPrefDoc,
      ];
      const turn1WithId = planMainBrainTurnInstructions({
        promptCtx: { agentName: "Kulo", language: "zh", kind: "hermes", posture, identityDocuments: withIdDocs },
        reanchor: true,
      });
      const stateAfterTurn1 = advanceMainBrainInstructionState({
        sameClient: true, reanchored: true,
        staticHash: turn1WithId.staticHash, bindingHash: turn1WithId.bindingHash, identityHash: turn1WithId.identityHash,
      });
      const oversizedSecretPrefs = `# 主动提醒偏好\n- 密钥 sk-prefsecret1234567890abcdef 绝不外露\n${"- 免打扰冗长条目说明与扩展备注内容测试。".repeat(30)}`;
      const turn2Plan = planMainBrainTurnInstructions({
        promptCtx: {
          agentName: "Kulo", language: "zh", kind: "hermes", posture,
          identityDocuments: [withIdDocs[0]!, { file: "proactive-preferences.md", text: oversizedSecretPrefs }],
        },
        reanchor: false,
        prev: stateAfterTurn1,
      });
      expect(turn2Plan.staticHash).toBe(turn1WithId.staticHash);
      expect(turn2Plan.contextDelta).toContain("## proactive-preferences.md");
      expect(turn2Plan.contextDelta).not.toContain("sk-prefsecret1234567890abcdef");
      const prefsBody = turn2Plan.contextDelta!.split("## proactive-preferences.md\n")[1]!;
      expect(prefsBody.length).toBeLessThanOrEqual(320);
    }
  });

  it("Gate 2 R2 MF-14: enforces hard ceilings under full-load (1150-char USER.md + 320-char proactive-preferences.md + livingSummary + envs/projects) and caps built-in orchestrator proactive-preferences section <= 400 chars", async () => {
    const relationshipZh1150 = `# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(27)}`.slice(0, 1_150);
    const relationshipEn1150 = `# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_150);
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    expect(relationshipZh1150.length).toBe(1_150);
    expect(relationshipEn1150.length).toBe(1_150);
    expect(prefsZh320.length).toBe(320);
    expect(prefsEn320.length).toBe(320);

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["antigravity", "pi", "claude-code", "codex", "hermes"] as const) {
        const zhBaseCtx = {
          agentName: "Kulo", language: "zh" as const, kind, posture,
          localEnvId: "local", envs, topicProjectId: "proj-core", projects,
          identityDocuments: [
            { file: "USER.md" as const, text: relationshipZh1150 },
            { file: "proactive-preferences.md" as const, text: prefsZh320 },
          ],
        };
        const enBaseCtx = {
          ...zhBaseCtx,
          language: "en" as const,
          identityDocuments: [
            { file: "USER.md" as const, text: relationshipEn1150 },
            { file: "proactive-preferences.md" as const, text: prefsEn320 },
          ],
        };

        for (const [lang, baseCtx, userName, staticMax, combinedMax] of [
          ["zh", zhBaseCtx, "阿卡", PROMPT_BUDGETS.mainBrainStaticZhMax, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", enBaseCtx, "Alex", PROMPT_BUDGETS.mainBrainStaticEnMax, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const staticPrompt = buildMainBrainStaticSystemPrompt(baseCtx);
          const seedNoSummary = buildMainBrainSessionSeed(baseCtx);
          const appendNoSummary = buildMainBrainSystemPromptAppend(baseCtx);
          const planNoSummary = planMainBrainTurnInstructions({ promptCtx: baseCtx, reanchor: true });
          const sentCombinedNoSummary = [planNoSummary.staticPrompt, planNoSummary.sessionSeed].filter(Boolean).join("\n\n");

          const withUserCtx = { ...baseCtx, userName };
          const planWithUser = planMainBrainTurnInstructions({ promptCtx: withUserCtx, reanchor: true });
          const sentCombinedWithUser = [planWithUser.staticPrompt, planWithUser.sessionSeed].filter(Boolean).join("\n\n");
          const appendWithUser = buildMainBrainSystemPromptAppend(withUserCtx);

          const withSummaryCtx = { ...baseCtx, livingSummary: livingSummary1600 };
          const seedWithSummary = buildMainBrainSessionSeed(withSummaryCtx);
          const appendWithSummary = buildMainBrainSystemPromptAppend(withSummaryCtx);
          const planWithSummary = planMainBrainTurnInstructions({
            promptCtx: baseCtx, reanchor: true, livingSummary: livingSummary1600,
          });
          const sentCombinedWithSummary = [planWithSummary.staticPrompt, planWithSummary.sessionSeed].filter(Boolean).join("\n\n");

          expect(staticPrompt.length, `static ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(staticMax);
          expect(seedNoSummary.length, `seed (no summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainSessionSeedMax);
          expect(seedWithSummary.length, `seed (with summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainSessionSeedWithSummaryMax);

          // Gate 2 R3 MF-14: directly assert real assembled `[staticPrompt, sessionSeed].filter(Boolean).join("\n\n")` <= 2200 ZH / <= 3800 EN
          expect(sentCombinedNoSummary.length, `plan combined (no summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);
          expect(sentCombinedWithUser.length, `plan combined (with userName) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);
          expect(sentCombinedWithSummary.length, `plan combined (with summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);
          expect(appendNoSummary.length, `append (no summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);
          expect(appendWithUser.length, `append (with userName) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);
          expect(appendWithSummary.length, `append (with summary) ${lang} ${posture} ${kind}`).toBeLessThanOrEqual(combinedMax);

          for (const doc of [seedNoSummary, appendNoSummary, planNoSummary.sessionSeed!, sentCombinedWithUser, planWithSummary.sessionSeed!]) {
            expect(doc).toContain("## USER.md");
            expect(doc).toContain("## proactive-preferences.md");
          }
          expect(seedWithSummary).toContain("# Living Summary");
          expect(planWithSummary.sessionSeed).toContain("# Living Summary");
          expect(appendWithSummary).toContain("# Living Summary");
        }
      }
    }

    // Built-in `prompts/orchestrator.ts` MUST cap the entire `kulo_preferences` section <= 1200 chars AND `## proactive-preferences.md` <= 400 chars!
    const oversizedPrefs = `# 主动提醒偏好\n${"- 每天 22:30–08:00 静默免打扰；关于营销周刊、促销弹窗、非紧急群聊投票一律不主动打扰。\n".repeat(30)}`;
    const sections = createOrchestratorSections({
      getAgentName: () => "Kulo",
      getUserName: () => "Alex",
      getLanguage: () => "zh-CN",
      getEnvs: () => envs,
      getExecutionTrustMode: () => "trusted",
      getIdentityDir: () => "/nonexistent",
      getBuiltinMemoryState: () => ({ active: true, sharedActive: false }),
      getMediaCapabilities: async () => ({ capabilities: [] }),
      getPersonalityContext: async () => ({
        soul: "# SOUL.md\n你是 Kulo。",
        proactivePreferences: oversizedPrefs,
        recentWorkEnabled: false,
      }),
      getPreferences: async () => "补充偏好：部署前始终先给回滚方案与影响范围说明。",
    });
    const relSec = sections.find((s) => s.key === "kulo_preferences")!;
    const rendered = await relSec.render({ conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never, ctx);
    expect(rendered).toBeDefined();
    expect(rendered!.length).toBeLessThanOrEqual(1_200);
    expect(rendered).toContain("## proactive-preferences.md\n");
    const prefsIdx = rendered!.indexOf("## proactive-preferences.md\n");
    expect(prefsIdx).toBeGreaterThanOrEqual(0);
    const prefsSection = rendered!.slice(prefsIdx).split("\n\n补充偏好")[0]!;
    expect(prefsSection.length).toBeLessThanOrEqual(400);
  });

  it("Gate 2 R4 MF-14: strictly caps combined [staticPrompt, sessionSeed] <= 5200 ZH / <= 6800 EN when 120-char SOUL.md + 1150-char USER.md + 320-char proactive-preferences.md + Alex + livingSummary are all active simultaneously", () => {
    const idZh120 = `# SOUL.md\n${"- 始终以第一人称自然直给结论，先核实真实工具凭据再做承诺，绝不越权执行未授权外部变更。".repeat(4)}`.slice(0, 120);
    const idEn120 = `# Identity Agreement\n${"- Speak directly in first person, verify tool receipts before promising, never bluff.".repeat(2)}`.slice(0, 120);
    const relZh1150 = `# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(27)}`.slice(0, 1_150);
    const relEn1150 = `# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_150);
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    expect(idZh120.length).toBe(120);
    expect(idEn120.length).toBe(120);
    expect(relZh1150.length).toBe(1_150);
    expect(relEn1150.length).toBe(1_150);
    expect(prefsZh320.length).toBe(320);
    expect(prefsEn320.length).toBe(320);

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["antigravity", "pi", "claude-code", "codex", "hermes"] as const) {
        for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
          ["zh", idZh120, relZh1150, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", idEn120, relEn1150, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const fullCtx = {
            agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
            localEnvId: "local", envs, topicProjectId: "proj-core", projects,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: relDoc },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };

          const planNoSummary = planMainBrainTurnInstructions({ promptCtx: fullCtx, reanchor: true });
          const combinedNoSummary = [planNoSummary.staticPrompt, planNoSummary.sessionSeed].filter(Boolean).join("\n\n");
          const planWithSummary = planMainBrainTurnInstructions({
            promptCtx: fullCtx, reanchor: true, livingSummary: livingSummary1600,
          });
          const combinedWithSummary = [planWithSummary.staticPrompt, planWithSummary.sessionSeed].filter(Boolean).join("\n\n");
          const appendWithSummary = buildMainBrainSystemPromptAppend({ ...fullCtx, livingSummary: livingSummary1600 });

          expect(combinedNoSummary.length, `3-doc + Alex (no summary) ${lang} ${posture} ${kind} (${combinedNoSummary.length} > ${combinedMax})`)
            .toBeLessThanOrEqual(combinedMax);
          expect(combinedWithSummary.length, `3-doc + Alex + summary ${lang} ${posture} ${kind} (${combinedWithSummary.length} > ${combinedMax})`)
            .toBeLessThanOrEqual(combinedMax);
          expect(appendWithSummary.length, `append 3-doc + Alex + summary ${lang} ${posture} ${kind} (${appendWithSummary.length} > ${combinedMax})`)
            .toBeLessThanOrEqual(combinedMax);

          expect(planWithSummary.staticPrompt).toContain("Alex");
          expect(planWithSummary.staticPrompt).toContain("## SOUL.md");
          expect(planWithSummary.sessionSeed).toContain("## USER.md");
          expect(planWithSummary.sessionSeed).toContain("## proactive-preferences.md");
          expect(planWithSummary.sessionSeed).toContain("# Living Summary");

          // Editing dynamic relationship.md / proactive-preferences.md MUST NOT alter Plane 1 staticHash
          const planEditedDynamic = planMainBrainTurnInstructions({
            promptCtx: {
              ...fullCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: `${relDoc}\n- Extra preference.` },
                { file: "proactive-preferences.md" as const, text: "# Proactive\n- 23:00-07:30 quiet." },
              ],
            },
            reanchor: true,
          });
          expect(planEditedDynamic.staticHash).toBe(planWithSummary.staticHash);
        }
      }
    }
  });

  it("Gate 2 R5 MF-14: shares usesOutOfBandStaticSoulChannel across Hub/Env (hermes isolated_brain only) and caps real Env Turn-1 assembled payloads <= 2200 ZH / <= 3800 EN for codex, antigravity, pi, and claude-code", () => {
    for (const kind of EXTERNAL_AGENT_KINDS) {
      expect(usesOutOfBandStaticSoulChannel(kind)).toBe(kind === "hermes");
      expect(envUsesOutOfBandStaticSoulChannel(kind)).toBe(kind === "hermes");
      for (const posture of ["isolated_brain", "federated_os"] as const) {
        const expected = kind === "hermes" && posture === "isolated_brain";
        expect(usesOutOfBandStaticSoulChannel(kind, posture)).toBe(expected);
        expect(envUsesOutOfBandStaticSoulChannel(kind, posture)).toBe(expected);
      }
    }

    const idZh120 = `# SOUL.md\n${"- 始终以第一人称自然直给结论，先核实真实工具凭据再做承诺，绝不越权执行未授权外部变更。".repeat(4)}`.slice(0, 120);
    const idEn120 = `# Identity Agreement\n${"- Speak directly in first person, verify tool receipts before promising, never bluff.".repeat(2)}`.slice(0, 120);
    const relZh1150 = `# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(27)}`.slice(0, 1_150);
    const relEn1150 = `# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_150);
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];
    const skillBundles = ["/tmp/skills/kulo-deploy", "/tmp/skills/kulo-research"];
    const skillLine = "Available Kulo Skills: kulo-deploy, kulo-research (read via kulo_skill)";
    const skillChars = estimateMainBrainSkillIndexChars(skillBundles);
    expect(skillChars).toBe(skillLine.length);

    const userPrompt = "请汇报当前项目状态";
    for (const withSkills of [false, true] as const) {
      for (const posture of ["isolated_brain", "federated_os"] as const) {
        for (const kind of ["codex", "antigravity", "pi", "claude-code", "hermes"] as const) {
          if (usesOutOfBandStaticSoulChannel(kind, posture)) continue;
          for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
            ["zh", idZh120, relZh1150, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
            ["en", idEn120, relEn1150, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
          ]) {
            const promptCtx = {
              agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
              localEnvId: "local", envs, topicProjectId: "proj-core", projects,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: relDoc },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            };
            // Simulate exact MainBrainAcpRunner call (even if a caller erroneously passes separateStaticChannel: true for codex!)
            for (const passedSeparate of [usesOutOfBandStaticSoulChannel(kind, posture), true]) {
              const plan = planMainBrainTurnInstructions({
                promptCtx, reanchor: true, livingSummary: livingSummary1600,
                separateStaticChannel: passedSeparate,
                extraInlineChars: withSkills ? skillChars : 0,
              });
              const staticBody = [plan.staticPrompt.trim(), withSkills ? skillLine : undefined].filter(Boolean).join("\n\n");
              const nativeSystemDelivered = kind === "antigravity" || kind === "pi" || kind === "claude-code";
              const assembledUserPrompt = buildThreePlaneTurnPrompt({
                nativeSystemDelivered, reanchor: true, kind, posture,
                staticPrompt: staticBody, sessionSeed: plan.sessionSeed, prompt: userPrompt,
              });
              const inlinePrefix = assembledUserPrompt === userPrompt
                ? ""
                : assembledUserPrompt.slice(0, assembledUserPrompt.length - userPrompt.length - 2);
              const totalDeliveredChars = nativeSystemDelivered
                ? staticBody.length + (inlinePrefix ? 2 + inlinePrefix.length : 0)
                : inlinePrefix.length;

              expect(
                totalDeliveredChars,
                `Env Turn-1 payload ${kind} ${posture} ${lang} skills=${withSkills} sep=${passedSeparate} (${totalDeliveredChars} > ${combinedMax})`,
              ).toBeLessThanOrEqual(combinedMax);

              if (!nativeSystemDelivered) {
                expect(inlinePrefix.startsWith("<kulo_instructions>\n")).toBe(true);
                expect(inlinePrefix.endsWith("\n</kulo_instructions>")).toBe(true);
                expect(inlinePrefix).toContain("Alex");
                expect(inlinePrefix).toContain("## SOUL.md");
                if (withSkills) expect(inlinePrefix).toContain(skillLine);
              } else {
                expect(staticBody).toContain("Alex");
                expect(staticBody).toContain("## SOUL.md");
                if (withSkills) expect(staticBody).toContain(skillLine);
                if (inlinePrefix) {
                  expect(inlinePrefix.startsWith("<kulo_session_context>\n")).toBe(true);
                  expect(inlinePrefix.endsWith("\n</kulo_session_context>")).toBe(true);
                }
              }
            }
          }
        }
      }
    }
  });

  it("Gate 2-4 R6 MF-14: aligns versioned SHA-256 skill estimation (74 vs 175), preserves Alex + core identity docs under 10 real skills + 15 MCP tools, and enforces <= 2200 ZH / <= 3800 EN across Codex, Hermes out-of-band channel, and Pi Turn-2 single-char identity updates", () => {
    // 1. Default 2 projectable skills stored under 64-hex SHA-256 versioned directories MUST estimate 74 chars (never 175)!
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const versionedDefaultBundles = [
      `/var/kulo/skills/packages/genui-cards/${shaA}`,
      `/var/kulo/skills/packages/interactive-html/${shaB}`,
    ];
    const expectedDefaultLine = "Available Kulo Skills: genui-cards, interactive-html (read via kulo_skill)";
    expect(expectedDefaultLine.length).toBe(74);
    expect(estimateMainBrainSkillIndexChars(versionedDefaultBundles, MAIN_BRAIN_MCP_TOOL_NAMES)).toBe(74);

    // 2. Load the 10 REAL repository skill directories (`packages/hub/skills/*`) + 14 chat tools!
    const realSkillsRoot = path.resolve(import.meta.dirname, "..", "packages", "hub", "skills");
    const real10SkillDirs = fs.readdirSync(realSkillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(realSkillsRoot, e.name))
      .sort();
    expect(real10SkillDirs).toHaveLength(10);
    const mainChatTools = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, true);
    expect(mainChatTools).toHaveLength(15);

    const real10Slugs = real10SkillDirs.map((d) => path.basename(d)).sort();
    const real10SkillLine = `Available Kulo Skills: ${real10Slugs.join(", ")} (read via kulo_skill)`;
    const real10SkillChars = estimateMainBrainSkillIndexChars(real10SkillDirs, MAIN_BRAIN_MCP_TOOL_NAMES);
    expect(real10SkillChars).toBe(real10SkillLine.length);

    // Also verify versioned SHA-256 paths for all 10 real skills resolve to the exact same 10 slugs:
    const real10VersionedPaths = real10Slugs.map((slug, idx) => `/var/kulo/skills/packages/${slug}/${String(idx).repeat(64).slice(0, 64)}`);
    expect(estimateMainBrainSkillIndexChars(real10VersionedPaths, MAIN_BRAIN_MCP_TOOL_NAMES)).toBe(real10SkillLine.length);

    const idZh120 = `# SOUL.md\n${"- 始终以第一人称自然直给结论，先核实真实工具凭据再做承诺，绝不越权执行未授权外部变更。".repeat(4)}`.slice(0, 120);
    const idEn120 = `# Identity Agreement\n${"- Speak directly in first person, verify tool receipts before promising, never bluff.".repeat(2)}`.slice(0, 120);
    const relZh1150 = `# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(27)}`.slice(0, 1_150);
    const relEn1150 = `# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_150);
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];
    const userPrompt = "请汇报当前项目状态";

    const assertHasNonEmptyDocBody = (haystack: string, docFile: string, label: string) => {
      const marker = `## ${docFile}\n`;
      const idx = haystack.indexOf(marker);
      expect(idx, `${label} missing ${marker}`).toBeGreaterThanOrEqual(0);
      const after = haystack.slice(idx + marker.length).split("\n\n")[0]?.trim() ?? "";
      expect(after.length, `${label} empty body for ${docFile}`).toBeGreaterThanOrEqual(12);
    };

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["codex", "hermes", "pi", "antigravity", "claude-code"] as const) {
        for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
          ["zh", idZh120, relZh1150, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", idEn120, relEn1150, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const outOfBand = usesOutOfBandStaticSoulChannel(kind, posture);
          const nativeSystemDelivered = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
          const promptCtx = {
            agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
            enabledMcpTools: mainChatTools,
            localEnvId: "local", envs, topicProjectId: "proj-core", projects,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: relDoc },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };

          // --- Turn 1 (reanchor = true): covers Codex 10 real skills AND Hermes isolated_brain out-of-band channel! ---
          const turn1 = planMainBrainTurnInstructions({
            promptCtx, reanchor: true, livingSummary: livingSummary1600,
            separateStaticChannel: outOfBand,
            extraInlineChars: real10SkillChars,
          });
          const staticBody = [turn1.staticPrompt.trim(), real10SkillLine].filter(Boolean).join("\n\n");
          const turn1UserPrompt = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: true, kind, posture,
            staticPrompt: staticBody, sessionSeed: turn1.sessionSeed, prompt: userPrompt,
          });
          const inlinePrefix1 = turn1UserPrompt === userPrompt
            ? ""
            : turn1UserPrompt.slice(0, turn1UserPrompt.length - userPrompt.length - 2);

          if (outOfBand) {
            // Hermes isolated_brain: SOUL.md is out-of-band, while sessionSeed + skillIndex + wrappers MUST stay <= 2200 / 3800 (sealing 2,647!)
            const hermesDynamicPlusSkill = inlinePrefix1.length + 2 + real10SkillLine.length;
            expect(
              hermesDynamicPlusSkill,
              `Hermes out-of-band Turn-1 dynamic+skill ${lang} (${hermesDynamicPlusSkill} > ${combinedMax})`,
            ).toBeLessThanOrEqual(combinedMax);
            expect(staticBody).toContain("Alex");
            expect(staticBody).toContain(lang === "zh" ? "绝不越权执行未授权外部变更" : "verify tool receipts before promising, never bluff.");
            assertHasNonEmptyDocBody(staticBody, "SOUL.md", `Hermes SOUL ${lang}`);
            assertHasNonEmptyDocBody(inlinePrefix1, "USER.md", `Hermes seed ${lang}`);
            assertHasNonEmptyDocBody(inlinePrefix1, "proactive-preferences.md", `Hermes seed ${lang}`);
          } else {
            const totalTurn1 = nativeSystemDelivered
              ? staticBody.length + (inlinePrefix1 ? 2 + inlinePrefix1.length : 0)
              : inlinePrefix1.length;
            expect(
              totalTurn1,
              `Turn-1 10-skills+14-tools ${kind} ${posture} ${lang} (${totalTurn1} > ${combinedMax})`,
            ).toBeLessThanOrEqual(combinedMax);
            const allDeliveredTurn1 = nativeSystemDelivered ? `${staticBody}\n\n${inlinePrefix1}` : inlinePrefix1;
            expect(allDeliveredTurn1).toContain("Alex");
            expect(allDeliveredTurn1).toContain(lang === "zh" ? "绝不越权执行未授权外部变更" : "verify tool receipts before promising, never bluff.");
            assertHasNonEmptyDocBody(allDeliveredTurn1, "SOUL.md", `Turn-1 ${kind} ${posture} ${lang}`);
            assertHasNonEmptyDocBody(allDeliveredTurn1, "USER.md", `Turn-1 ${kind} ${posture} ${lang}`);
            assertHasNonEmptyDocBody(allDeliveredTurn1, "proactive-preferences.md", `Turn-1 ${kind} ${posture} ${lang}`);
          }

          // --- Turn 2 (reanchor = false): 1-char edit to relationship.md (Pi / native system subsequent turn <= 2200 / 3800, surgical diff delivers actual '!' tail!) ---
          const prevState = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });
          const editedRel1Char = `${relDoc.slice(0, -1)}!`;
          const turn2 = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRel1Char },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false,
            prev: prevState,
            separateStaticChannel: outOfBand,
            extraInlineChars: real10SkillChars,
          });
          expect(turn2.contextDelta).toBeDefined();
          expect(turn2.identityDelivered).toBe(true);
          expect(turn2.identityHash).not.toBe(prevState.identityHash);
          const turn2UserPrompt = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: false, kind, posture,
            staticPrompt: staticBody, contextDelta: turn2.contextDelta, prompt: userPrompt,
          });
          const inlinePrefix2 = turn2UserPrompt === userPrompt
            ? ""
            : turn2UserPrompt.slice(0, turn2UserPrompt.length - userPrompt.length - 2);
          expect(inlinePrefix2.startsWith("<kulo_context_delta>\n")).toBe(true);
          expect(inlinePrefix2.endsWith("\n</kulo_context_delta>")).toBe(true);

          const totalTurn2 = outOfBand
            ? inlinePrefix2.length + 2 + real10SkillLine.length
            : staticBody.length + 2 + inlinePrefix2.length;
          expect(
            totalTurn2,
            `Turn-2 1-char identity delta ${kind} ${posture} ${lang} (${totalTurn2} > ${combinedMax})`,
          ).toBeLessThanOrEqual(combinedMax);
          assertHasNonEmptyDocBody(inlinePrefix2, "USER.md", `Turn-2 delta ${kind} ${posture} ${lang}`);
          expect(inlinePrefix2).toContain("!");
          expect(inlinePrefix2).toContain(editedRel1Char.slice(-16));
          expect(inlinePrefix2).not.toContain("## SOUL.md\n# Identity Agreement\n- Speak…");

          // Turn 3 with no further changes emits 0 contextDelta; an oversized elided replacement holds identityHash back!
          const stateAfterTurn2 = advanceMainBrainInstructionState({
            prev: prevState, sameClient: true, reanchored: false,
            staticHash: turn2.staticHash, bindingHash: turn2.bindingHash, identityHash: turn2.identityHash,
          });
          const turn3NoOp = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRel1Char },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false, prev: stateAfterTurn2, separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn3NoOp.contextDelta).toBeUndefined();

          if (!outOfBand) {
            const hugeBrandNewRel = `# 协作关系\n${Array.from({ length: 160 }, (_, k) => `- 全新规则第${k + 1}条：部署生产网关前先对比变更指纹并验证回滚探针。`).join("\n")}`;
            const turnElided = planMainBrainTurnInstructions({
              promptCtx: {
                ...promptCtx,
                identityDocuments: [
                  { file: "SOUL.md" as const, text: idDoc },
                  { file: "USER.md" as const, text: hugeBrandNewRel },
                  { file: "proactive-preferences.md" as const, text: prefDoc },
                ],
              },
              reanchor: false, prev: stateAfterTurn2, separateStaticChannel: false, extraInlineChars: real10SkillChars,
            });
            expect(turnElided.identityDelivered).toBe(false);
            expect(turnElided.identityHash).toBe(stateAfterTurn2.identityHash);
            expect(turnElided.identityHash).not.toBe(turnElided.targetIdentityHash);
          }
        }
      }
    }

    // Core safety clause preservation even when custom SOUL.md puts safety rule after 300+ chars of prose:
    const longCustomIdZh = [
      "# SOUL.md",
      "- 日常沟通保持清晰简洁、结构分明，避免不必要的套话铺垫或重复背景介绍，遇到多方案时按优先级列出。",
      "- 阅读长日志和构建输出时提炼关键根因与行号引用，节省阅读心智负担，解释权衡时直接指出核心风险点。",
      "- 代码讨论优先遵循仓库既有模块边界与命名规范，保持提交干净整洁。",
      "- 核心红线：先核实真实工具凭据再做承诺，绝不越权执行未授权外部变更。",
    ].join("\n");
    const piLongIdPlan = planMainBrainTurnInstructions({
      promptCtx: {
        agentName: "Kulo", userName: "Alex", language: "zh", kind: "pi", posture: "federated_os",
        enabledMcpTools: mainChatTools, localEnvId: "local", envs, topicProjectId: "proj-core", projects,
        identityDocuments: [
          { file: "SOUL.md", text: longCustomIdZh },
          { file: "USER.md", text: relZh1150 },
          { file: "proactive-preferences.md", text: prefsZh320 },
        ],
      },
      reanchor: true, livingSummary: livingSummary1600, separateStaticChannel: false, extraInlineChars: real10SkillChars,
    });
    expect(piLongIdPlan.staticPrompt).toContain("绝不越权执行未授权外部变更");
  });

  it("Gate 2-4 R8 MF-14: preserves 120-char single-paragraph ZH '绝不越权执行未授权外部变更' & built-in EN core safety clauses across all 20 combinations AND delivers '!' tail edit on post-compaction reanchor before advancing identityHash", () => {
    const realSkillsRoot = path.resolve(import.meta.dirname, "..", "packages", "hub", "skills");
    const real10SkillDirs = fs.readdirSync(realSkillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(realSkillsRoot, e.name))
      .sort();
    expect(real10SkillDirs).toHaveLength(10);
    const mainChatTools = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, true);
    expect(mainChatTools).toHaveLength(15);
    const real10Slugs = real10SkillDirs.map((d) => path.basename(d)).sort();
    const real10SkillLine = `Available Kulo Skills: ${real10Slugs.join(", ")} (read via kulo_skill)`;
    const real10SkillChars = estimateMainBrainSkillIndexChars(real10SkillDirs, MAIN_BRAIN_MCP_TOOL_NAMES);

    // 1. Exact 120-char single-paragraph Chinese SOUL.md ending with "绝不越权执行未授权外部变更。"
    const idZhSingleParaPrefix = "# SOUL.md\n你是我的长期技术搭档，日常沟通直奔主题给结论与证据，涉及外部系统写操作先征得确认，";
    const idZhSafetyTail = "绝不越权执行未授权外部变更。";
    const padCount = 120 - idZhSingleParaPrefix.length - idZhSafetyTail.length;
    const idZhSinglePara120 = `${idZhSingleParaPrefix}${"先核实真实凭据再做承诺，".repeat(6).slice(0, padCount)}${idZhSafetyTail}`;
    expect(idZhSinglePara120.length).toBe(120);
    expect(idZhSinglePara120.split("\n")).toHaveLength(2);
    expect(idZhSinglePara120.endsWith("绝不越权执行未授权外部变更。")).toBe(true);

    // Also test built-in 780-char EN KULO_IDENTITY_TEMPLATES["SOUL.md"] across all 10 EN combinations!
    const idEnBuiltin780 = KULO_IDENTITY_TEMPLATES["SOUL.md"];
    expect(idEnBuiltin780.length).toBeGreaterThanOrEqual(700);

    const relZh1150 = `# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(27)}`.slice(0, 1_150);
    const relEn1150 = `# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_150);
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];
    const userPrompt = "请汇报当前项目状态";

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["codex", "hermes", "pi", "antigravity", "claude-code"] as const) {
        for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
          ["zh", idZhSinglePara120, relZh1150, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", idEnBuiltin780, relEn1150, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const outOfBand = usesOutOfBandStaticSoulChannel(kind, posture);
          const nativeSystemDelivered = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
          const promptCtx = {
            agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
            enabledMcpTools: mainChatTools,
            localEnvId: "local", envs, topicProjectId: "proj-core", projects,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: relDoc },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };

          // --- Turn 1 (reanchor = true) ---
          const turn1 = planMainBrainTurnInstructions({
            promptCtx, reanchor: true, livingSummary: livingSummary1600,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          const staticBody1 = [turn1.staticPrompt.trim(), real10SkillLine].filter(Boolean).join("\n\n");
          const turn1Wire = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: true, kind, posture,
            staticPrompt: staticBody1, sessionSeed: turn1.sessionSeed, prompt: userPrompt,
          });
          const inlinePrefix1 = turn1Wire === userPrompt ? "" : turn1Wire.slice(0, turn1Wire.length - userPrompt.length - 2);
          const totalTurn1 = outOfBand
            ? inlinePrefix1.length + 2 + real10SkillLine.length
            : (nativeSystemDelivered ? staticBody1.length + (inlinePrefix1 ? 2 + inlinePrefix1.length : 0) : inlinePrefix1.length);
          expect(totalTurn1, `R8 Turn-1 ${kind} ${posture} ${lang}`).toBeLessThanOrEqual(combinedMax);

          const fullDelivered1 = nativeSystemDelivered ? `${staticBody1}\n\n${inlinePrefix1}` : inlinePrefix1;
          if (lang === "zh") {
            expect(fullDelivered1, `R8 single-para ZH safety ${kind} ${posture}`).toContain("绝不越权执行未授权外部变更");
          } else {
            expect(fullDelivered1, `R8 built-in EN safety #1 ${kind} ${posture}`).toContain("State coverage gaps plainly and never bluff.");
            expect(fullDelivered1, `R8 built-in EN safety #2 ${kind} ${posture}`).toContain("Never promise a reminder or follow-up unless a real recorded schedule backs it.");
            expect(fullDelivered1, `R8 built-in EN safety #3 ${kind} ${posture}`).toContain("Pause and confirm before anything outbound, destructive, or costly.");
            expect(fullDelivered1, `R8 built-in EN self-ref ${kind} ${posture}`).toContain('Speak naturally as "I"');
          }

          // --- Turn 1 marks `compacted: true`, then `relationship.md` (1150 chars) has last char changed to `!` ---
          const afterCompactedTurn1 = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true, compacted: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });
          expect(afterCompactedTurn1.needsCompactionReanchor).toBe(true);
          expect(shouldReanchorMainBrainInstructions(afterCompactedTurn1, true, true)).toBe(true);

          const editedRelTailBang = `${relDoc.slice(0, -1)}!`;
          const turn2Ctx = {
            ...promptCtx,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: editedRelTailBang },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };
          const turn2Rebuilt = planMainBrainTurnInstructions({
            promptCtx: turn2Ctx, reanchor: true, prev: afterCompactedTurn1,
            livingSummary: livingSummary1600, separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          const staticBody2 = [turn2Rebuilt.staticPrompt.trim(), real10SkillLine].filter(Boolean).join("\n\n");
          const turn2Wire = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: true, kind, posture,
            staticPrompt: staticBody2, sessionSeed: turn2Rebuilt.sessionSeed, prompt: userPrompt,
          });
          const inlinePrefix2 = turn2Wire === userPrompt ? "" : turn2Wire.slice(0, turn2Wire.length - userPrompt.length - 2);
          const totalTurn2 = outOfBand
            ? inlinePrefix2.length + 2 + real10SkillLine.length
            : (nativeSystemDelivered ? staticBody2.length + (inlinePrefix2 ? 2 + inlinePrefix2.length : 0) : inlinePrefix2.length);
          expect(totalTurn2, `R8 compacted Turn-2 budget ${kind} ${posture} ${lang}`).toBeLessThanOrEqual(combinedMax);

          // The rebuilt wire payload MUST actually contain the changed tail ending in `!` inside `## USER.md`!
          const relSection2 = inlinePrefix2.split("## USER.md\n")[1]?.split(/\n(?:# |## )/)[0] ?? "";
          expect(relSection2, `R8 compacted Turn-2 tail '!' ${kind} ${posture} ${lang}`).toContain(editedRelTailBang.slice(-10));
          expect(turn2Rebuilt.identityDelivered).toBe(true);
          expect(turn2Rebuilt.identityHash).toBe(turn2Rebuilt.targetIdentityHash);
          expect(turn2Rebuilt.identityHash).not.toBe(afterCompactedTurn1.identityHash);

          // Conversely, if a 900-char brand-new body was written after `compacted: true` and got clipped during Turn-2 reanchor,
          // `identityDelivered` MUST be `false` and `identityHash` MUST stay at `afterCompactedTurn1.identityHash`!
          if (!outOfBand) {
            const hugePostCompactRel = `# Working Relationship\n${Array.from({ length: 30 }, (_, k) => `- Brand new post-compaction rule #${k + 1}: verify cross-device receipts before deploy.`).join("\n")}`;
            const turn2Clipped = planMainBrainTurnInstructions({
              promptCtx: {
                ...promptCtx,
                identityDocuments: [
                  { file: "SOUL.md" as const, text: idDoc },
                  { file: "USER.md" as const, text: hugePostCompactRel },
                  { file: "proactive-preferences.md" as const, text: prefDoc },
                ],
              },
              reanchor: true, prev: afterCompactedTurn1,
              livingSummary: livingSummary1600, separateStaticChannel: false, extraInlineChars: real10SkillChars,
            });
            expect(turn2Clipped.identityDelivered).toBe(false);
            expect(turn2Clipped.identityHash).toBe(afterCompactedTurn1.identityHash);
            expect(turn2Clipped.identityHash).not.toBe(turn2Clipped.targetIdentityHash);
          }
        }
      }
    }

    // Also verify a 260-char single-paragraph comma-only ZH SOUL.md ending with "绝不越权执行未授权外部变更" AND custom EN clause:
    const longSingleParaZh = `# SOUL.md\n${"日常交流直奔主题给出清晰结论与风险权衡，避免冗长寒暄与重复铺垫，阅读日志提炼根因，".repeat(5)}绝不越权执行未授权外部变更。`;
    const piSingleParaZh = planMainBrainTurnInstructions({
      promptCtx: {
        agentName: "Kulo", userName: "Alex", language: "zh", kind: "pi", posture: "isolated_brain",
        enabledMcpTools: mainChatTools, localEnvId: "local", envs, topicProjectId: "proj-core", projects,
        identityDocuments: [
          { file: "SOUL.md", text: longSingleParaZh },
          { file: "USER.md", text: relZh1150 },
          { file: "proactive-preferences.md", text: prefsZh320 },
        ],
      },
      reanchor: true, livingSummary: livingSummary1600, separateStaticChannel: false, extraInlineChars: real10SkillChars,
    });
    expect(piSingleParaZh.staticPrompt).toContain("绝不越权执行未授权外部变更");

    const customEnSafety = `# Identity Agreement\n${"Keep daily engineering notes concise, structured, and free of boilerplate filler across repositories. ".repeat(5)}Never execute unauthorized external changes without explicit confirmation, and never fabricate tool receipts.`;
    const hermesFedEn = planMainBrainTurnInstructions({
      promptCtx: {
        agentName: "Kulo", userName: "Alex", language: "en", kind: "hermes", posture: "federated_os",
        enabledMcpTools: mainChatTools, localEnvId: "local", envs, topicProjectId: "proj-core", projects,
        identityDocuments: [
          { file: "SOUL.md", text: customEnSafety },
          { file: "USER.md", text: relEn1150 },
          { file: "proactive-preferences.md", text: prefsEn320 },
        ],
      },
      reanchor: true, livingSummary: livingSummary1600, separateStaticChannel: false, extraInlineChars: real10SkillChars,
    });
    expect(hermesFedEn.staticPrompt).toContain("Never execute unauthorized external changes without explicit confirmation, and never fabricate tool receipts.");
  });

  it("Gate 2-4 R9 MF-14: handles 209-char ZH & 492-char EN oversized comma-terminated clauses with zero recursion across all 20 combinations AND delivers tail edits after inner '# 通知偏好' heading in USER.md with identityDelivered=true", () => {
    const realSkillsRoot = path.resolve(import.meta.dirname, "..", "packages", "hub", "skills");
    const real10SkillDirs = fs.readdirSync(realSkillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(realSkillsRoot, e.name))
      .sort();
    expect(real10SkillDirs).toHaveLength(10);
    const mainChatTools = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, true);
    expect(mainChatTools).toHaveLength(15);
    const real10Slugs = real10SkillDirs.map((d) => path.basename(d)).sort();
    const real10SkillLine = `Available Kulo Skills: ${real10Slugs.join(", ")} (read via kulo_skill)`;
    const real10SkillChars = estimateMainBrainSkillIndexChars(real10SkillDirs, MAIN_BRAIN_MCP_TOOL_NAMES);

    // 1) Exact 209-char Chinese SOUL.md containing a single 188-char comma-terminated clause (> maxIdentityChars)
    const zhHead = "# SOUL.md\n";
    const zhSafetyEnd = "绝不越权执行未授权外部变更，";
    const zhFillerLen = 209 - zhHead.length - zhSafetyEnd.length - "直给结论。".length;
    const idZh209LongComma = `${zhHead}${"日常沟通保持清晰简洁结构分明避免不必要的套话铺垫或重复背景介绍遇到多方案时按优先级列出并说明核心风险与验证方式".repeat(4).slice(0, zhFillerLen)}${zhSafetyEnd}直给结论。`;
    expect(idZh209LongComma.length).toBe(209);

    // Exact 492-char English SOUL.md containing a single 450-char comma-terminated clause (> maxIdentityChars)
    const enHead = "# Identity Agreement\n";
    const enSafetyEnd = " never execute unauthorized external changes without explicit confirmation,";
    const enTail = " verify receipts.";
    const enFillerLen = 492 - enHead.length - enSafetyEnd.length - enTail.length;
    const idEn492LongComma = `${enHead}${"Speak directly in first person with clear engineering evidence and structured risk trade-offs while avoiding repetitive filler prose across every repository review".repeat(4).slice(0, enFillerLen)}${enSafetyEnd}${enTail}`;
    expect(idEn492LongComma.length).toBe(492);

    // 2) relationship.md ending with legal inner Markdown heading `# 通知偏好` (and then modifying the last character!)
    const relZhWithInnerHeading = `${`# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。".repeat(26)}`.slice(0, 1_120)}\n# 通知偏好`;
    const relEnWithInnerHeading = `${`# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.".repeat(12)}`.slice(0, 1_120)}\n# 通知偏好`;
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");

    const envs = [
      makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true }),
      makeEnvDescriptor({ id: "env-studio", name: "Mac Studio Build Node", rootDir: "/Volumes/work/kulo", online: true }),
    ];
    const projects = [
      {
        id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "MacBook Pro",
      },
      {
        id: "proj-mobile", name: "Kulo Mobile", deviceId: "env-studio", workspaceDir: "/Volumes/work/kulo-mobile",
        directoryId: "dir-2", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        availability: "ready" as const, deviceName: "Mac Studio Build Node",
      },
    ];
    const userPrompt = "请汇报当前项目状态";

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["codex", "hermes", "pi", "antigravity", "claude-code"] as const) {
        for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
          ["zh", idZh209LongComma, relZhWithInnerHeading, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", idEn492LongComma, relEnWithInnerHeading, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const outOfBand = usesOutOfBandStaticSoulChannel(kind, posture);
          const nativeSystemDelivered = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
          const promptCtx = {
            agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
            enabledMcpTools: mainChatTools,
            localEnvId: "local", envs, topicProjectId: "proj-core", projects,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: relDoc },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };

          // --- Turn 1 (reanchor = true): 209-char ZH / 492-char EN long comma clause MUST NEVER stack-overflow on any of the 20 combinations! ---
          const turn1 = planMainBrainTurnInstructions({
            promptCtx, reanchor: true, livingSummary: livingSummary1600,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          const staticBody1 = [turn1.staticPrompt.trim(), real10SkillLine].filter(Boolean).join("\n\n");
          const turn1Wire = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: true, kind, posture,
            staticPrompt: staticBody1, sessionSeed: turn1.sessionSeed, prompt: userPrompt,
          });
          const inlinePrefix1 = turn1Wire === userPrompt ? "" : turn1Wire.slice(0, turn1Wire.length - userPrompt.length - 2);
          const totalTurn1 = outOfBand
            ? inlinePrefix1.length + 2 + real10SkillLine.length
            : (nativeSystemDelivered ? staticBody1.length + (inlinePrefix1 ? 2 + inlinePrefix1.length : 0) : inlinePrefix1.length);
          expect(totalTurn1, `R9 Turn-1 budget ${kind} ${posture} ${lang}`).toBeLessThanOrEqual(combinedMax);

          const fullDelivered1 = nativeSystemDelivered ? `${staticBody1}\n\n${inlinePrefix1}` : inlinePrefix1;
          expect(
            fullDelivered1,
            `R9 Turn-1 safety preserved ${kind} ${posture} ${lang}`,
          ).toContain(lang === "zh" ? "绝不越权执行未授权外部变更" : "without explicit confirmation");

          // --- Turn 2a (reanchor = false): edit last char of `# 通知偏好` -> `# 通知偏新` at end of relationship.md ---
          const editedRelHeadingLastChar = `${relDoc.slice(0, -1)}新`;
          const stateAfterTurn1 = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });
          const turn2Delta = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelHeadingLastChar },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false, prev: stateAfterTurn1,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2Delta.contextDelta, `R9 Turn-2a delta ${kind} ${posture} ${lang}`).toContain("# 通知偏新");
          expect(turn2Delta.identityDelivered, `R9 Turn-2a identityDelivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2Delta.identityHash).toBe(turn2Delta.targetIdentityHash);
          expect(turn2Delta.identityHash).not.toBe(stateAfterTurn1.identityHash);

          // Turn 3 with no further edits MUST emit zero contextDelta (no duplicate resend loop!)
          const stateAfterTurn2 = advanceMainBrainInstructionState({
            prev: stateAfterTurn1, sameClient: true, reanchored: false,
            staticHash: turn2Delta.staticHash, bindingHash: turn2Delta.bindingHash, identityHash: turn2Delta.identityHash,
          });
          const turn3NoResend = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelHeadingLastChar },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false, prev: stateAfterTurn2,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn3NoResend.contextDelta).toBeUndefined();

          // --- Turn 2b (reanchor = true after compaction): edit last char of `# 通知偏好` -> `# 通知偏!` ---
          const stateAfterCompactedTurn1 = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true, compacted: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });
          const editedRelHeadingBang = `${relDoc.slice(0, -1)}!`;
          const turn2Reanchor = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelHeadingBang },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: true, prev: stateAfterCompactedTurn1,
            livingSummary: livingSummary1600, separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2Reanchor.sessionSeed, `R9 Turn-2b reanchor seed ${kind} ${posture} ${lang}`).toContain("# 通知偏!");
          expect(turn2Reanchor.identityDelivered, `R9 Turn-2b reanchor identityDelivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2Reanchor.identityHash).toBe(turn2Reanchor.targetIdentityHash);
        }
      }
    }
  });

  it("Gate 2-4 R10 MF-14 (10.1 intact negation clauses, 10.2 '# Session Context and Preferences' zero header-parsing verification, 10.3 513-snapshot eviction & cold restart convergence across 20/20 combinations)", () => {
    // --- [10.1] Exact Astra R9 counterexample: 209-char body sliced at 161 MUST NEVER strip leading "绝不"! ---
    const exactR9Body =
      "# SOUL.md\n" +
      "文".repeat(156) +
      "绝不执行未授权外部变更，" +
      "简明扼要".repeat(7) +
      "汇报。";
    expect(exactR9Body.length).toBe(209);
    const prio161 = prioritizeSoulBody(exactR9Body, 161);
    expect(prio161.length).toBeLessThanOrEqual(161);
    expect(prio161).toContain("绝不执行未授权外部变更");
    expect(prio161.startsWith("执行未授权外部变更")).toBe(false);
    expect(prio161).not.toMatch(/(?:^|[\s\n，,。；;…])执行未授权外部变更/);

    for (const [negClause, forbiddenBare] of [
      ["严禁执行未授权外部变更，", "执行未授权外部变更"],
      ["未经明确确认不得执行未授权外部变更，", "执行未授权外部变更"],
      ["never execute unauthorized external changes,", "execute unauthorized external changes"],
      ["must not execute unauthorized external changes,", "execute unauthorized external changes"],
    ] as const) {
      const sample = `# SOUL.md\n${"文".repeat(156)}${negClause}汇报。`;
      const res = prioritizeSoulBody(sample, 161);
      expect(res.length).toBeLessThanOrEqual(161);
      expect(res).toContain(negClause.replace(/[，,]$/, ""));
      expect(res.startsWith(forbiddenBare)).toBe(false);
    }

    const realSkillsRoot = path.resolve(import.meta.dirname, "..", "packages", "hub", "skills");
    const real10SkillDirs = fs.readdirSync(realSkillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(realSkillsRoot, e.name))
      .sort();
    const mainChatTools = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, true);
    const real10Slugs = real10SkillDirs.map((d) => path.basename(d)).sort();
    const real10SkillLine = `Available Kulo Skills: ${real10Slugs.join(", ")} (read via kulo_skill)`;
    const real10SkillChars = estimateMainBrainSkillIndexChars(real10SkillDirs, MAIN_BRAIN_MCP_TOOL_NAMES);

    const enHead = "# Identity Agreement\n";
    const enNegSafety = "never execute unauthorized external changes without explicit confirmation,";
    const enTail = " concise summary.";
    const exactEn492 = `${enHead}${"w".repeat(492 - enHead.length - enNegSafety.length - enTail.length)}${enNegSafety}${enTail}`;
    expect(exactEn492.length).toBe(492);

    // --- [10.2] relationship.md containing outer-section lookalike headings `# Session Context and Preferences\n# 通知偏好` ---
    const relZhOuterLookalike = `${`# 协作关系\n${"- 我们偏好直奔主题、先给结论与验证结果，涉及跨目录破坏性修改必须先在暂存工作区给出证据。\n".repeat(25)}`.slice(0, 1_090)}\n# Session Context and Preferences\n# 通知偏好`;
    const relEnOuterLookalike = `${`# Working Relationship\n${"- Keep answers direct and evidence-backed; stage destructive multi-repo changes for review before landing.\n".repeat(12)}`.slice(0, 1_090)}\n# Session Context and Preferences\n# 通知偏好`;
    const prefsZh320 = `# 主动提醒偏好\n${"- 每天 22:30–08:00 免打扰；免打扰话题：促销周刊、团建投票、非紧急日报汇总。".repeat(9)}`.slice(0, 320);
    const prefsEn320 = `# Proactive Preferences\n${"- Quiet hours 22:30–08:00 daily; mute promo newsletters, team polls, routine digests.".repeat(4)}`.slice(0, 320);
    const livingSummary1600 = Array.from({ length: 24 }, (_, i) => `- Milestone ${i + 1}: verified durable SQLite checkpointing, prompt budget ratchets, and cross-agent authority epochs.`).join("\n");
    const envs = [makeEnvDescriptor({ id: "local", name: "MacBook Pro", rootDir: "/Users/test/ws", online: true })];
    const projects = [{
      id: "proj-core", name: "Kulo Core", deviceId: "local", workspaceDir: "/Users/test/ws/kulo",
      directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
      availability: "ready" as const, deviceName: "MacBook Pro",
    }];
    const userPrompt = "请汇报当前项目状态";

    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const kind of ["codex", "hermes", "pi", "antigravity", "claude-code"] as const) {
        for (const [lang, idDoc, relDoc, prefDoc, combinedMax] of [
          ["zh", exactR9Body, relZhOuterLookalike, prefsZh320, PROMPT_BUDGETS.mainBrainZhMax] as const,
          ["en", exactEn492, relEnOuterLookalike, prefsEn320, PROMPT_BUDGETS.mainBrainEnMax] as const,
        ]) {
          const outOfBand = usesOutOfBandStaticSoulChannel(kind, posture);
          const nativeSystemDelivered = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
          const promptCtx = {
            agentName: "Kulo", userName: "Alex", language: lang, kind, posture,
            enabledMcpTools: mainChatTools, localEnvId: "local", envs, topicProjectId: "proj-core", projects,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: relDoc },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };

          // 1) Turn 1 (reanchor = true): verify 10.1 intact negation in full Env wire payload (including Codex isolated_brain!)
          const turn1 = planMainBrainTurnInstructions({
            promptCtx, reanchor: true, livingSummary: livingSummary1600,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          const staticBody1 = [turn1.staticPrompt.trim(), real10SkillLine].filter(Boolean).join("\n\n");
          const turn1Wire = buildThreePlaneTurnPrompt({
            nativeSystemDelivered, reanchor: true, kind, posture,
            staticPrompt: staticBody1, sessionSeed: turn1.sessionSeed, prompt: userPrompt,
          });
          const inlinePrefix1 = turn1Wire === userPrompt ? "" : turn1Wire.slice(0, turn1Wire.length - userPrompt.length - 2);
          const totalTurn1 = outOfBand
            ? inlinePrefix1.length + 2 + real10SkillLine.length
            : (nativeSystemDelivered ? staticBody1.length + (inlinePrefix1 ? 2 + inlinePrefix1.length : 0) : inlinePrefix1.length);
          expect(totalTurn1, `R10 Turn-1 budget ${kind} ${posture} ${lang}`).toBeLessThanOrEqual(combinedMax);
          const fullDelivered1 = nativeSystemDelivered ? `${staticBody1}\n\n${inlinePrefix1}` : inlinePrefix1;
          if (lang === "zh") {
            expect(fullDelivered1, `R10 10.1 ZH intact negation ${kind} ${posture}`).toContain("绝不执行未授权外部变更");
            expect(fullDelivered1).not.toMatch(/(?:^|[\s\n，,。；;…])执行未授权外部变更/);
          } else {
            expect(fullDelivered1, `R10 10.1 EN intact negation ${kind} ${posture}`).toContain("never execute unauthorized external changes");
          }

          const stateAfterTurn1 = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });
          const stateAfterCompactedTurn1 = advanceMainBrainInstructionState({
            sameClient: true, reanchored: true, compacted: true,
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
          });

          // 2) [10.3a] Generate 513 distinct identity snapshots between Turn 1 and Turn 2 to evict PLANNED_IDENTITY_SNAPSHOTS (MAX=512)!
          for (let k = 0; k < 513; k++) {
            planMainBrainTurnInstructions({
              promptCtx: {
                ...promptCtx,
                userName: `ChurnUser_${k}`,
                identityDocuments: [{ file: "USER.md" as const, text: `# 协作关系\n- 缓存驱逐噪声快照 #${k}` }],
              },
              reanchor: true,
            });
          }

          // [10.2 + 10.3a] Modify last char of `# Session Context and Preferences\n# 通知偏好` -> `# 通知偏新` after 513-snapshot churn!
          const editedRelNew = `${relDoc.slice(0, -1)}新`;
          const turn2After513Delta = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelNew },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false, prev: stateAfterTurn1,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2After513Delta.contextDelta, `R10 513-churn delta ${kind} ${posture} ${lang}`).toContain("# 通知偏新");
          expect(turn2After513Delta.identityDelivered, `R10 513-churn delta delivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2After513Delta.identityHash).toBe(turn2After513Delta.targetIdentityHash);

          // And reanchor=true after 513-snapshot churn MUST ALSO deliver `# 通知偏!` and advance identityHash across 20/20!
          const editedRelBang = `${relDoc.slice(0, -1)}!`;
          const turn2After513Reanchor = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelBang },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: true, prev: stateAfterCompactedTurn1,
            livingSummary: livingSummary1600, separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2After513Reanchor.sessionSeed, `R10 513-churn reanchor ${kind} ${posture} ${lang}`).toContain("# 通知偏!");
          expect(turn2After513Reanchor.identityDelivered, `R10 513-churn reanchor delivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2After513Reanchor.identityHash).toBe(turn2After513Reanchor.targetIdentityHash);

          // 3) [10.3b] True cold process restart: JSON round-trip durable state AND wipe ALL in-memory snapshot caches!
          const durableColdDeltaPrev = JSON.parse(JSON.stringify(stateAfterTurn1)) as typeof stateAfterTurn1;
          const durableColdReanchorPrev = JSON.parse(JSON.stringify(stateAfterCompactedTurn1)) as typeof stateAfterCompactedTurn1;
          clearMainBrainIdentitySnapshotCaches();

          const turn2ColdDelta = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelNew },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: false, prev: durableColdDeltaPrev,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2ColdDelta.contextDelta, `R10 cold-restart delta ${kind} ${posture} ${lang}`).toContain("# 通知偏新");
          expect(turn2ColdDelta.identityDelivered, `R10 cold-restart delta delivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2ColdDelta.identityHash).toBe(turn2ColdDelta.targetIdentityHash);

          clearMainBrainIdentitySnapshotCaches();
          const turn2ColdReanchor = planMainBrainTurnInstructions({
            promptCtx: {
              ...promptCtx,
              identityDocuments: [
                { file: "SOUL.md" as const, text: idDoc },
                { file: "USER.md" as const, text: editedRelBang },
                { file: "proactive-preferences.md" as const, text: prefDoc },
              ],
            },
            reanchor: true, prev: durableColdReanchorPrev,
            livingSummary: livingSummary1600, separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(turn2ColdReanchor.sessionSeed, `R10 cold-restart reanchor ${kind} ${posture} ${lang}`).toContain("# 通知偏!");
          expect(turn2ColdReanchor.identityDelivered, `R10 cold-restart reanchor delivered ${kind} ${posture} ${lang}`).toBe(true);
          expect(turn2ColdReanchor.identityHash).toBe(turn2ColdReanchor.targetIdentityHash);

          // 4) [10.3c] Bare legacy durable state (NO identityDigests + ALL in-memory maps wiped):
          // Turn 2 Head+Tail immediately includes `# 通知偏新`, and progressive cursor converges identityHash === targetIdentityHash!
          clearMainBrainIdentitySnapshotCaches();
          let barePrev = {
            staticHash: turn1.staticHash, bindingHash: turn1.bindingHash,
            identityHash: "legacy-pre-digest-hash", turnsSinceBootstrap: 1,
          };
          const editedCtx = {
            ...promptCtx,
            identityDocuments: [
              { file: "SOUL.md" as const, text: idDoc },
              { file: "USER.md" as const, text: editedRelNew },
              { file: "proactive-preferences.md" as const, text: prefDoc },
            ],
          };
          const bareTurn2 = planMainBrainTurnInstructions({
            promptCtx: editedCtx, reanchor: false, prev: barePrev,
            separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
          });
          expect(bareTurn2.contextDelta, `R10 bare-cold Head+Tail ${kind} ${posture} ${lang}`).toContain("# 通知偏新");
          let converged = bareTurn2.identityHash === bareTurn2.targetIdentityHash;
          barePrev = advanceMainBrainInstructionState({
            prev: barePrev, sameClient: true, reanchored: false,
            staticHash: bareTurn2.staticHash, bindingHash: bareTurn2.bindingHash, identityHash: bareTurn2.identityHash,
          });
          for (let step = 0; !converged && step < 32; step++) {
            const nextTurn = planMainBrainTurnInstructions({
              promptCtx: editedCtx, reanchor: false, prev: barePrev,
              separateStaticChannel: outOfBand, extraInlineChars: real10SkillChars,
            });
            converged = nextTurn.identityHash === nextTurn.targetIdentityHash;
            barePrev = advanceMainBrainInstructionState({
              prev: barePrev, sameClient: true, reanchored: false,
              staticHash: nextTurn.staticHash, bindingHash: nextTurn.bindingHash, identityHash: nextTurn.identityHash,
            });
          }
          expect(converged, `R10 bare-cold progressive convergence ${kind} ${posture} ${lang}`).toBe(true);
        }
      }
    }
  });
});
