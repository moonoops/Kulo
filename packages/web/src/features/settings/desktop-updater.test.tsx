import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KuloDesktopUpdateStatus } from "@kulo/protocol";
import { findElements, findElementsWhere, reactHarness } from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppearanceModule } from "./appearance-module";
import { formatDesktopUpdateSummary, normalizeDesktopUpdateStatus } from "./desktop-updater";
import { TopicsSidebar } from "../topics/topics-sidebar";

void isValidElement;

const mockUpdater = vi.hoisted(() => ({
  supported: true,
  status: null as KuloDesktopUpdateStatus | null,
  busy: false,
  actionError: null as string | null,
  check: vi.fn(async () => {}),
  download: vi.fn(async () => {}),
  applyAndRestart: vi.fn(async () => {}),
}));

const mockDesktopPrefs = vi.hoisted(() => ({
  supported: true,
  loading: false,
  saving: false,
  preferences: {
    backgroundRunning: true,
    autoUpdate: true,
    notifications: { enabled: true, sound: false, badge: true },
  },
  error: null as string | null,
  setBackgroundRunning: vi.fn(async () => {}),
  setAutoUpdate: vi.fn(async () => {}),
  setNotifications: vi.fn(async () => {}),
  retry: vi.fn(async () => {}),
}));

vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));
vi.mock("../../kulo-i18n", async (orig) => (await import("../../../test/helpers/fixtures")).mockI18nModule(await orig()));
vi.mock("./desktop-updater", async (orig) => {
  const actual = await orig<typeof import("./desktop-updater")>();
  return { ...actual, useDesktopUpdater: () => mockUpdater };
});
vi.mock("./desktop-preferences", async (orig) => {
  const actual = await orig<typeof import("./desktop-preferences")>();
  return { ...actual, useDesktopPreferences: () => mockDesktopPrefs };
});
vi.mock("../collaboration/context", () => ({
  useCollaboration: () => ({ agents: [], editTopic: vi.fn(), available: true, error: null, reload: vi.fn() }),
}));
vi.mock("../voice/voice-context", () => ({
  useVoiceWorkspace: () => null,
}));
vi.mock("../../kulo-appearance", () => ({
  CHAT_FONT_SIZE_OPTIONS: [{ value: 14 }, { value: 15 }, { value: 16 }, { value: 18 }],
  useKuloAppearance: () => ({
    mode: "system", resolved: "light", preset: "mist", setTheme: vi.fn(), chatFontSize: 15, setChatFontSize: vi.fn(),
    customization: null, resetCustomization: vi.fn(), appearanceError: null,
  }),
}));
vi.mock("../chat/chat-display-preferences", () => ({
  useChatDisplayPreferences: () => ({
    chatStyle: "document", userBubbleColor: "neutral", assistantBubbleColor: "neutral",
    setChatStyle: vi.fn(), setUserBubbleColor: vi.fn(), setAssistantBubbleColor: vi.fn(), error: null,
  }),
}));
vi.mock("../notifications/notification-preferences", () => ({
  useNotificationPreferences: () => ({
    preferences: { enabled: true, sound: false, badge: true },
    loading: false, saving: false, ready: true, isDesktop: true, browserPermission: "granted",
    error: null, setEnabled: vi.fn(), setSound: vi.fn(), setBadge: vi.fn(),
  }),
}));

function flattenText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join(" ");
  if (isValidElement<{ children?: ReactNode; label?: ReactNode; title?: ReactNode }>(node)) {
    return [flattenText(node.props.title), flattenText(node.props.label), flattenText(node.props.children)].filter(Boolean).join(" ");
  }
  return "";
}

beforeEach(() => {
  reactHarness.reset();
  vi.clearAllMocks();
  mockUpdater.supported = true;
  mockUpdater.busy = false;
  mockUpdater.actionError = null;
  mockUpdater.status = { state: "up-to-date", currentVersion: "0.2.0", canAutoApply: true };
});

describe("desktop updater UI integration", () => {
  it("normalizes and formats update statuses accurately", () => {
    const parsed = normalizeDesktopUpdateStatus({
      state: "downloading",
      currentVersion: "0.2.0",
      availableVersion: "0.2.1",
      downloadedBytes: 50,
      totalBytes: 100,
      canAutoApply: true,
    });
    expect(parsed?.availableVersion).toBe("0.2.1");
    expect(formatDesktopUpdateSummary(parsed!)).toContain("50%");
    expect(normalizeDesktopUpdateStatus({ state: "bogus" })).toBeNull();
  });

  it("renders auto-update switch and version row inside AppearanceModule", () => {
    mockUpdater.status = {
      state: "ready",
      currentVersion: "0.2.0",
      availableVersion: "0.2.1",
      canAutoApply: true,
    };
    const tree = reactHarness.render(() => AppearanceModule({ connected: true }));
    const text = flattenText(tree);
    expect(text).toContain("自动下载更新");
    expect(text).toContain("软件版本");
    expect(text).toContain("v0.2.1 已就绪");
    expect(text).toContain("重启并更新");
  });

  it("shows one-click restart button in TopicsSidebar only when ready and confirms when tasks are active", () => {
    const baseProps = {
      agentName: "Kulo", connected: true, terminalEntries: [], onAgentClick: vi.fn(),
      settingsMode: false, settingsModule: "appearance" as const,
      onSelectSettingsModule: vi.fn(), onEnterSettings: vi.fn(), onExitSettings: vi.fn(),
      topics: [], projects: [], envs: [], settings: null, onSettingsUpdated: vi.fn(),
      activeTopicId: "root", tickets: [], onTopicsChange: vi.fn(), onSelectTopic: vi.fn(),
      onPatchTopic: vi.fn(), onDeleteTopic: vi.fn(async () => {}), onSearchConversations: vi.fn(),
    };

    // Up-to-date: button must stay hidden.
    const hiddenTree = reactHarness.render(() => TopicsSidebar(baseProps));
    expect(flattenText(hiddenTree)).not.toContain("重启更新");

    // Ready + idle: clicking triggers applyAndRestart directly without confirmation dialog.
    mockUpdater.status = { state: "ready", currentVersion: "0.2.0", availableVersion: "0.2.1", canAutoApply: true };
    const readyTree = reactHarness.render(() => TopicsSidebar(baseProps));
    expect(flattenText(readyTree)).toContain("新版本 v0.2.1 已就绪");
    const buttons = findElementsWhere<{ onPress?: () => void; children?: ReactNode }>(readyTree, (el) =>
      typeof el.props.onPress === "function" && flattenText(el.props.children).includes("重启更新"));
    expect(buttons.length).toBe(1);
    buttons[0]!.props.onPress?.();
    expect(mockUpdater.applyAndRestart).toHaveBeenCalledOnce();

    // Ready + active ticket: opens ConfirmDialog instead of immediately killing work.
    mockUpdater.applyAndRestart.mockClear();
    const busyTree = reactHarness.render(() => TopicsSidebar({
      ...baseProps,
      tickets: [{
        id: "T-1", title: "Build", status: "running", goal: "g", scope: "/p",
        role: "dev", envId: "local", originTopicId: "root", createdAt: 1, updatedAt: 1,
      }] as never,
    }));
    const busyButtons = findElementsWhere<{ onPress?: () => void; children?: ReactNode }>(busyTree, (el) =>
      typeof el.props.onPress === "function" && flattenText(el.props.children).includes("重启更新"));
    busyButtons[0]!.props.onPress?.();
    expect(mockUpdater.applyAndRestart).not.toHaveBeenCalled();
    const afterClick = reactHarness.render(() => TopicsSidebar({
      ...baseProps,
      tickets: [{
        id: "T-1", title: "Build", status: "running", goal: "g", scope: "/p",
        role: "dev", envId: "local", originTopicId: "root", createdAt: 1, updatedAt: 1,
      }] as never,
    }));
    const dialogs = findElements<{ open: boolean }>(afterClick, ConfirmDialog);
    expect(dialogs.some((d) => d.props.open)).toBe(true);
  });
});
