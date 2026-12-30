import "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { deferred, renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { rest } from "../../kulo-api-rest";
import { PersonalBotChatView } from "./personal-bot-chat";
import { usePersonalBots } from "./use-personal-bots";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

afterEach(() => {
  resetReactHarness();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const bot: P.PersonalBridgeAccountView = {
  accountId: "dots", label: "Dots", agentKind: "dots", enabled: true, hasToken: true, hasWebhook: false,
  privacyTier: "public_safe", createdAt: 1, updatedAt: 1,
};
const reply: P.PersonalBotMessageRecord = {
  id: "1", accountId: "dots", direction: "bot", text: "reply", status: "replied", createdAt: 20, updatedAt: 20,
};
const snapshot = (unreadCount: number, lastMessageAt = 20): P.PersonalBotsWorkspaceSnapshot => ({
  bots: [{ ...bot, unreadCount, lastMessageAt }], ingress: { mode: "none", connected: false },
});
const drawBots = (connected = true, scope = "A") => renderWithHooks(() => usePersonalBots(connected, scope));

it("marks a Personal Agent through its own API only after both message and unread count arrive in the foreground", async () => {
  let focused = false;
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused }));
  vi.stubGlobal("window", new EventTarget());
  const load = vi.spyOn(kuloRest, "listPersonalBotMessages").mockResolvedValue({ bot, messages: [reply] });
  const onMarkRead = vi.fn();
  const draw = (unreadCount: number, lastMessageAt: number, viewingConversation = true) => renderWithHooks(() =>
    PersonalBotChatView({ bot: { ...bot, unreadCount, lastMessageAt }, connected: true, viewingConversation,
      onMarkRead, onOpenSettings: vi.fn(), onHandOffToKulo: vi.fn() }));
  draw(0, 20);
  await Promise.resolve();
  draw(1, 20);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  draw(1, 20, false);
  draw(1, 30);
  expect(onMarkRead).not.toHaveBeenCalled();
  load.mockResolvedValue({ bot, messages: [{ ...reply, id: "2", createdAt: 30 }] });
  window.dispatchEvent(new CustomEvent("kulo:personal-bots-updated", { detail: { accountId: "dots" } }));
  await Promise.resolve();
  draw(1, 30);
  draw(1, 30);
  expect(onMarkRead.mock.calls).toEqual([["dots", "2"]]);
});

it("does not replace the displayed reply with a delayed earlier message list", async () => {
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
  vi.stubGlobal("window", new EventTarget());
  const old = deferred<{ bot: typeof bot; messages: typeof reply[] }>();
  vi.spyOn(kuloRest, "listPersonalBotMessages").mockReturnValueOnce(old.promise)
    .mockResolvedValue({ bot, messages: [{ ...reply, id: "2" }] });
  const onMarkRead = vi.fn();
  const draw = () => renderWithHooks(() => PersonalBotChatView({
    bot: { ...bot, unreadCount: 2, lastMessageAt: 20 }, connected: true, onMarkRead,
    onOpenSettings: vi.fn(), onHandOffToKulo: vi.fn(),
  }));
  draw();
  window.dispatchEvent(new Event("kulo:personal-bots-updated"));
  await Promise.resolve();
  draw();
  old.resolve({ bot, messages: [reply] });
  await Promise.resolve();
  draw();
  expect(onMarkRead.mock.calls).toEqual([["dots", "2"]]);
});

it("keeps unread on a failed write, retries the same receipt and preserves a newer reply", async () => {
  vi.useFakeTimers();
  const list = vi.spyOn(kuloRest, "getPersonalBots").mockResolvedValue(snapshot(1));
  const save = vi.spyOn(kuloRest, "markPersonalBotRead").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ ok: true, accountId: "dots" });
  drawBots();
  await Promise.resolve();
  drawBots().markRead("dots", "1");
  await Promise.resolve();
  expect(drawBots().bots[0]?.unreadCount).toBe(1);
  list.mockResolvedValue(snapshot(1, 30));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(save.mock.calls).toEqual([["dots", "1"], ["dots", "1"]]);
  expect(drawBots().bots[0]).toMatchObject({ unreadCount: 1, lastMessageAt: 30 });
  list.mockResolvedValue(snapshot(0, 30));
  drawBots().markRead("dots", "2");
  await vi.advanceTimersByTimeAsync(0);
  expect(drawBots().bots[0]?.unreadCount).toBe(0);
});

it("replays the latest pending receipt only on the same Hub and ignores stale responses", async () => {
  vi.useFakeTimers();
  const list = vi.spyOn(kuloRest, "getPersonalBots").mockResolvedValue(snapshot(2));
  const old = deferred<{ ok: boolean; accountId: string }>();
  const save = vi.spyOn(kuloRest, "markPersonalBotRead").mockReturnValueOnce(old.promise)
    .mockRejectedValue(new KuloApiError(503, "retry"));
  drawBots();
  await Promise.resolve();
  drawBots().markRead("dots", "1");
  drawBots().markRead("dots", "2");
  await Promise.resolve();
  drawBots(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(save).toHaveBeenCalledTimes(2);
  const previous = drawBots();
  await Promise.resolve();
  expect(save.mock.calls).toEqual([["dots", "1"], ["dots", "2"], ["dots", "2"]]);
  const late = deferred<P.PersonalBotsWorkspaceSnapshot>();
  list.mockReturnValueOnce(late.promise).mockResolvedValue(snapshot(1, 50));
  void previous.refresh();
  expect(drawBots(true, "B").bots).toEqual([]);
  previous.markRead("dots", "3");
  old.resolve({ ok: true, accountId: "dots" });
  late.resolve(snapshot(0));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save).toHaveBeenCalledTimes(3);
  expect(drawBots(true, "B").bots[0]).toMatchObject({ unreadCount: 1, lastMessageAt: 50 });
});

it.each([[20, 0], [30, 1]])("uses an acknowledged count only for the same message list (last time %i)", async (time, expected) => {
  const list = vi.spyOn(kuloRest, "getPersonalBots").mockResolvedValue(snapshot(1));
  const ack = deferred<{ ok: boolean; accountId: string; unreadCount: number; lastMessageAt: number }>();
  vi.spyOn(kuloRest, "markPersonalBotRead").mockReturnValue(ack.promise);
  drawBots();
  await Promise.resolve();
  drawBots().markRead("dots", "1");
  list.mockResolvedValue(snapshot(1, time));
  await drawBots().refresh();
  list.mockRejectedValue(new Error("offline"));
  ack.resolve({ ok: true, accountId: "dots", unreadCount: 0, lastMessageAt: 20 });
  await ack.promise;
  await Promise.resolve();
  expect(drawBots().bots[0]?.unreadCount).toBe(expected);
});

it("does not retry invalid or pruned receipt targets", async () => {
  vi.useFakeTimers();
  vi.spyOn(kuloRest, "getPersonalBots").mockResolvedValue(snapshot(1));
  const save = vi.spyOn(kuloRest, "markPersonalBotRead").mockRejectedValue(new KuloApiError(400, "expired"));
  drawBots();
  await Promise.resolve();
  drawBots().markRead("dots", "expired");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(save).toHaveBeenCalledTimes(1);
  expect(drawBots().bots[0]?.unreadCount).toBe(1);
  expect(drawBots().error).toBeTruthy();
});

it("keeps sending separate from marking a specific reply as read", async () => {
  const post = vi.spyOn(rest, "post").mockResolvedValue({});
  await kuloRest.sendPersonalBotMessage("dots", "test");
  await kuloRest.markPersonalBotRead("dots", "visible");
  expect(post.mock.calls).toEqual([
    ["/api/remote-agents/bots/dots/messages?markRead=false", { text: "test" }],
    ["/api/remote-agents/bots/dots/read", { throughMessageId: "visible" }],
  ]);
});
