import type { CapabilitiesWorkspaceSnapshot as Ws, CapabilityRecord as Cap, CapabilityStatus as St, KuloLanguage as Lang, SettingsAssistantContext as Ctx } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export const CAPABILITY_VIEWS = [
  { id: "image", label: "图像", englishLabel: "Images" }, { id: "voice", label: "语音", englishLabel: "Voice" },
  { id: "video", label: "视频", englishLabel: "Video" }, { id: "search", label: "搜索", englishLabel: "Search" },
  { id: "computer", label: "电脑操控", englishLabel: "Computer Use" }, { id: "skills", label: "技能", englishLabel: "Skills" },
] as const;
export type CapabilityView = (typeof CAPABILITY_VIEWS)[number]["id"];
export const hasToolOptions = (view: CapabilityView) => view === "image" || view === "voice" || view === "search";
export interface ImageAssistantRequest { id: string | number; action: "configure" | "discover" | "routing"; capabilityId?: string }

export const ADD_IMAGE_PROMPT = "添加图像模型。先读取当前图像配置和共享草稿；复用已有供应商时先搜索可用图像模型并展示勾选卡片，新增服务时根据模型或接口文档填写同一份共享配置。只补问缺少的信息，凭证使用保密输入。";
export const ADD_IMAGE_PROMPT_EN =
  "Add an image model. Inspect the current image configuration and shared draft first; when reusing an existing "
  + "provider, discover available image models and show a selection card, or fill the shared configuration for a new "
  + "service. Ask only for missing details and collect credentials via the secret input.";
export const IMAGE_ROUTING_PROMPT = "查看已配置图像模型及当前调用规则，解释系统如何按任务自动选择，并根据我的要求修改规则。保留明确指定模型的优先级，只补问缺少的偏好。";
export const IMAGE_ROUTING_PROMPT_EN =
  "Inspect the configured image models and current selection rules, explain how Kulo picks a model per task, and "
  + "update the rules per my preferences. Keep explicitly requested models at highest priority and ask only for "
  + "missing preferences.";

const pick = (zh: string, en: string, lang?: Lang) => (lang ? (lang === "en" ? en : zh) : t(zh, en));
export const getAddImagePrompt = (lang?: Lang) => pick(ADD_IMAGE_PROMPT, ADD_IMAGE_PROMPT_EN, lang);
export const getImageRoutingPrompt = (lang?: Lang) => pick(IMAGE_ROUTING_PROMPT, IMAGE_ROUTING_PROMPT_EN, lang);
export const isAddImagePrompt = (p?: string) => p === ADD_IMAGE_PROMPT || p === ADD_IMAGE_PROMPT_EN;
export const isImageRoutingPrompt = (p?: string) => p === IMAGE_ROUTING_PROMPT || p === IMAGE_ROUTING_PROMPT_EN;

const STATUS: Record<St, readonly [string, string]> = {
  unverified: ["待验证", "Unverified"], ready: ["可用", "Ready"], needs_auth: ["待连接", "Not connected"],
  offline: ["设备离线", "Device offline"], missing_dependency: ["缺依赖", "Missing dependency"],
  disabled: ["已停用", "Disabled"], error: ["连接异常", "Connection error"],
};

export const capabilityStatusLabel = (c: Cap): string =>
  !c.enabled ? t("已停用", "Disabled")
    : !c.allowTaskGeneration && (c.status === "ready" || c.status === "unverified") ? t("待授权", "Awaiting approval")
      : c.kind === "image" && c.status === "unverified" ? t("可用", "Ready") : t(...STATUS[c.status]);

export const capabilityStatusColor = (c: Cap): "success" | "danger" | "default" =>
  !c.enabled ? "default" : c.status === "error" ? "danger"
    : c.allowTaskGeneration && (c.status === "ready" || (c.kind === "image" && c.status === "unverified")) ? "success" : "default";

export const capabilityTargetView = (tgt: Ctx["target"], ws: Ws | null): CapabilityView | undefined =>
  tgt?.kind === "skill" ? "skills"
    : tgt?.kind === "capability" ? ws?.capabilities.find((i) => i.id === tgt.id)?.kind : undefined;
