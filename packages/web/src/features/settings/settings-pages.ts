import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SETTINGS_MODULES, type SettingsModuleId } from "./settings-helpers";
import { getLanguage, type KuloLanguage } from "../../kulo-i18n";

export const SETTINGS_GROUPS = [
  { id: "assistant", zh: "我的助理", en: "My assistant", icon: "sliders" },
  { id: "connect", zh: "连接", en: "Connections", icon: "devices" },
  { id: "privacy", zh: "隐私与授权", en: "Privacy & access", icon: "shield" },
  { id: "advanced", zh: "高级", en: "Advanced", icon: "tools" },
] as const;
type GroupId = typeof SETTINGS_GROUPS[number]["id"];
export type HomeCollection = "schedules" | "archives";

// The Hub and older settings assistant keep their original module IDs.
export const SETTINGS_PAGES = {
  appearance: ["assistant", "appearance", "通用与通知", "General & notifications", "外观 主题 语言 打扰方式"],
  profile: ["assistant", "identity", "称呼与协作", "Name & collaboration", "身份 近期工作 显示名称"],
  defaultAI: ["assistant", "models", "新话题默认 AI", "Default AI for new topics", "默认模型 思考强度"],
  memory: ["assistant", "identity", "我的记忆", "My memory", "长期记忆 偏好"],
  apps: ["connect", "workers", "AI 应用", "AI apps", "模型 智能体 第三方 Agent Codex AGY 登录"],
  capabilities: ["connect", "capabilities", "已连接工具", "Connected tools", "工具技能 图像 语音 视频 搜索 电脑操控"],
  connections: ["connect", "connections", "服务与凭据", "Services & credentials", "授权凭据 应用 飞书 SSH"],
  machines: ["connect", "machines", "设备互联", "Devices", "服务与设备 配对 电脑"],
  permissions: ["privacy", "permissions", "系统权限", "System permissions", "麦克风 屏幕 辅助功能"],
  projects: ["privacy", "permissions", "项目范围", "Project access", "项目 目录 授权"],
  background: ["privacy", "models", "后台处理", "Background processing", "后台模型 云端 分拣"],
  history: ["privacy", "identity", "历史范围与清空", "History & clearing", "内置记忆 旧对话 清除 历史记录"],
  api: ["advanced", "models", "API、订阅与额度", "API, subscriptions & limits", "模型连接 提供商 供应商"],
  roles: ["advanced", "workers", "角色与并发", "Roles & concurrency", "运行设置 角色配置 沙箱"],
  toolOptions: ["advanced", "capabilities", "工具参数", "Tool settings", "搜索优先级 语音模型 图像调用规则"],
  skills: ["advanced", "capabilities", "自定义技能", "Custom skills", "Skills"],
  service: ["advanced", "identity", "外部记忆服务", "External memory", "Hindsight 部署"],
  schedules: ["home", "schedules", "持续任务", "Ongoing tasks", "定时任务 关注规则 定时检查"],
  archives: ["home", "archives", "已归档", "Archived", "已归档会话"],
} as const satisfies Record<string, readonly [GroupId | "home", SettingsModuleId, string, string, string]>;

export type SettingsPage = keyof typeof SETTINGS_PAGES;
export const pageTitle = (page: SettingsPage, language: KuloLanguage = getLanguage()) => SETTINGS_PAGES[page][language === "en" ? 3 : 2];
export const isCollection = (page: SettingsPage): page is HomeCollection => page === "schedules" || page === "archives";
export function modulePage(module: SettingsModuleId, intent?: SettingsAssistantEntryIntent["intent"]): SettingsPage {
  if (module === "workers") return "apps";
  if (module === "models") return intent === "add-api" || intent === "add-oauth" ? "api" : "apps";
  if (module === "identity") return intent === "configure-memory" ? "service" : intent === "edit-identity" ? "profile" : "memory";
  return module;
}

export function findSettingsPages(query = "") {
  const key = query.trim().toLowerCase();
  const pages = Object.keys(SETTINGS_PAGES) as SettingsPage[];
  const exact = SETTINGS_MODULES.find((m) => [m.id, m.title, m.en].some((s) => s.toLowerCase() === key));
  if (exact) {
    const index = pages.indexOf(modulePage(exact.id));
    pages.unshift(...pages.splice(index, 1));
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
  const legacy = SETTINGS_MODULES.find((m) => m.id === key);
  return legacy ? modulePage(legacy.id) : (Object.keys(SETTINGS_PAGES) as SettingsPage[]).find((page) => page === key);
}
