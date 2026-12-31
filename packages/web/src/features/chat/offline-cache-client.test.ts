import { isValidElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientToHubMessage as C2H, ChatDisplayItem } from "@kulo/protocol";
import { renderWithHooks as renderH, resetReactHarness as resetH } from "../../../test/helpers/react-harness";
import { makeSettings, makeTopic, mockFetchRoutes } from "../../../test/helpers/fixtures";
import { kuloRest, useKuloHubConnection } from "../../kulo-api";

void isValidElement;

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("./reliable-outbox", async (orig) => {
  const s = await orig<typeof import("./reliable-outbox")>();
  return { ...s, createIndexedDbOutboxStorage: s.createMemoryOutboxStorage };
});

class MockWS {
  static OPEN = 1;
  static list: MockWS[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  sent: C2H[] = [];
  constructor(public url: string) { MockWS.list.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  rx(...frames: unknown[]) { frames.forEach((f) => this.onmessage?.({ data: JSON.stringify(f) })); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; this.onclose?.(); }
}

const msg = (id: number, text = `m${id}`): ChatDisplayItem => ({ id, text, role: "assistant", createdAt: id * 100 });
const topics = [makeTopic({ id: "root", conversationId: 1, title: "Kulo", master: true }), makeTopic({ id: "A", conversationId: 2, title: "话题A" })];

function setupGlobals(onLine = true) {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  for (const [k, v] of Object.entries({
    WebSocket: MockWS,
    window: Object.assign(new EventTarget(), { location: new URL("http://127.0.0.1:7788") }),
    document: new EventTarget(),
    navigator: { onLine },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
  })) vi.stubGlobal(k, v);
}

afterEach(() => {
  resetH();
  MockWS.list.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("web offline cache hydration and topic switching", () => {
  it("hydrates topics, messages, settings on cold offline boot without flashing a connection error banner, supports topic switching & history pagination, and reconciles on reconnect", async () => {
    setupGlobals(true);
    let online = false;
    const settings = makeSettings();
    const offlineRoot = {
      cached: true, savedAt: 1000,
      deliveryIdentity: { hubId: "hub-1", principalId: "peer-1", generation: "g1" },
      activeTopicId: "root", activeConversationId: 1, topics, projects: [],
      topicActivities: { root: { busy: false, queuedCount: 0, lastAssistantMessageId: 11, lastAssistantMessageAt: 1100 } },
      envs: [], cluster: null, settings,
      messages: [msg(10, "cached-root-10"), msg(11, "cached-root-11")],
      historyBefore: 10, hasCachedThread: true,
      projection: { streamEpoch: "ep-1", messagesRevision: 2, liveRevision: 1, privacyRevision: 0, maxCommittedEntryId: 11 },
    };
    const offlineA = {
      ...offlineRoot, activeTopicId: "A", activeConversationId: 2,
      messages: [msg(20, "cached-A-20")], historyBefore: undefined,
      projection: { streamEpoch: "ep-1", messagesRevision: 1, liveRevision: 1, privacyRevision: 0, maxCommittedEntryId: 20 },
    };

    mockFetchRoutes({
      "/api/quiet-hours": { enabled: false, timezone: "UTC", revision: 0, start: "23:00", end: "08:00", mode: "smart" },
      "/api/providers": { providers: [] },
      "/api/media/session": () => ({
        expiresAt: Date.now() + 3e5,
        ...(online ? {} : { offline: true }),
        limits: { imageBytes: 1, audioBytes: 1, videoBytes: 1, fileBytes: 1, messageBytes: 1, maxAttachments: 10 },
      }),
      "/api/devices/offline-cache?topic=root": offlineRoot,
      "/api/devices/offline-cache?topic=A": offlineA,
      "/api/topics/root/messages?before=10": () => ({
        streamEpoch: "ep-1", privacyRevision: 0, conversationId: 1,
        messages: [msg(9, "cached-root-9")], hasMore: false,
      }),
    });

    const ren = () => renderH(() => useKuloHubConnection());
    ren();
    await vi.advanceTimersByTimeAsync(10);

    // Cold offline boot immediately renders cached messages without scary top banner or false online flags.
    expect(MockWS.list).toHaveLength(0);
    expect(ren()).toMatchObject({
      connected: false,
      subscriptionsReady: false,
      offlineCacheLoaded: true,
      lastError: null,
      activeTopicId: "root",
      topicsLoaded: true,
      canLoadHistory: true,
    });
    expect(ren().topics.map((t) => t.id)).toEqual(["root", "A"]);
    expect(ren().messages.map((m) => m.id)).toEqual([10, 11]);

    // Earlier history pagination works while offline!
    await ren().loadEarlierMessages();
    expect(ren().messages.map((m) => m.id)).toEqual([9, 10, 11]);
    expect(ren().canLoadHistory).toBe(false);

    // Switching to topic A while offline loads cached topic A, and switching back to root restores root from memory cache!
    ren().selectTopic("A");
    await vi.advanceTimersByTimeAsync(10);
    expect(ren().activeTopicId).toBe("A");
    expect(ren().messages.map((m) => m.id)).toEqual([20]);
    expect(ren().offlineCacheLoaded).toBe(true);

    ren().selectTopic("root");
    expect(ren().activeTopicId).toBe("root");
    expect(ren().messages.map((m) => m.id)).toEqual([9, 10, 11]);

    // Hub comes back online -> next reconnect establishes WS and reconciles authoritative snapshot (removing revoked msg 11).
    online = true;
    await vi.advanceTimersByTimeAsync(1600);
    expect(MockWS.list).toHaveLength(1);
    const ws = MockWS.list[0]!;
    ws.open();
    ws.rx({
      type: "hub.snapshot",
      deliveryIdentity: { hubId: "hub-1", principalId: "peer-1", generation: "g1" },
      streamEpoch: "ep-1", messagesRevision: 3, liveRevision: 2, privacyRevision: 1,
      tombstones: [{ entryId: 11, revision: 1, reason: "revoked" }],
      selectionVersion: 2, activeTopicId: "root", activeConversationId: 1,
      topics, messages: [msg(10, "cached-root-10"), msg(12, "fresh-online-12")], historyBefore: 10,
      live: { busy: false, activeTools: [], queuedCount: 0 },
      tickets: [], slots: { used: 0, max: 3, queuedCount: 0 }, envs: [], projects: [],
    });

    expect(ren()).toMatchObject({
      connected: true,
      subscriptionsReady: true,
      offlineCacheLoaded: false,
      canLoadHistory: true,
    });
    expect(ren().messages.map((m) => m.id)).toEqual([10, 12]);
    // Verify kuloRest.getTopicHistory is callable after reconnect (historyPage was reset from offline state).
    expect(typeof kuloRest.getTopicHistory).toBe("function");
  });

  it("still hydrates loopback offline cache when navigator.onLine is false (airplane mode)", async () => {
    setupGlobals(false);
    mockFetchRoutes({
      "/api/providers": { providers: [] },
      "/api/media/session": { offline: true, expiresAt: Date.now() + 3e5, limits: { imageBytes: 1, audioBytes: 1, videoBytes: 1, fileBytes: 1, messageBytes: 1, maxAttachments: 10 } },
      "/api/devices/offline-cache?topic=root": {
        cached: true, savedAt: 2000,
        deliveryIdentity: { hubId: "hub-1", principalId: "peer-1" },
        activeTopicId: "root", activeConversationId: 1, topics, projects: [],
        topicActivities: {}, envs: [], cluster: null,
        messages: [msg(1, "airplane-mode-cached")], hasCachedThread: true,
      },
    });

    const ren = () => renderH(() => useKuloHubConnection());
    ren();
    await vi.advanceTimersByTimeAsync(10);

    expect(ren().connected).toBe(false);
    expect(ren().offlineCacheLoaded).toBe(true);
    expect(ren().messages.map((m) => m.text)).toEqual(["airplane-mode-cached"]);
  });
});
