import { afterAll, beforeAll, expect, it } from "vitest";
import { isEffectiveQuietHours, isQuietAt, type ChatDisplayItem, type LiveStreamState } from "@kulo/protocol";
import { speechVisibility } from "../packages/hub/src/conversation-input-window.js";
import { mergeResponseMessages, liveResponseMessageId } from "../packages/web/src/features/chat/conversation-message-row";
import { messageReply } from "../packages/web/src/features/chat/message-actions";
import { visibleSpeechIds } from "../packages/web/src/features/chat/speech-segments";
import { createDomHarness } from "../packages/web/test/helpers/dom-harness";
import f from "./fixtures/natural-interaction-vectors.json" with { type: "json" };

const dom = createDomHarness();
beforeAll(() => dom.setup());
afterAll(() => dom.teardown());

it("projects the same messages as iOS, Android and Watch, even for identical text at one timestamp", () => {
  expect(f.version).toBe(1);
  const messages = f.messages as ChatDisplayItem[];
  const rows = mergeResponseMessages(messages);
  expect(rows.map(m => m.id)).toEqual(f.anchorIds);
  expect(mergeResponseMessages(messages.slice(-2)).map(m => m.id)).toEqual(f.latestPage);
  const quoted = rows.find(m => m.id === f.quoteId)!;
  expect(messageReply(quoted, quoted.text)?.messageId).toBe(f.quoteId);
  const live = { ...f.live, activeTools: [], queuedCount: 0 } as LiveStreamState;
  expect(liveResponseMessageId(rows, live)).toBeUndefined();
  expect(liveResponseMessageId(rows.slice(0, -1), live)).toBe(f.quoteId);

  const scroller = document.createElement("div");
  const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 70, width: 70, height }) as DOMRect;
  scroller.getBoundingClientRect = () => box(0, 160);
  for (const item of rows) {
    const row = document.createElement("div");
    row.dataset.messageId = String(item.id);
    row.dataset.role = item.role;
    row.getBoundingClientRect = () => box(f.displayed.includes(item.id) ? f.displayed.indexOf(item.id) * 40 : 200, 32);
    scroller.append(row);
  }
  const seen = visibleSpeechIds(rows, scroller);
  expect(seen).toEqual(f.seenSpeechIds);
  expect(speechVisibility(messages, seen)).toMatchObject({ ids: seen, note: expect.stringContaining("parts 3") });
});

it("applies the same midnight and next-day boundaries as the mobile clients", () => {
  const policy: unknown = f.quietHours;
  if (!isEffectiveQuietHours(policy)) throw new Error("Invalid policy in shared interaction fixture");
  for (const check of f.localAlert) expect(!isQuietAt(policy, Date.parse(check.at))).toBe(check.permitted);
});
