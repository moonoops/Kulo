import "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { kuloRest } from "../../kulo-api";
import { PersonalBotChatView } from "./personal-bot-chat";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

afterEach(() => {
  resetReactHarness();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("marks a Personal Agent through its own API only after both message and unread count arrive in the foreground", async () => {
  let focused = false;
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused }));
  vi.stubGlobal("window", new EventTarget());
  const bot: P.PersonalBridgeAccountView = {
    accountId: "dots", label: "Dots", agentKind: "dots", enabled: true, hasToken: true, hasWebhook: false,
    privacyTier: "public_safe", createdAt: 1, updatedAt: 1,
  };
  const reply: P.PersonalBotMessageRecord = {
    id: "1", accountId: "dots", direction: "bot", text: "reply", status: "replied", createdAt: 20, updatedAt: 20,
  };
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
  expect(onMarkRead.mock.calls).toEqual([["dots"]]);
});
