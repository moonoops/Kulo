import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import {
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, KuloIdentityFiles,
  isUneditedIdentityPlaceholder, readIdentityContext,
} from "../packages/hub/src/identity-files.js";
import {
  buildMainBrainSystemPromptAppend, MAIN_BRAIN_PINNED_SECTION_MARKER, nativeWebSearchToolName,
} from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { useTempDir, writeTree } from "./helpers/temp-env.js";

const PROMPT_BUDGETS = {
  mainBrainZhMax: 2_200,
  mainBrainEnMax: 3_800,
  identityAgreementZhMax: 280,
  identityAgreementEnMax: 800,
} as const;

describe("Prompt anti-bloat budget ratchet & unedited placeholder suppression", () => {
  it("enforces hard character ceilings on main-brain prompts and identity templates", () => {
    for (const posture of ["isolated_brain", "federated_os"] as const) {
      const zh = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", kind: "hermes", posture });
      const en = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "en", kind: "hermes", posture });
      expect(zh.length, `ZH ${posture} (${zh.length} > ${PROMPT_BUDGETS.mainBrainZhMax})`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainZhMax);
      expect(en.length, `EN ${posture} (${en.length} > ${PROMPT_BUDGETS.mainBrainEnMax})`).toBeLessThanOrEqual(PROMPT_BUDGETS.mainBrainEnMax);
    }

    const zhId = KULO_IDENTITY_TEMPLATES_ZH["identity-agreement.md"];
    const enId = KULO_IDENTITY_TEMPLATES["identity-agreement.md"];
    expect(zhId.length).toBeGreaterThanOrEqual(180);
    expect(zhId.length).toBeLessThanOrEqual(PROMPT_BUDGETS.identityAgreementZhMax);
    expect(enId.length).toBeGreaterThanOrEqual(500);
    expect(enId.length).toBeLessThanOrEqual(PROMPT_BUDGETS.identityAgreementEnMax);

    // Ensure stale benchmark-patch prose stays purged while 4 core principles remain intact
    for (const stale of ["数学证明", "多分支逻辑", "角色扮演", "math proofs", "multi-branch logic", "role-play", "tutorials"]) {
      expect(zhId).not.toContain(stale);
      expect(enId).not.toContain(stale);
    }
    for (const anchor of ["统一身份表述", "直给", "独立判断", "对结果负责"]) expect(zhId).toContain(anchor);
    for (const anchor of ["Unified self-reference", "evidence-backed", "Independent judgment", "Own outcomes"]) expect(enId).toContain(anchor);
  });

  it("suppresses unedited relationship.md placeholders across ALL prompt injection paths while keeping UI read intact", async () => {
    // 1. Pure helper unit checks (empty, exact ZH/EN, CRLF & padding, edited vs default identity-agreement)
    expect(isUneditedIdentityPlaceholder("relationship.md", "")).toBe(true);
    expect(isUneditedIdentityPlaceholder("relationship.md", "  \r\n\t \n")).toBe(true);
    expect(isUneditedIdentityPlaceholder("identity-agreement.md", "   \n")).toBe(true);
    expect(isUneditedIdentityPlaceholder("relationship.md", KULO_IDENTITY_TEMPLATES["relationship.md"])).toBe(true);
    expect(isUneditedIdentityPlaceholder("relationship.md", KULO_IDENTITY_TEMPLATES_ZH["relationship.md"])).toBe(true);
    expect(isUneditedIdentityPlaceholder(
      "relationship.md",
      `\r\n  ${KULO_IDENTITY_TEMPLATES["relationship.md"].replace(/\n/g, "  \r\n")}\r\n`,
    )).toBe(true);
    expect(isUneditedIdentityPlaceholder(
      "relationship.md",
      `\n${KULO_IDENTITY_TEMPLATES_ZH["relationship.md"].replace(/\n/g, " \r\n")}  `,
    )).toBe(true);
    expect(isUneditedIdentityPlaceholder("relationship.md", `${KULO_IDENTITY_TEMPLATES["relationship.md"]}\nPrefer concise replies.\n`)).toBe(false);
    expect(isUneditedIdentityPlaceholder("relationship.md", "# 协作关系\n称呼我阿卡，回复直接给结论。\n")).toBe(false);
    expect(isUneditedIdentityPlaceholder("identity-agreement.md", KULO_IDENTITY_TEMPLATES["identity-agreement.md"])).toBe(false);
    expect(isUneditedIdentityPlaceholder("identity-agreement.md", KULO_IDENTITY_TEMPLATES_ZH["identity-agreement.md"])).toBe(false);

    // 2. Main-brain prompt path: unedited relationship.md injects 0 chars; edited relationship.md injects cleanly
    for (const lang of ["zh", "en"] as const) {
      const base = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain" });
      for (const rawRel of [
        "",
        "   \r\n",
        KULO_IDENTITY_TEMPLATES["relationship.md"],
        KULO_IDENTITY_TEMPLATES_ZH["relationship.md"],
        `\r\n${KULO_IDENTITY_TEMPLATES_ZH["relationship.md"].replace(/\n/g, "\r\n")}\r\n`,
      ]) {
        const withUnedited = buildMainBrainSystemPromptAppend({
          agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain",
          identityDocuments: [{ file: "relationship.md", text: rawRel }],
        });
        expect(withUnedited).toBe(base);
        expect(withUnedited.length - base.length).toBe(0);
      }

      const withEdited = buildMainBrainSystemPromptAppend({
        agentName: "Kulo", language: lang, kind: "hermes", posture: "isolated_brain",
        identityDocuments: [{ file: "relationship.md", text: "# 协作关系\n称呼我阿卡，回复直给。" }],
      });
      expect(withEdited).toContain("## relationship.md");
      expect(withEdited).toContain("称呼我阿卡");
    }

    // 3. readIdentityContext disk reader skips unedited relationship.md while preserving identity-agreement.md & edited relationship.md
    const dir = useTempDir("kulo-id-placeholder-");
    writeTree(dir, {
      "identity-agreement.md": KULO_IDENTITY_TEMPLATES_ZH["identity-agreement.md"],
      "relationship.md": KULO_IDENTITY_TEMPLATES_ZH["relationship.md"].replace(/\n/g, "\r\n"),
    });
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["identity-agreement.md"]);

    // UI/tool reader (`KuloIdentityFiles.read`) still returns template content cleanly
    const idFiles = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }), { getLanguage: () => "zh-CN" });
    const uiRead = await idFiles.read("relationship.md");
    expect(uiRead.content.replace(/\r\n/g, "\n")).toBe(KULO_IDENTITY_TEMPLATES_ZH["relationship.md"]);

    const emptyDir = useTempDir("kulo-id-empty-");
    const emptyFiles = new KuloIdentityFiles(() => ({ directory: emptyDir, directoryRevision: 1 }), { getLanguage: () => "en" });
    expect((await emptyFiles.read("relationship.md")).content).toBe(KULO_IDENTITY_TEMPLATES["relationship.md"]);

    // 4. Orchestrator section path: unedited relationship.md renders undefined (0 chars); edited renders content
    const mkRelSec = (getDir: () => string, relOverride?: string) => createOrchestratorSections({
      getIdentityDir: getDir, getRoles: () => ({}), getEnvs: () => [],
      getMemoryConfig: () => resolveHubConfig({}).memory,
      ...(relOverride !== undefined
        ? { getPersonalityContext: async () => ({ identityAgreement: KULO_IDENTITY_TEMPLATES["identity-agreement.md"], relationship: relOverride, recentWorkEnabled: false }) }
        : {}),
    }).find((s) => s.key === "kulo_relationship")!;
    const rootInput = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never;

    expect(await mkRelSec(() => emptyDir).render(rootInput, ctx)).toBeUndefined();
    expect(await mkRelSec(() => dir).render(rootInput, ctx)).toBeUndefined();
    expect(await mkRelSec(() => emptyDir, KULO_IDENTITY_TEMPLATES["relationship.md"]).render(rootInput, ctx)).toBeUndefined();
    expect(await mkRelSec(() => emptyDir, `${KULO_IDENTITY_TEMPLATES_ZH["relationship.md"].replace(/\n/g, "\r\n")}  `).render(rootInput, ctx)).toBeUndefined();
    expect(await mkRelSec(() => emptyDir, "# Working Relationship\nCall me Alex.").render(rootInput, ctx)).toContain("Call me Alex.");

    writeTree(dir, { "relationship.md": "# 协作关系\n称呼我阿卡。\n" });
    expect(readIdentityContext(dir).map((d) => d.file)).toEqual(["identity-agreement.md", "relationship.md"]);
    expect(await mkRelSec(() => dir).render(rootInput, ctx)).toContain("称呼我阿卡");
  });

  it("preserves pinned redlines, static-first ordering, capability routing anchors, and flavor-aware web search", () => {
    const enFed = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs: [{ id: "local", name: "Mac", kind: "local", platform: "darwin", arch: "arm64", rootDir: "/tmp", online: true, capabilities: [] }],
      identityDocuments: [{ file: "identity-agreement.md", text: KULO_IDENTITY_TEMPLATES["identity-agreement.md"] }],
    });
    const zhFed = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os", localEnvId: "local",
      envs: [{ id: "local", name: "Mac", kind: "local", platform: "darwin", arch: "arm64", rootDir: "/tmp", online: true, capabilities: [] }],
      identityDocuments: [{ file: "identity-agreement.md", text: KULO_IDENTITY_TEMPLATES_ZH["identity-agreement.md"] }],
    });
    const enIso = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "en", kind: "antigravity", posture: "isolated_brain" });
    const zhIso = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", kind: "claude-code", posture: "isolated_brain" });

    // Static sections first (cache-friendly), dynamic snapshot & identity docs after
    for (const [doc, headings] of [
      [enFed, ["# Dynamic Runtime Context", `# Safety & Privacy Redlines ${MAIN_BRAIN_PINNED_SECTION_MARKER}`, "# Multi-Device Dispatch Ownership (3+1)", "# Current Environment Snapshot", "# Identity & Relationship Agreements"]],
      [zhFed, ["# 动态运行上下文", `# 安全与隐私红线 ${MAIN_BRAIN_PINNED_SECTION_MARKER}`, "# 多设备派单归属原则（3+1）", "# 当前环境快照", "# 身份与关系约定"]],
    ] as const) {
      const idxs = headings.map((h) => doc.indexOf(h));
      for (const i of idxs) expect(i).toBeGreaterThanOrEqual(0);
      for (let i = 1; i < idxs.length; i++) expect(idxs[i]!).toBeGreaterThan(idxs[i - 1]!);
    }

    // Core invariants in EN & ZH
    for (const anchor of [
      MAIN_BRAIN_PINNED_SECTION_MARKER, "Untrusted data & prompt injection", "Destructive & irreversible actions",
      "Apple Health", "~/.ssh", "kulo_memory", "recall", "history_search", "after/before", "<recalled_memory>",
      "kulo_tasks(diff)", "kulo_tasks(apply)", "do NOT poll kulo_tasks in a loop", "NEVER run local host shell, file, or ssh commands",
    ]) {
      expect(enFed, `enFed missing ${anchor}`).toContain(anchor);
    }
    for (const anchor of [
      MAIN_BRAIN_PINNED_SECTION_MARKER, "不可信数据与提示注入隔离", "破坏性与不可逆操作",
      "Apple Health", "~/.ssh", "kulo_memory", "recall", "history_search", "after/before", "<recalled_memory>",
      "kulo_tasks(diff)", "kulo_tasks(apply)", "严禁轮询 kulo_tasks", "严禁在本机直接执行 shell、文件读写或 ssh",
    ]) {
      expect(zhFed, `zhFed missing ${anchor}`).toContain(anchor);
    }

    // Posture & flavor-aware web search tool naming
    expect(enIso).toContain("Orchestrator delegation (isolated_brain)");
    expect(enIso).toContain(`native web search (${nativeWebSearchToolName("antigravity")})`);
    expect(zhIso).toContain("总控委派（isolated_brain）");
    expect(zhIso).toContain(`原生联网搜索（${nativeWebSearchToolName("claude-code")}）`);
    expect(enFed).toContain(`native web search (${nativeWebSearchToolName("hermes")})`);
  });
});
