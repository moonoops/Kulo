import type { KuloIconName } from "../../kulo-icons";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SETTINGS_MODULES, type SettingsModuleId } from "./settings-helpers";
import { getLanguage, type KuloLanguage } from "../../kulo-i18n";

export const SETTINGS_GROUPS = [
  { id: "general", zh: "常规", en: "General" },
  { id: "ai", zh: "AI 与能力", en: "AI & capabilities" },
  { id: "system", zh: "连接与系统", en: "Connections & system" },
] as const;
type GroupId = typeof SETTINGS_GROUPS[number]["id"];
export type HomeCollection = "schedules" | "archives";

// The Hub and settings assistant keep their original module IDs.
export const SETTINGS_PAGES = {
  appearance: ["general", "appearance", "通用", "General", "外观 主题 语言 字体 对话样式 气泡 气泡底色 我的资料 头像 约定称呼 用户名 通知 打扰方式 免打扰时段 免打扰强度 智能 绝不打扰 notifications quiet hours do not disturb 后台运行 已完成任务显示时长 恢复接收新任务 任务消息 任务栏 completed tasks resume", "sliders"],
  memory: ["general", "identity", "数据与记忆", "Data & memory", "备份 恢复 加密 密钥 backup restore key 长期记忆 内置记忆 历史 清除 RawRAG embedding rerank 向量 重排 话题归档 自动归档非活跃话题 未活动超过 auto-archive 用户全局偏好 用户偏好 个人偏好 用户记忆 USER.md Global user preferences User memory", "memory"],
  models: ["ai", "models", "模型 & 订阅", "Models & subscriptions", "API & 订阅 第三方 Agent 客户端 AI 应用 Codex Antigravity agy Pi AI Claude API 提供商 OAuth 账号", "token"],
  roles: ["ai", "workers", "Agents 管理", "Manage Agents", "智能体 主模型 Main model 潜意识模型 Subconscious model Orchestrator 调度员 后台模型 后台处理模型 Background model Evolver SOUL.md 灵魂 助理身份 Assistant identity AGENT.md MEMORY.md 个人助理 第三方 Agent 第三方 Personal Agent Personal Bots GPT Dots Grokbot Grok Bot Meta Muse Gemini Agent Spark 个人智能体 高级网络选项 HTTPS 安全中继 network relay", "team"],
  capabilities: ["ai", "capabilities", "工具技能", "Tools & skills", "已连接工具 工具参数 自定义技能 Skills 图像 语音 通话 视频通话 Live 搜索 电脑操控", "tools"],
  connections: ["system", "connections", "连接与凭据", "Connections & credentials", "服务与凭据 Services & credentials 连接器 我的连接 授权凭据 应用 飞书 GitHub Figma Telegram Apple 健康 信息 邮件 Spark Mail Home Assistant 通知 Apple Health SSH API CLI MCP Composio", "key"],
  machines: ["system", "machines", "设备互联", "Devices", "服务与设备 配对 电脑 手机 主备", "devices"],
  permissions: ["system", "permissions", "系统权限", "System permissions", "麦克风 屏幕 辅助功能 隐私 授权 执行权限 隔离沙箱 本机信任 execution permission sandboxed trusted host", "shield"],
  schedules: ["home", "schedules", "计划", "Plans", "持续任务 Ongoing tasks 定时任务 关注规则 定时检查", "calendar"],
  archives: ["home", "archives", "已归档", "Archived", "已归档会话", "archive"],
} as const satisfies Record<string, readonly [GroupId | "home", SettingsModuleId, string, string, string, KuloIconName]>;

export type SettingsPage = keyof typeof SETTINGS_PAGES;

const LEGACY_PAGE_ALIASES: Readonly<Record<string, SettingsPage>> = {
  assistantProfile: "roles",
  defaultAI: "models",
  apps: "models",
  personalBots: "roles",
  api: "models",
  background: "roles",
  orchestrator: "roles",
  profile: "memory",
  history: "memory",
  service: "memory",
  toolOptions: "capabilities",
  skills: "capabilities",
};

export const pageTitle = (page: SettingsPage, language: KuloLanguage = getLanguage()) => SETTINGS_PAGES[page][language === "en" ? 3 : 2];
export const pageIcon = (page: SettingsPage): KuloIconName => SETTINGS_PAGES[page][5];
export const isCollection = (page: SettingsPage): page is HomeCollection => page === "schedules" || page === "archives";

const ORDERED_SETTINGS_PAGES: readonly SettingsPage[] = SETTINGS_GROUPS.flatMap((group) =>
  (Object.keys(SETTINGS_PAGES) as SettingsPage[]).filter((page) => SETTINGS_PAGES[page][0] === group.id),
);

export function settingsPageDirection(from: SettingsPage, to: SettingsPage): "page-down" | "page-up" {
  const fromIdx = ORDERED_SETTINGS_PAGES.indexOf(from);
  const toIdx = ORDERED_SETTINGS_PAGES.indexOf(to);
  if (fromIdx < 0 || toIdx < 0 || toIdx >= fromIdx) return "page-down";
  return "page-up";
}

export function modulePage(module: SettingsModuleId, intent?: SettingsAssistantEntryIntent["intent"]): SettingsPage {
  if (module === "workers") return "roles";
  if (module === "identity") return intent === "edit-soul" ? "roles" : "memory";
  return module;
}

export function findSettingsPages(query = "") {
  const key = query.trim().toLowerCase();
  const pages = Object.keys(SETTINGS_PAGES) as SettingsPage[];
  const exact = SETTINGS_MODULES.find((m) => [m.id, m.title, m.en].some((s) => s.toLowerCase() === key));
  if (exact) {
    const index = pages.indexOf(modulePage(exact.id));
    if (index > 0) pages.unshift(...pages.splice(index, 1));
  }
  return pages.filter((page) => {
    const [group, , zh, en, aliases] = SETTINGS_PAGES[page];
    if (!key) return group !== "home";
    const owner = SETTINGS_GROUPS.find((g) => g.id === group);
    const old = SETTINGS_MODULES.find((m) => modulePage(m.id) === page && [m.id, m.title, m.en].some((s) => s.toLowerCase().includes(key)));
    return !!old || [zh, en, aliases, owner?.zh, owner?.en].some((s) => s?.toLowerCase().includes(key));
  });
}

export function settingsLink(url: URL): SettingsPage | undefined {
  const key = url.hash.match(/^#\/?settings[/:=]([\w-]+)$/)?.[1] ?? url.searchParams.get("settings") ?? url.searchParams.get("settingsModule");
  if (!key) return;
  if (Object.hasOwn(LEGACY_PAGE_ALIASES, key)) return LEGACY_PAGE_ALIASES[key];
  const legacy = SETTINGS_MODULES.find((m) => m.id === key);
  return legacy ? modulePage(legacy.id) : (Object.keys(SETTINGS_PAGES) as SettingsPage[]).find((page) => page === key);
}
