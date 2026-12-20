import type {
  SettingsAssistantAction as Action, SettingsAssistantAppearance as Appearance,
  SettingsAssistantIntent, SettingsAssistantModule as Mod,
} from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import type { CapabilityView } from "./capability-views";

export type SettingsAssistantShortcut = { id: string; label: string } & (
  | { kind: "ask"; prompt: string }
  | { kind: "prefill"; draft: string }
  | { kind: "image"; action: "discover" | "configure" | "routing" }
  | { kind: "model"; action: "connect" | "calibrate" | "diagnose"; prompt?: string }
  | { kind: "agent"; action: "client" | "personal" }
);
export interface SshCredentialPrefill {
  name?: string; host?: string; port?: number; username?: string;
}
export interface SettingsAssistantEntryIntent {
  id: string; module: Mod; intent?: SettingsAssistantIntent; tab?: "app" | "credential" | "information";
  sshPrefill?: SshCredentialPrefill;
}

const LOCAL_ZH = "请分析后台处理所在主机的硬件配置，为后台处理模型推荐合适的托管本机方案（如 oMLX / Ollama）与模型，"
  + "说明将部署在哪台设备并待我确认后再执行部署。";
const LOCAL_EN = "Analyze the host running Kulo Hub and recommend a managed local background model setup "
  + "(such as oMLX or Ollama). State which host it will be installed on and wait for my confirmation before installing.";
type S = SettingsAssistantShortcut;
const img = (id: string, zh: string, en: string, action: "discover" | "configure" | "routing"): S =>
  ({ id, label: t(zh, en), kind: "image", action });
const pre = (id: string, zh: string, en: string, dZh: string, dEn: string): S =>
  ({ id, label: t(zh, en), kind: "prefill", draft: t(dZh, dEn) });
const mod = (id: string, zh: string, en: string, action: "connect" | "calibrate" | "diagnose", prompt?: string): S =>
  ({ id, label: t(zh, en), kind: "model", action, ...(prompt ? { prompt } : {}) });
const agt = (id: string, zh: string, en: string, action: "client" | "personal"): S =>
  ({ id, label: t(zh, en), kind: "agent", action });

export function getSettingsAssistantShortcuts(
  module: Mod, _hasModel: boolean, _appearance: Appearance, capView: CapabilityView = "image",
): S[] {
  if (module === "capabilities" && capView === "image") return [
    img("discover-image", "从已有供应商添加", "Add from existing providers", "discover"),
    img("add-image", "添加图像模型", "Add image model", "configure"),
    img("image-routing", "调用规则", "Selection rules", "routing"),
  ];
  if (module === "appearance") return [
    pre("create-colors", "创建我的配色", "Create my colors", "帮我创建个人配色，偏好：", "Create a color palette for me, style: "),
    pre("customize-fonts", "更换应用字体", "Customize app fonts", "帮我更换应用字体，偏好：", "Customize app fonts for me, style: "),
  ];
  if (module === "models") return [
    mod("connect-provider", "自动接入供应商", "Connect a provider", "connect"),
    mod("calibrate-models", "校准模型配置", "Calibrate model settings", "calibrate", t("校准已有模型配置", "Calibrate my configured models")),
    mod("diagnose-models", "排查调用失败", "Diagnose model calls", "diagnose"),
    { id: "recommend-local-model", label: t("推荐本机模型", "Recommend local model"), kind: "ask", prompt: t(LOCAL_ZH, LOCAL_EN) },
  ];
  return module === "workers" ? [
    agt("connect-agent-client", "连接 Agent 客户端", "Connect an agent client", "client"),
    agt("connect-personal-agent", "连接 Personal Agent", "Connect a personal agent", "personal"),
  ] : [];
}

export const settingsAssistantGreeting = () => t("想要构建什么样的能力？", "What capabilities would you like to build?");
export const canExecuteSettingsClientAction = (a: Action, clientId: string) =>
  !a.historical && a.status === "pending" && !a.requiresConfirmation
  && a.clientId === clientId && (a.kind === "appearance" || a.kind === "navigate");
export function resolveSettingsAppearanceUndo(action: Action, current: Appearance, clientId: string): Appearance {
  if (action.clientId !== clientId) {
    throw new Error(t("请在执行此修改的窗口撤销。", "Undo this change in the window where it was applied."));
  }
  if (!action.previousAppearance) throw new Error(t("缺少修改前的外观模式。", "Previous appearance mode missing."));
  if (current !== action.appearance && current !== action.previousAppearance) {
    throw new Error(t("外观已再次修改，请在外观页面选择需要的模式。", "Appearance changed again. Choose the mode on the Appearance page."));
  }
  return action.previousAppearance;
}

export interface SettingsAssistantPageScope {
  active: boolean;
  module: Mod;
  generation: number;
}
export function advanceSettingsAssistantPageScope(
  prev: SettingsAssistantPageScope,
  active: boolean,
  module: Mod,
): SettingsAssistantPageScope {
  return prev.active === active && prev.module === module
    ? prev
    : { active, module, generation: prev.generation + 1 };
}
