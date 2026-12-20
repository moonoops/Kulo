import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectView, TopicSummary } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";
import { AppearanceModule } from "../settings/appearance-module";
import { AssistantRailSection } from "../tasks/assistant-rail-section";
import { DEFAULT_NOTIFICATION_PREFERENCES, NOTIFICATION_PREFERENCES_STORAGE_KEY, parseNotificationPreferences,
  readBrowserNotificationPreferences, saveBrowserNotificationPreferences, } from "./notification-preferences";
import { formatMainSessionNotification, NEUTRAL_HEALTH_SUMMARY_EN,
  NEUTRAL_HEALTH_SUMMARY_ZH,
} from "./session-notification-format";
import { createBrowserBadgeController, notificationDestinations } from "./use-kulo-notifications";

afterEach(() => {
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
});

describe("notification preferences, badge, and AppearanceModule", () => {
  it("parses, persists, handles storage errors, and reflects toggles/denied browser permission", () => {
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({ enabled: true, sound: false, badge: true });
    expect(parseNotificationPreferences(null)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(parseNotificationPreferences("{bad")).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(parseNotificationPreferences(JSON.stringify({ enabled: false, sound: true }))).toEqual({ enabled: false, sound: true, badge: true });

    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    expect(saveBrowserNotificationPreferences({ sound: true, badge: false })).toEqual({
      preferences: { enabled: true, sound: true, badge: false }, error: null,
    });
    expect(readBrowserNotificationPreferences().preferences).toEqual({ enabled: true, sound: true, badge: false });

    store.set(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify({ enabled: false, sound: false, badge: true }));
    const htmlOff = renderToStaticMarkup(<AppearanceModule />);
    for (const tok of ['aria-label="系统通知"', 'aria-label="提示音"', 'aria-label="应用角标"']) expect(htmlOff).toContain(tok);
    expect(htmlOff).not.toContain("发送测试通知");

    store.set(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify({ enabled: true, sound: false, badge: true }));
    vi.stubGlobal("Notification", { permission: "denied" });
    expect(renderToStaticMarkup(<AppearanceModule />)).toContain("浏览器已阻止通知权限");

    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readBrowserNotificationPreferences().error).toContain("无法读取通知设置");
    expect(saveBrowserNotificationPreferences({ enabled: false }).error).toContain("无法保存通知设置");
  });

  it("updates, caps at 99+, and clears numeric unread title badges", () => {
    const fakeDoc = { title: "Kulo", querySelector: () => null };
    vi.stubGlobal("document", fakeDoc);
    const badge = createBrowserBadgeController();
    expect([badge.isActive(), badge.getCount()]).toEqual([false, 0]);
    badge.set(1);
    expect(fakeDoc.title).toBe("(1) Kulo");
    badge.set(120);
    expect(fakeDoc.title).toBe("(99+) Kulo");
    badge.set(0);
    expect(fakeDoc.title).toBe("Kulo");
    badge.set(true);
    expect(fakeDoc.title).toBe("(1) Kulo");
    badge.dispose();
    expect(fakeDoc.title).toBe("Kulo");
  });
});

describe("main-session notification formatting", () => {
  const topics: TopicSummary[] = [
    { id: "root", conversationId: 1, title: "主会话", master: true, createdAt: 1, updatedAt: 1 },
    { id: "topic_1", conversationId: 2, title: "重构通知方案", createdAt: 1, updatedAt: 2 },
  ];

  it("opens only the original notification target, including across root rotation and project reauthorization", () => {
    const project: ProjectView = {
      id: "p", name: "Test", deviceId: "dev", deviceName: "Mac", workspaceDir: "/work", directoryId: "dir",
      grantRevision: 1, revision: 1, availability: "ready", notes: "", createdAt: 1, updatedAt: 2,
    };
    const origin = { ...topics[1]!, projectId: project.id };
    const base = { deliveryScope: "hub-A", connected: true, subscriptionsReady: true, topics: [topics[0]!, origin], projects: [project], tickets: [] };
    let routes = base;
    const links = notificationDestinations(() => routes);
    expect(links.capture("root", "a")).toBe(true);
    expect(links.capture(origin.id, "b")).toBe(true);
    expect(links.capture("root", "b")).toBe(false);
    expect(links.current("root", "a")).toBe(true);
    expect(links.current("root", "b")).toBe(false);
    expect(links.current(origin.id)).toBe(false);
    routes = { ...base, topics: [{ ...topics[0]!, conversationId: 99 }, origin] };
    expect(links.current("root", "a")).toBe(false);
    expect(links.current(origin.id, "b")).toBe(true);
    for (const change of [
      { connected: false }, { subscriptionsReady: false }, { deliveryScope: "hub-B" },
      { topics: [topics[0]!] }, { topics: [{ ...origin, archived: true }] }, { topics: [{ ...origin, deletedAt: 123 }] },
      { topics: [{ ...origin, targetDeviceId: "other" }] }, { projects: [] }, { projects: [{ ...project, grantRevision: 2 }] },
    ]) {
      routes = { ...base, ...change };
      expect(links.current(origin.id, "b")).toBe(false);
    }
    routes = { ...base, projects: [] };
    expect(links.capture(origin.id, "c")).toBe(false);
    routes = base;
    links.clear();
    expect(links.current(origin.id, "b")).toBe(false);
  });

  it("formats reply_completed, attention_required, run_failed, alerts, and localized neutral health summaries", () => {
    expect(formatMainSessionNotification({ id: "e1", kind: "reply_completed", topicId: "root", summary: "测试已通过", createdAt: 1 }, { topics, agentName: "Kulo" }))
      .toEqual({ title: "Kulo", body: "测试已通过", topicId: "root", eventId: "e1", dedupeKey: "topic:root" });
    expect(formatMainSessionNotification({ id: "e1b", kind: "reply_completed", topicId: "root", createdAt: 1 }, { topics, agentName: "Kulo" }).body).toBe("任务已完成");
    expect(formatMainSessionNotification({ id: "e2", kind: "attention_required", topicId: "topic_1", summary: "确认命令", createdAt: 2 }, { topics, agentName: "Kulo" }).body).toBe("需要确认：确认命令");

    setLanguage("en");
    expect(formatMainSessionNotification({ id: "e3", kind: "run_failed", topicId: "topic_1", summary: "Rate limit", createdAt: 3 }, { topics, agentName: "Kulo" }).body).toBe("Run failed: Rate limit");

    setLanguage("zh-CN");
    expect(formatMainSessionNotification({ id: "e4", kind: "assistant_alert", topicId: "topic_1", summary: "老板催确认", urgency: "high", soundOverride: true, dedupeKey: "sit:boss", createdAt: 4 }, { topics, agentName: "Kulo" }))
      .toMatchObject({ body: "老板催确认", dedupeKey: "sit:boss", soundOverride: true });
    expect(formatMainSessionNotification({ id: "e5", kind: "assistant_alert", topicId: "root", summary: "烟雾报警", urgency: "critical", soundOverride: true, breakthroughForeground: true, dedupeKey: "sit:smoke", createdAt: 5 }, { topics, agentName: "Kulo" }))
      .toMatchObject({ body: "紧急告警：烟雾报警", force: true, soundOverride: true });

    setLanguage("en");
    expect(formatMainSessionNotification({ id: "e7", kind: "reply_completed", topicId: "topic_1", summary: NEUTRAL_HEALTH_SUMMARY_ZH, createdAt: 7 }, { topics, agentName: "Kulo" }).body)
      .toBe(NEUTRAL_HEALTH_SUMMARY_EN);

    const railHtml = renderToStaticMarkup(
      <AssistantRailSection
        state={{
          visibleItems: [{ id: "h1", revision: 1, situationId: "s1", kind: "alert", sourceApp: "apple-health", sourceLabel: "Apple Health", title: "Health", summary: NEUTRAL_HEALTH_SUMMARY_ZH, createdAt: 1, updatedAt: 1 }],
          busyIds: new Set(), setBusyIds: vi.fn(), hoveredId: undefined, setHoveredId: vi.fn(),
          focusedId: undefined, setFocusedId: vi.fn(), openMenuId: undefined, setOpenMenuId: vi.fn(),
          optimisticDismissed: new Map(), setOptimisticDismissed: vi.fn(),
        }}
        now={10_000}
        connected
        hasTasks={false}
        scrollRef={{ current: null }}
        listRef={{ current: null }}
        onActionError={vi.fn()}
      />,
    );
    expect(railHtml).toContain(NEUTRAL_HEALTH_SUMMARY_EN.replaceAll("&", "&amp;"));
    expect(railHtml).not.toContain(NEUTRAL_HEALTH_SUMMARY_ZH);
  });
});
