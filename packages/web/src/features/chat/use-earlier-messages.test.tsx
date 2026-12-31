import { act, useRef, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { deferred } from "../../../test/helpers/react-harness";
import { setLanguage } from "../../kulo-i18n";
import {
  captureScrollAnchor, ConversationHistoryTop, EARLIER_LOAD_TOP_THRESHOLD, MAX_EMPTY_HISTORY_AUTO_PAGES,
  restoreScrollAnchor, shouldAutoLoadEarlier, useEarlierMessages,
} from "./use-earlier-messages";

const dom = createDomHarness();

describe("useEarlierMessages", () => {
  beforeAll(async () => {
    await dom.setup();
  });

  afterEach(async () => {
    setLanguage("zh-CN");
    await dom.unmount();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await dom.teardown();
  });

  it("evaluates auto-load conditions for fill, upward scroll, and initial bottom view", () => {
    const base = {
      enabled: true, canLoadHistory: true, loading: false, suppressed: false, blockedByCursor: false,
      metrics: { scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 }, nearBottom: true, scrolledUp: false,
    };
    expect(shouldAutoLoadEarlier(base)).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 200, scrollHeight: 1000, clientHeight: 800 }, nearBottom: true, scrolledUp: false })).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 200, scrollHeight: 1000, clientHeight: 800 }, nearBottom: true, scrolledUp: true })).toBe("scroll");
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: EARLIER_LOAD_TOP_THRESHOLD, scrollHeight: 2400, clientHeight: 800 }, nearBottom: false })).toBe("scroll");
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: EARLIER_LOAD_TOP_THRESHOLD + 1, scrollHeight: 2400, clientHeight: 800 }, nearBottom: false })).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 0, scrollHeight: 600, clientHeight: 800 }, nearBottom: true })).toBe("fill");
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, nearBottom: false })).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 0, scrollHeight: 600, clientHeight: 800 }, suppressed: true })).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 0, scrollHeight: 600, clientHeight: 800 }, blockedByCursor: true })).toBeNull();
    expect(shouldAutoLoadEarlier({ ...base, metrics: { scrollTop: 0, scrollHeight: 600, clientHeight: 800 }, enabled: false })).toBeNull();
  });

  it("restores scroll position using the top visible message anchor and falls back to scrollHeight delta", () => {
    const scroller = document.createElement("div");
    const row = document.createElement("div");
    row.dataset.messageId = "42";
    scroller.append(row);

    let scrollTop = 0;
    let scrollHeight = 1000;
    let rowTop = 64;
    Object.defineProperties(scroller, {
      scrollTop: { get: () => scrollTop, set: (v: number) => { scrollTop = v; } },
      scrollHeight: { get: () => scrollHeight },
    });
    scroller.getBoundingClientRect = () => ({ top: 20, bottom: 820, left: 0, right: 600, width: 600, height: 800, x: 0, y: 20, toJSON: () => ({}) });
    row.getBoundingClientRect = () => ({ top: rowTop, bottom: rowTop + 80, left: 0, right: 600, width: 600, height: 80, x: 0, y: rowTop, toJSON: () => ({}) });

    const snap = captureScrollAnchor(scroller, "s1", false);
    expect(snap).toMatchObject({ anchorMessageId: 42, anchorViewportTop: 44, prevScrollTop: 0, prevScrollHeight: 1000 });

    // Prepended messages push row down by 900px while spinner disappears (-36px) -> net +864px.
    scrollHeight = 1864;
    rowTop = 64 + 864;
    expect(restoreScrollAnchor(scroller, snap)).toBe(true);
    expect(scrollTop).toBe(864);

    // Fallback when anchor node is no longer present (e.g. merged into an older assistant row).
    row.remove();
    scrollTop = 100;
    const snap2 = captureScrollAnchor(scroller, "s1", false);
    scrollHeight = 2364;
    expect(restoreScrollAnchor(scroller, snap2)).toBe(true);
    expect(scrollTop).toBe(600);
  });

  async function mountHarness(initial: {
    ids?: number[];
    cursor?: number;
    hasMore?: boolean;
    connected?: boolean;
    scrollHeight?: number;
    clientHeight?: number;
    scrollTop?: number;
    nearBottom?: boolean;
    onFetch: (ctx: {
      beforeCommit: () => void;
      setIds: (next: number[]) => void;
      setCursor: (next: number | undefined, hasMore: boolean) => void;
      setHeight: (next: number) => void;
    }) => Promise<void>;
  }) {
    let scrollTop = initial.scrollTop ?? 1200;
    let scrollHeight = initial.scrollHeight ?? 2000;
    let clientHeight = initial.clientHeight ?? 800;
    let nearBottomRefRef!: { current: boolean };
    let api!: ReturnType<typeof useEarlierMessages>;
    let setConnectedExt!: (v: boolean) => void;
    let setStreamKeyExt!: (v: string) => void;
    let setSuppressedExt!: (v: boolean) => void;
    let scrollEl!: HTMLDivElement;

    const setHeight = (h: number) => {
      scrollHeight = h;
    };

    function Harness() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const nearBottomRef = useRef(initial.nearBottom ?? true);
      nearBottomRefRef = nearBottomRef;
      const [streamKey, setStreamKey] = useState("root:1");
      const [connected, setConnected] = useState(initial.connected ?? true);
      const [suppressed, setSuppressed] = useState(false);
      const [ids, setIds] = useState<number[]>(initial.ids ?? [20, 21, 22]);
      const [cursor, setCursorState] = useState<number | undefined>(initial.cursor ?? 20);
      const [hasMore, setHasMore] = useState(initial.hasMore ?? true);

      setConnectedExt = setConnected;
      setStreamKeyExt = setStreamKey;
      setSuppressedExt = setSuppressed;

      const setCursor = (next: number | undefined, more: boolean) => {
        setCursorState(next);
        setHasMore(more);
      };

      const canLoadHistory = hasMore && cursor !== undefined;
      const earlier = useEarlierMessages({
        scrollRef,
        streamKey,
        enabled: connected,
        connected,
        canLoadHistory,
        loading: false,
        cursorKey: canLoadHistory ? `live:${cursor}` : undefined,
        visibleCount: ids.length,
        firstMessageId: ids[0],
        suppressed,
        nearBottomRef,
        fetchPage: ({ beforeCommit }) => initial.onFetch({ beforeCommit, setIds, setCursor, setHeight }),
      });
      api = earlier;

      return (
        <div
          ref={(el) => {
            scrollRef.current = el;
            if (el && el !== scrollEl) {
              scrollEl = el;
              Object.defineProperties(el, {
                scrollTop: { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true },
                scrollHeight: { get: () => scrollHeight, configurable: true },
                clientHeight: { get: () => clientHeight, configurable: true },
              });
            }
          }}
          className="mc-chat-scroll"
          onScroll={() => earlier.onScrollCheck()}
        >
          <div className="kulo-conversation-stream">
            <ConversationHistoryTop
              canLoadHistory={canLoadHistory}
              loading={earlier.loading}
              error={earlier.error}
              autoPaused={earlier.autoPaused}
              connected={connected}
              onLoadEarlier={() => earlier.loadEarlier("manual")}
            />
            {ids.map((id) => <div key={id} data-message-id={id}>msg-{id}</div>)}
          </div>
        </div>
      );
    }

    await dom.mount(<Harness />);
    return {
      getApi: () => api,
      getScrollTop: () => scrollTop,
      setScrollTop: (v: number) => { scrollTop = v; },
      setClientHeight: (v: number) => { clientHeight = v; },
      setNearBottom: (v: boolean) => { nearBottomRefRef.current = v; },
      isNearBottom: () => nearBottomRefRef.current,
      setConnected: async (v: boolean) => { await act(async () => setConnectedExt(v)); },
      setStreamKey: async (v: string) => { await act(async () => setStreamKeyExt(v)); },
      setSuppressed: async (v: boolean) => { await act(async () => setSuppressedExt(v)); },
      scrollTo: async (nextTop: number, nearBottom = false) => {
        await act(async () => {
          nearBottomRefRef.current = nearBottom;
          scrollTop = nextTop;
          api.onScrollCheck();
        });
      },
      wheelUp: async () => {
        await act(async () => {
          api.onScrollCheck(true);
        });
      },
    };
  }

  it("auto-loads earlier messages on scrolling near top without showing a button and preserves scroll offset", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const h = await mountHarness({
      ids: [20, 21, 22], cursor: 20, hasMore: true, scrollTop: 1200, scrollHeight: 2000, clientHeight: 800,
      onFetch: async ({ beforeCommit, setIds, setCursor, setHeight }) => {
        calls++;
        await gate.promise;
        beforeCommit();
        setHeight(3200);
        setIds([10, 11, 12, 20, 21, 22]);
        setCursor(10, true);
      },
    });

    // Idle state renders neither spinner nor "更早的消息" button.
    expect(document.body.textContent).not.toContain("更早的消息");
    expect(document.querySelector('[role="status"]')).toBeNull();
    expect(calls).toBe(0);

    // Scrolling near the top triggers auto-load immediately and shows the spinner while pending.
    await h.scrollTo(180, false);
    expect(calls).toBe(1);
    expect(document.querySelector('[role="status"]')).not.toBeNull();

    // User continues scrolling to 40px while the fetch is in flight; anchor uses the live 40px position.
    h.setScrollTop(40);
    await act(async () => {
      gate.resolve();
      await Promise.resolve();
    });

    expect(h.getScrollTop()).toBe(40 + 1200);
    expect(document.body.textContent).toContain("msg-10");
    expect(document.querySelector('[role="status"]')).toBeNull();
    expect(document.body.textContent).not.toContain("更早的消息");
  });

  it("auto-fills an under-full viewport while staying pinned at bottom", async () => {
    let calls = 0;
    const h = await mountHarness({
      ids: [20], cursor: 20, hasMore: true, scrollTop: 0, scrollHeight: 400, clientHeight: 800, nearBottom: true,
      onFetch: async ({ beforeCommit, setIds, setCursor, setHeight }) => {
        calls++;
        beforeCommit();
        setHeight(1800);
        setIds([10, 11, 12, 20]);
        setCursor(undefined, false);
      },
    });

    expect(calls).toBe(1);
    expect(h.isNearBottom()).toBe(true);
    expect(document.body.textContent).toContain("msg-10");
  });

  it("auto-skips empty filtered pages up to the cap and then exposes a manual fallback button", async () => {
    let calls = 0;
    const h = await mountHarness({
      ids: [100], cursor: 100, hasMore: true, scrollTop: 1200, scrollHeight: 2000, clientHeight: 800,
      onFetch: async ({ beforeCommit, setIds, setCursor, setHeight }) => {
        calls++;
        beforeCommit();
        if (calls <= MAX_EMPTY_HISTORY_AUTO_PAGES) {
          // Cursor advances, but 0 new visible messages were added.
          setCursor(100 - calls * 10, true);
        } else {
          setHeight(3000);
          setIds([50, 100]);
          setCursor(undefined, false);
        }
      },
    });

    await h.scrollTo(100, false);
    expect(calls).toBe(MAX_EMPTY_HISTORY_AUTO_PAGES);
    expect(h.getApi().autoPaused).toBe(true);
    expect(document.body.textContent).toContain("更早的消息");

    // Manual click resets the streak and loads the next page.
    await act(async () => h.getApi().loadEarlier("manual"));
    expect(calls).toBe(MAX_EMPTY_HISTORY_AUTO_PAGES + 1);
    expect(document.body.textContent).toContain("msg-50");
    expect(document.body.textContent).not.toContain("更早的消息");
  });

  it("stops auto-retrying on failure, shows inline retry, and recovers on click or reconnect", async () => {
    let calls = 0;
    let shouldFail = true;
    const h = await mountHarness({
      ids: [20, 21], cursor: 20, hasMore: true, scrollTop: 1200, scrollHeight: 2000, clientHeight: 800,
      onFetch: async ({ beforeCommit, setIds, setCursor, setHeight }) => {
        calls++;
        if (shouldFail) throw new Error("网络异常");
        beforeCommit();
        setHeight(3000);
        setIds([10, 20, 21]);
        setCursor(undefined, false);
      },
    });

    await h.scrollTo(80, false);
    expect(calls).toBe(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("网络异常");
    expect(document.body.textContent).toContain("重试");

    // Further scroll events near top must not spam failed requests for the same cursor.
    await h.scrollTo(20, false);
    expect(calls).toBe(1);

    // Reconnecting clears the error guard and automatically retries because user is still near top.
    shouldFail = false;
    await h.setConnected(false);
    await h.setConnected(true);
    expect(calls).toBe(2);
    expect(document.body.textContent).toContain("msg-10");
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("triggers on upward wheel intent even when already at scrollTop 0 and cancels restoration on jump-to-latest", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const h = await mountHarness({
      ids: [20, 21], cursor: 20, hasMore: true, scrollTop: 0, scrollHeight: 900, clientHeight: 800, nearBottom: true,
      onFetch: async ({ beforeCommit, setIds, setCursor, setHeight }) => {
        calls++;
        await gate.promise;
        beforeCommit();
        setHeight(2100);
        setIds([10, 20, 21]);
        setCursor(undefined, false);
      },
    });

    expect(calls).toBe(0);
    await h.wheelUp();
    expect(calls).toBe(1);

    // User jumps to latest while the fetch is still in flight.
    h.setNearBottom(true);
    h.setScrollTop(1300);
    h.getApi().cancelPendingAnchor();
    await act(async () => {
      gate.resolve();
      await Promise.resolve();
    });

    // Pending anchor was cancelled, so scroll position stays at latest (1300) instead of jumping back up.
    expect(h.getScrollTop()).toBe(1300);
  });
});
