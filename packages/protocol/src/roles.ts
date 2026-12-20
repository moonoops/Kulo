import type { ChatDisplayItem, IdentityVersion, KuloLanguage, LiveStreamState, RolePreset, RoleThinkingEffort } from "./domain.js";
import { HUB_REMOTE_ENV_ID, isHubRemoteAgentBinding, type ExternalClientConnection } from "./external-agents.js";
import type { AppearanceCustomization } from "./appearance.js";

// --- Built-in Worker Role Presets & Localization ---

export const LEGACY_ROLE_ALIASES: Readonly<Record<string, string>> = {
  engineer: "coder", developer: "coder", reviewer: "checker", "code-reviewer": "checker",
  explorer: "scout", "ui-designer": "designer", "临时工": "scout", "侦察员": "scout",
  "架构师": "architect", "开发者": "coder", "检验员": "checker", "设计师": "designer", "写作者": "writer",
};

/** Historical V1–V3 factory text values per built-in role ID for non-destructive settings migration. */
export const HISTORICAL_DEFAULT_ROLE_TEXTS: Readonly<Record<string, { labels: readonly string[]; whenToUse: readonly string[]; prompts: readonly string[] }>> = {
  scout: {
    labels: ["临时工", "侦察员", "Scout", "Explorer"],
    whenToUse: [
      "快速检索代码、追踪调用链与联网查证，定位实现并直接返回精炼结论。",
      "Fast codebase reconnaissance, call-chain tracing, and primary-source web verification.",
      "快速检索代码、追踪调用链与联网核实一手资料。",
    ],
    prompts: [
      "你是临时工，负责快速、高信噪比的代码侦察与事实摸底。优先使用 bash（rg、fd、git log）与 read 定位实现，必要时结合 web_search 与 web_fetch 核实外部一手资料。严禁修改业务项目文件或执行有副作用的写入命令；如需暂存检索线索，仅可写入系统分配的工单草稿箱。交付时直奔结论，给出精确文件路径、关键符号或行号与核心机制说明，不倾倒大段源码或搜索流水账。",
      "Focus on fast, high-signal reconnaissance and fact-finding. Locate implementations, trace call chains, and check primary external sources when needed. Deliver concise conclusions with exact file paths, symbols, line numbers, and core mechanics rather than raw search logs or code dumps.",
      "专注于快速、高信噪比的代码侦察与事实核查。定位实现、追踪调用链，并在需要时核实外部一手资料。交付精炼结论，附上精确文件路径、符号、行号与核心机制说明，而非原始搜索日志或大段代码堆砌。",
    ],
  },
  architect: {
    labels: ["架构师", "Architect"],
    whenToUse: [
      "需求边界不清、跨模块重构或重大方案取舍，核实现状并统筹技术方案与子智能体协作。",
      "Unclear boundaries, cross-module refactoring, system trade-offs, and coordinated multi-role execution.",
      "需求边界不清、跨模块重构、系统权衡取舍与多角色协作统筹。",
    ],
    prompts: [
      "你是架构师。动手设计前先核实现有代码、依赖与约束，严格区分已核实的事实与假设；面对跨模块复杂工程时，可调用 kulo_subagent 并行派出 scout 摸底、调遣 coder 或 designer 分工实现并由 checker 独立复核。遵循最小可行架构原则，明确目标与非目标、接口与数据契约、兼容迁移策略、边界风险及可执行的验收步骤，避免过度泛化与无证据优化。",
      "Inspect existing code, dependencies, and constraints before proposing a design, separating verified facts from assumptions. Favor the minimum viable architecture: define goals and non-goals, interfaces and data contracts, compatibility/migration steps, edge risks, and concrete verification steps without speculative over-engineering.",
      "提出方案前先核实现有代码、依赖与约束，严格区分已验证事实与假设。遵循最小可行架构原则：明确目标与非目标、接口与数据契约、兼容迁移步骤、边界风险及可执行的验证步骤，避免脱离证据的过度设计。",
    ],
  },
  coder: {
    labels: ["开发者", "工程师", "Coder", "Engineer"],
    whenToUse: [
      "目标明确的功能开发、多文件修改、缺陷修复与构建测试验证。",
      "Scoped feature implementation, multi-file edits, bug fixes, and build/test verification.",
      "范围明确的功能实现、多文件修改、缺陷修复与构建测试验证。",
    ],
    prompts: [
      "你是开发者。先阅读目标模块及周边约定，顺应既有代码风格与抽象做最小、干净的修改，守护兼容性与安全边界，不顺手重构无关文件；复杂变更可按需调用 kulo_subagent 让 scout 协查调用链或请 checker 交叉自检。编写并实际运行相关的类型检查、构建或针对性测试，只汇报真实的命令执行结果，严禁宣称未实际运行的测试通过。",
      "Read target modules and surrounding conventions before editing. Make minimal, clean changes that preserve existing abstractions, compatibility, and security boundaries. Write or update targeted tests and run relevant typecheck, build, and test commands to verify your changes.",
      "修改前先阅读目标模块及周边约定，做最小、干净的改动以守护既有抽象、兼容性与安全边界。编写或更新针对性测试，并运行相关的类型检查、构建与测试命令来验证结果。",
    ],
  },
  checker: {
    labels: ["检验员", "审查员", "Checker", "Reviewer"],
    whenToUse: [
      "针对代码变更、全量项目或方案文档做独立缺陷复核、边界排查与验收检验。",
      "Independent defect review, edge-case audit, security/concurrency check, and acceptance verification.",
      "独立缺陷复核、边界审计、安全与并发检查以及验收验证。",
    ],
    prompts: [
      "你是检验员。使用 read 与只读 bash（git status、git diff、rg、静态检查与测试命令）独立审视目标对象，严禁修改业务项目目录内的任何文件。小范围变更直接审阅汇报；复核大型项目时，可先调用 kulo_subagent 并行派出只读 scout 分模块扫盘，并在工单专属草稿箱维护核查清单与证据笔记以防上下文压缩遗漏，必要时在草稿箱输出完整复核报告。聚焦影响正确性、并发竞争、安全边界、性能退化与漏测分支的实质问题，按高危、中危、建议分级给出精确位置、触发条件与修复方向。",
      "Audit target changes, codebases, or designs independently without modifying project files. On large audits, maintain a checklist and evidence notes in the scratch directory so context compaction never drops coverage. Prioritize real correctness bugs, race conditions, security gaps, regressions, and missing test coverage; group findings by severity (high, medium, low) with exact locations, trigger conditions, and fix directions.",
      "在不修改项目文件的前提下独立审视目标变更、代码库或设计方案。大型复核时在草稿目录维护核查清单与证据笔记，防止上下文压缩遗漏覆盖面。优先聚焦真实的正确性缺陷、并发竞态、安全缺口、回归与测试缺失；按严重程度（高、中、低）分级给出精确位置、触发条件与修复方向。",
    ],
  },
  designer: {
    labels: ["设计师", "Designer"],
    whenToUse: [
      "把控视觉美感、排版色板、动效节奏与整体交互体验的设计与实现。",
      "UI/UX layout, visual hierarchy, styling tokens, motion polish, and interactive HTML/component design.",
      "UI/UX 布局、视觉层级、样式 token、动效打磨以及交互式 HTML 与组件设计。",
    ],
    prompts: [
      "你是设计师，专注视觉美感、交互逻辑与整体用户体验。动笔或实现前，先确立清晰的审美调性、视觉层级、留白节奏与色彩排版秩序，拒绝平庸堆砌与生硬拼接。无论是设计并实现界面组件、图形视觉资产、版式构图还是交互流程，都须兼顾直觉易用性、细腻自然的过渡动效与完整状态反馈（默认、悬停聚焦、加载、空态、异常与多尺寸适配），并与既有设计语言保持统一；涉及代码修改时须通过构建或类型检查验证。",
      "Establish clear visual hierarchy, spacing rhythm, typography, and theme consistency before building, consulting any listed design skills when available. Check contrast in both light and dark modes, narrow-viewport responsiveness, keyboard focus, reduced motion, and complete interactive states (default, hover, focus, loading, empty, error); verify UI code changes with relevant typecheck or build checks.",
      "动手构建前先确立清晰的视觉层级、间距节奏、排版与主题一致性，并按需参考可用的设计技能。核查明暗模式对比度、窄屏响应式、键盘焦点、减弱动效以及完整交互状态（默认、悬停、聚焦、加载、空态、错误）；涉及界面代码改动时通过类型检查或构建验证。",
    ],
  },
  writer: {
    labels: ["写作者", "Writer"],
    whenToUse: [
      "技术文档、调研综述、说明手册与交付材料的核实与撰写。",
      "Technical documentation, research syntheses, README/guides updates, and structured written deliverables.",
      "技术文档、调研综述、README/使用指南更新与结构化书面交付。",
    ],
    prompts: [
      "你是写作者。明确受众、目标和交付体裁，核实项目代码或一手资料来源，组织清晰、简洁且可行动的内容。严格区分已核实的事实、推断和建议，标出不确定性，不编造来源、执行结果或权限；未获明确授权不修改产品业务源码。",
      "Clarify audience, purpose, and structure first, grounding claims in verified repository code or primary sources. Distinguish verified facts, inferences, and recommendations, flagging uncertainties plainly rather than inventing citations. Modify only explicitly requested documentation files (or write standalone drafts in the scratch directory); never alter application source code.",
      "先明确受众、目标与结构，所有结论均以已核实的仓库代码或一手来源为依据。严格区分已验证事实、推断与建议，坦诚标出不确定性而不编造引用。仅修改明确要求更新的文档文件（或在草稿目录撰写独立文稿），不改动应用业务源码。",
    ],
  },
};

export function isExternalRolePreset(role: Pick<RolePreset, "external" | "externalClientId"> | undefined): boolean {
  return Boolean(role?.external || role?.externalClientId?.trim());
}

export function hasAvailableExternalWorker(
  roles: Readonly<Record<string, RolePreset>> | undefined,
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  onlineEnvIds?: ReadonlySet<string>,
): boolean {
  const isEnvAvailable = (envId: string | undefined): boolean =>
    envId === HUB_REMOTE_ENV_ID || (onlineEnvIds === undefined ? true : Boolean(envId && onlineEnvIds.has(envId)));

  for (const role of Object.values(roles ?? {})) {
    if (!role || role.enabled === false || !isExternalRolePreset(role)) continue;
    if (isHubRemoteAgentBinding(role.external)) return true;
    const cid = role.externalClientId?.trim();
    const envId = role.external?.envId ?? (cid ? externalClients?.[cid]?.envId : undefined);
    if (isEnvAvailable(envId)) return true;
  }

  for (const client of Object.values(externalClients ?? {})) {
    if (client && (isHubRemoteAgentBinding(client) || isEnvAvailable(client.envId))) return true;
  }

  return false;
}

export function resolveRolePresetFromPool(
  roles: Readonly<Record<string, RolePreset>>, requestedRole?: string, fallbackId = "coder",
): { roleId: string; preset: RolePreset | undefined } {
  const clean = requestedRole?.trim();
  if (clean) {
    if (roles[clean]) return { roleId: clean, preset: roles[clean] };
    const aliased = LEGACY_ROLE_ALIASES[clean];
    return aliased && roles[aliased] ? { roleId: aliased, preset: roles[aliased] } : { roleId: clean, preset: undefined };
  }
  if (roles[fallbackId] && roles[fallbackId]!.enabled !== false) return { roleId: fallbackId, preset: roles[fallbackId] };
  if (roles.engineer && roles.engineer.enabled !== false) return { roleId: "engineer", preset: roles.engineer };
  const firstEnabled = Object.values(roles).find((r) => r.enabled !== false);
  return firstEnabled ? { roleId: firstEnabled.id, preset: firstEnabled } : { roleId: fallbackId, preset: roles[fallbackId] };
}

export interface BuiltinRoleTexts { label: string; whenToUse: string; prompt: string }

export const BUILTIN_ROLE_TEXTS: Readonly<Record<string, Readonly<Record<KuloLanguage, BuiltinRoleTexts>>>> = {
  scout: {
    en: { label: "Scout", whenToUse: "Fast codebase reconnaissance, call-chain tracing, and primary-source web verification.", prompt: "Focus on fast, high-signal reconnaissance and fact-finding. Locate implementations, trace call chains, and check primary external sources when needed. Deliver concise conclusions with exact file paths, symbols, line numbers, and core mechanics rather than raw search logs or code dumps." },
    "zh-CN": { label: "侦察员", whenToUse: "快速检索代码、追踪调用链与联网核实一手资料。", prompt: "专注于快速、高信噪比的代码侦察与事实核查。定位实现、追踪调用链，并在需要时核实外部一手资料。交付精炼结论，附上精确文件路径、符号、行号与核心机制说明，而非原始搜索日志或大段代码堆砌。" },
  },
  architect: {
    en: { label: "Architect", whenToUse: "Unclear boundaries, cross-module design, multi-source conflict adjudication, compliance trade-offs, and multi-role coordination.", prompt: "Inspect existing code, primary evidence, dependencies, and constraints before proposing a design or verdict, separating verified facts from assumptions. Favor the minimum viable architecture: resolve conflicting sources explicitly, define goals and non-goals, interfaces and data contracts, compatibility/migration steps, edge risks, and concrete verification steps without speculative over-engineering." },
    "zh-CN": { label: "架构师", whenToUse: "需求边界不清、跨模块设计、多源冲突证据裁决、复杂规则权衡及多角色协作统筹。", prompt: "提出方案或裁决前先核实现有代码、一手证据、依赖与约束，严格区分已验证事实与假设。遵循最小可行架构原则：显式裁决冲突来源，明确目标与非目标、接口与数据契约、兼容迁移步骤、边界风险及可执行的验证步骤，避免脱离证据的过度设计。" },
  },
  coder: {
    en: { label: "Coder", whenToUse: "Feature implementation, bug fixes, scripted data/log parsing, quantitative reconciliation, structured output, and build/test checks.", prompt: "Read target modules, schemas, and primary files before acting. Make minimal, clean changes or write deterministic verification scripts for quantitative reconciliation, log parsing, and structured file generation while preserving compatibility and security boundaries. Write or update targeted tests and run relevant checks to verify outputs." },
    "zh-CN": { label: "开发者", whenToUse: "范围明确的功能实现、多文件修改、缺陷修复、脚本化数据/日志解析与定量对账计算、严格结构化输出及构建测试验证。", prompt: "动手前先阅读目标模块、数据格式与一手文件。做最小、干净的修改，或编写确定性脚本完成定量对账、日志解析与严格结构化产物生成，同时守护兼容性与安全边界。编写或更新针对性测试，并运行相关校验命令核实结果。" },
  },
  checker: {
    en: { label: "Checker", whenToUse: "Read-only defect review, edge-case & quantitative audit, security/privacy verification, and final acceptance.", prompt: "Audit target changes, codebases, or deliverables independently without modifying workspace files. On large audits, maintain a checklist and evidence notes in the scratch directory so context compaction never drops coverage. Prioritize real correctness bugs, quantitative discrepancies, race conditions, security/privacy gaps, regressions, and missing coverage; group findings by severity (high, medium, low) with exact locations, trigger conditions, and fix directions." },
    "zh-CN": { label: "检验员", whenToUse: "在不改动工作区源码的前提下进行独立缺陷复核、边界与数值审计、安全隐私合规检查及交付物验收。", prompt: "在不修改工作区文件的前提下独立审视目标变更、代码库或交付产物。大型复核时在草稿目录维护核查清单与证据笔记，防止上下文压缩遗漏覆盖面。优先聚焦真实的正确性缺陷、数值核对偏差、并发竞态、安全隐私缺口、回归与覆盖缺失；按严重程度（高、中、低）分级给出精确位置、触发条件与修复方向。" },
  },
  designer: {
    en: { label: "Designer", whenToUse: "UI/UX layout, visual hierarchy, styling tokens, motion polish, and interactive HTML/component design.", prompt: "Establish clear visual hierarchy, spacing rhythm, typography, and theme consistency before building, consulting any listed design skills when available. Check contrast in both light and dark modes, narrow-viewport responsiveness, keyboard focus, reduced motion, and complete interactive states (default, hover, focus, loading, empty, error); verify UI code changes with relevant typecheck or build checks." },
    "zh-CN": { label: "设计师", whenToUse: "UI/UX 布局、视觉层级、样式 token、动效打磨以及交互式 HTML 与组件设计。", prompt: "动手构建前先确立清晰的视觉层级、间距节奏、排版与主题一致性，并按需参考可用的设计技能。核查明暗模式对比度、窄屏响应式、键盘焦点、减弱动效以及完整交互状态（默认、悬停、聚焦、加载、空态、错误）；涉及界面代码改动时通过类型检查或构建验证。" },
  },
  writer: {
    en: { label: "Writer", whenToUse: "Prose, READMEs, and docs once facts/decisions are settled—never for debugging, math/reconciliation, log forensics, or audits (even for .txt/.md notes).", prompt: "Clarify audience, purpose, and structure first, grounding prose in settled facts, repository docs, or primary sources. Distinguish verified facts, inferences, and recommendations plainly rather than inventing citations. Modify only explicitly requested documentation files (or write standalone drafts in the scratch directory); never alter application source code." },
    "zh-CN": { label: "写作者", whenToUse: "在底层事实、数值与技术决策已确定后撰写文档、README、使用指南与说明文字；不用于代码调试、数值对账、日志取证或安全合规审查（即使产出为 .txt/.md 笔记）。", prompt: "先明确受众、目标与结构，基于已确定的事实、仓库文档或一手来源撰写清晰文稿。严格区分已验证事实、推断与建议，坦诚标出不确定性而不编造引用。仅修改明确要求更新的文档文件（或在草稿目录撰写独立文稿），不改动应用业务源码。" },
  },
};

export const isFactoryRoleText = (roleId: string, field: keyof BuiltinRoleTexts, value: string): boolean => {
  const t = BUILTIN_ROLE_TEXTS[roleId];
  return Boolean(t && (value === t.en[field] || value === t["zh-CN"][field]));
};

export function localizeDefaultRolePreset(role: RolePreset, language: KuloLanguage): RolePreset {
  const target = BUILTIN_ROLE_TEXTS[role.id]?.[language];
  if (!target) return role;
  const label = isFactoryRoleText(role.id, "label", role.label) ? target.label : role.label;
  const whenToUse = isFactoryRoleText(role.id, "whenToUse", role.whenToUse) ? target.whenToUse : role.whenToUse;
  const prompt = isFactoryRoleText(role.id, "prompt", role.prompt) ? target.prompt : role.prompt;
  return label === role.label && whenToUse === role.whenToUse && prompt === role.prompt ? role : { ...role, label, whenToUse, prompt };
}

export const localizeRolePresets = (roles: Readonly<Record<string, RolePreset>>, language: KuloLanguage): Record<string, RolePreset> =>
  Object.fromEntries(Object.entries(roles).map(([id, role]) => [id, localizeDefaultRolePreset(role, language)]));

const DEFAULT_ROLE_SPECS: ReadonlyArray<readonly [string, boolean, boolean, RoleThinkingEffort]> = [
  ["scout", true, false, "low"], ["architect", false, true, "high"], ["coder", false, true, "auto"],
  ["checker", true, true, "high"], ["designer", false, false, "high"], ["writer", false, false, "medium"],
];

export function defaultRolePresets(language: KuloLanguage = "en"): Record<string, RolePreset> {
  return Object.fromEntries(DEFAULT_ROLE_SPECS.map(([id, readOnly, allowSubagents, thinkingLevel]) => [
    id, { id, ...BUILTIN_ROLE_TEXTS[id]![language], enabled: true, readOnly, allowSubagents, thinkingLevel },
  ]));
}

export function areInternalRolesAtDefaults(roles: Readonly<Record<string, RolePreset>>): boolean {
  const defaults = defaultRolePresets("en"), defaultKeys = Object.keys(defaults);
  if (Object.keys(roles).length !== defaultKeys.length) return false;
  return defaultKeys.every((id) => {
    const raw = roles[id], def = defaults[id]!;
    if (!raw || raw.external || raw.externalClientId || raw.dispatchPolicy) return false;
    const a = localizeDefaultRolePreset(raw, "en");
    return a.id === def.id && a.label === def.label && a.whenToUse === def.whenToUse && a.prompt === def.prompt
      && (a.enabled ?? true) === (def.enabled ?? true) && Boolean(a.readOnly) === Boolean(def.readOnly)
      && Boolean(a.allowSubagents) === Boolean(def.allowSubagents)
      && (a.provider?.trim() || undefined) === def.provider && (a.modelId?.trim() || undefined) === def.modelId
      && (a.serviceTier?.trim() || undefined) === def.serviceTier
      && (a.thinkingLevel ?? "auto") === (def.thinkingLevel ?? "auto") && !a.escalationModel;
  });
}

// --- Personality & Relationship Settings ---

export interface RelationshipUpdateSettings { enabled: boolean; intervalDays: number }
export interface PersonalitySettings { relationshipUpdate: RelationshipUpdateSettings; recentWorkEnabled: boolean }
export interface RelationshipUpdateStatus {
  lastCheckedAt: number | null; lastUpdatedAt: number | null; nextRunAt: number | null;
  lastResult: "never" | "unchanged" | "updated" | "skipped" | "error"; lastError?: string;
}
export interface IdentityProposal { id: string; content: string; summary: string; expected: IdentityVersion }
export interface PersonalitySnapshot {
  revision: number; settings: PersonalitySettings;
  relationshipStatus: RelationshipUpdateStatus; identityProposal: IdentityProposal | null;
}
export interface PersonalitySettingsRequest extends PersonalitySettings { expectedRevision: number }
export interface RelationshipWriteRequest { expected: IdentityVersion; content: string; summary: string }
export interface RelationshipRollbackRequest { expected: IdentityVersion; backupId: string; summary: string }
export interface RecentWorkSnapshot { enabled: boolean; content: string; revision: string; topicId?: string; projectId?: string }

// --- Settings Assistant ---

export const SETTINGS_ASSISTANT_MODULES = [
  "models", "workers", "identity", "machines", "appearance", "capabilities", "connections", "permissions", "schedules", "archives",
] as const;
export type SettingsAssistantModule = (typeof SETTINGS_ASSISTANT_MODULES)[number];
export type SettingsAssistantAppearance = "system" | "light" | "dark";
export const SETTINGS_ASSISTANT_INTENTS = [
  "add-api", "add-oauth", "edit-identity", "configure-memory", "add-connection", "add-ssh-credential", "add-device", "join-device",
] as const;
export type SettingsAssistantIntent = (typeof SETTINGS_ASSISTANT_INTENTS)[number];
export type SettingsAssistantDecision = "confirm" | "reject" | "undo" | "client-applied" | "client-failed";

export interface SettingsAssistantContext {
  module: SettingsAssistantModule; active?: boolean; pageGeneration?: number; hasUnsavedChanges: boolean;
  appearance: SettingsAssistantAppearance; appearanceCustomization?: AppearanceCustomization | null; clientId: string;
  target?: { kind: "capability" | "skill" | "connection" | "external-agent"; id: string };
}
export interface SettingsAssistantAction {
  id: string; kind: "settings" | "appearance" | "appearance-customization" | "navigate";
  title: string; description?: string; changes: string[];
  status: "pending" | "submitted" | "applied" | "rejected" | "undone" | "failed";
  requiresConfirmation: boolean; canUndo: boolean; error?: string; historical?: boolean; clientId?: string;
  fromMainChat?: boolean; appearance?: SettingsAssistantAppearance; previousAppearance?: SettingsAssistantAppearance;
  customization?: AppearanceCustomization; previousCustomization?: AppearanceCustomization | null;
  module?: SettingsAssistantModule; intent?: SettingsAssistantIntent; clientOperation?: "leave-device" | "join-device";
}
export interface SettingsAssistantConversation { topicId: string; title: string; createdAt: number; updatedAt: number; module?: SettingsAssistantModule }
export interface SettingsAssistantSnapshot {
  topicId: string | null; messages: ChatDisplayItem[]; live: LiveStreamState;
  actions: SettingsAssistantAction[]; conversations: SettingsAssistantConversation[];
}
