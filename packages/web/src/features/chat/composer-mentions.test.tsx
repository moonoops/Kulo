import { act, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkspaceEffortMember } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
import { KuloComposer } from "../../kulo-composer";
import { CollaborationContext } from "../collaboration/context";
import {
  insertMention, mentionChoices, mentionPreedit, mentionView, readMentionEdit, replaceText, MentionHistory,
} from "./composer-mentions-text";
import { workspaceDraft } from "./workspace-draft";

const members: WorkspaceEffortMember[] = ["Kulo", "Coder", "王工", "Café"].map((name, index) => ({
  id: String(index), name, defaultLevel: "high", options: ["low", "high", "xhigh"].map(id => ({ id })),
  effort: [undefined, "xhigh", "low"][index],
}));
const topic = makeTopic({ collaboration: { kind: "topic", members: members.map(m => m.id), revision: 3 } });
const coder = { id: "1", name: "Coder", start: 0, end: 6 };
const wang = { id: "2", name: "王工", start: 9, end: 12 };

describe("group composer mention ranges", () => {
  it("keeps editor and trimmed wire ranges in the original UTF-16 string", () => {
    const raw = "  😀 ＠Ｃｏｄｅｒ 和 @Cafe\u0301  ";
    const picks = [{ ...coder, start: 5, end: 11 }, { id: "3", name: "Café", start: 14, end: 20 }];
    const view = mentionView(raw, members, picks);
    expect(view.value).toBe("  😀 ＠Ｃｏｄｅｒ (XHigh) 和 @Cafe\u0301  ");
    expect(workspaceDraft(raw, topic, picks).workspaceMentions).toEqual([
      { id: "1", name: "Coder", start: 3, end: 9 },
      { id: "3", name: "Café", start: 12, end: 18 },
    ]);
    for (let i = 0; i <= raw.length; ++i) expect(view.rawIndex(view.viewIndex(i))).toBe(i);
  });

  it("inserts at the caret, keeps the rest intact, and stops at a complete name", () => {
    const text = "问 ＠co，明天";
    const choices = mentionChoices(text, 5, members)!;
    expect(choices.options.map(m => m.name)).toEqual(["Coder"]);
    expect(insertMention(mentionView(text, members), choices, members[1]!, 3)).toEqual({
      text: "问 @Coder，明天", caret: 8, mentions: [{ ...coder, start: 2, end: 8, revision: 3 }],
    });
    expect(mentionChoices("@Coder", 6, members)).toBeUndefined();
    expect(mentionChoices("@unknown", 8, members)).toBeUndefined();
  });

  it("leaves addresses, links, quotes, code, lookalikes and @all alone", () => {
    for (const raw of ["@Coder", "@coder", "@Kulo @王工", "没有再@你了", "me@Coder", "https://example.org/?a=@Coder", "> @Coder", "他说 @Coder", "'@Coder'",
      "“@Coder”", "\u0060@Coder\u0060", "~~~\n@Coder", "@Coder99", "@all"]) {
      expect(mentionView(raw, members).marks).toEqual([]);
      expect(workspaceDraft(raw, topic)).toEqual({ expectedWorkspaceRevision: 3 });
    }
    expect(workspaceDraft("@Coder", undefined, [coder])).toEqual({});
    expect(workspaceDraft("@Coder", makeTopic({ collaboration: { kind: "direct", revision: 3, members: ["1"] } }), [coder])).toEqual({});
    for (const text of ["me@", "https://a.com/@", "> @", "\u0060@", "“@", "'@", "引用 @"]) {
      expect(mentionChoices(text, text.length, members)).toBeUndefined();
    }
  });

  it("keeps a selected member clickable when code or quoted examples are added later in the message", () => {
    const raw = "@Coder 帮看一下 `@Kulo` 和 “@王工”\n> @Kulo\n[@王工](https://example.test)";
    expect(mentionView(raw, members, [coder]).value).toBe(raw.replace("@Coder", "@Coder (XHigh)"));
    expect(workspaceDraft(raw, topic, [coder]).workspaceMentions).toEqual([coder]);
    const query = "上面例子是 `@Kulo`。请 @co";
    expect(mentionChoices(query, query.length, members)?.options.map(m => m.name)).toEqual(["Coder"]);
  });

  it("maps replacements across multiple labels without stripping literal effort text", () => {
    const v = mentionView("@Coder 和 @王工 回答", members, [coder, wang]);
    expect(v.value).toBe("@Coder (XHigh) 和 @王工 (Low) 回答");
    expect(readMentionEdit(v, "@Coder (XHigh) 回答", 14, 14)).toEqual({ text: "@Coder 回答", caret: 6, mentions: [coder] });
    const pasted = "@Coder (XHigh) 是原文";
    expect(readMentionEdit(v, pasted, pasted.length, 0)).toEqual({ text: pasted, caret: pasted.length, mentions: [] });
  });

  it("retains untouched names around pinyin but never highlights a replaced name", () => {
    const v = mentionView("@Kulo @Coder", members, [{ id: "0", name: "Kulo", start: 0, end: 5 }, { ...coder, start: 6, end: 12 }]);
    const names = (text: string, caret: number) =>
      mentionPreedit(v, text, caret).marks.map(({ from, to }) => text.slice(from, to));
    expect(names("@Kulo he@Coder (XHigh)", 8)).toEqual(["@Kulo", "@Coder (XHigh)"]);
    expect(names("@Kulozai @Coder (XHigh)", 8)).toEqual(["@Kulo", "@Coder (XHigh)"]);
    expect(names("@xin @Coder (XHigh)", 4)).toEqual(["@Coder (XHigh)"]);
    expect(names("@Kulo @王工", 9)).toEqual(["@Kulo"]);
  });

  it("restores only picked labels when undoing a cut after a menu change", () => {
    const original = "@Coder @Coder (XHigh) ";
    const view = mentionView(original, members, [coder]), history = new MentionHistory();
    history.record(view);
    const empty = mentionView("", members);
    expect(history.restore(empty, view.value, view.value.length, false)).toEqual({ text: original, caret: original.length, mentions: [coder] });
    expect(history.restore(view, "", 0, true)).toEqual({ text: "", caret: 0, mentions: [] });
  });

  it("keeps the right identity on either side of an edit and clears a replaced name even when pasted identically", () => {
    const first = mentionView("@Coder @Coder", [], [coder]);
    const shifted = readMentionEdit(first, "@Coder @Coder @Coder", 7, 0);
    expect(shifted.mentions).toEqual([{ ...coder, start: 7, end: 13 }]);
    expect(readMentionEdit(first, first.value, 6, 0).mentions).toEqual([]);
    expect(replaceText(first, 1, 1, "Z").mentions).toEqual([]);
    expect(replaceText(first, 0, 7, "").mentions).toEqual([]);
    const second = mentionView(shifted.text, [], shifted.mentions);
    expect(replaceText(second, 0, 7, "").mentions).toEqual([coder]);
    expect(replaceText(second, 13, 14, "").mentions).toEqual(shifted.mentions);
  });

  it("rejects stale, overlapping or excessive picks instead of silently assigning a different member", () => {
    expect(() => workspaceDraft("@Coder", topic, [{ ...coder, revision: 2 }])).toThrow("重新点名");
    expect(() => workspaceDraft("@Other", topic, [coder])).toThrow("重新点名");
    expect(() => workspaceDraft("@Coder", topic, [coder, coder])).toThrow("重新点名");
    const picks = Array.from({ length: 65 }, (_, i) => ({ ...coder, start: i * 7, end: i * 7 + 6 }));
    expect(() => workspaceDraft("@Coder ".repeat(65), topic, picks)).toThrow("64");
    expect(workspaceDraft("@Coder ".repeat(64), topic, picks.slice(0, 64)).workspaceMentions).toHaveLength(64);
  });
});

const dom = createDomHarness();
describe("KuloComposer member suggestions", () => {
  beforeAll(() => dom.setup().then(() => undefined));
  afterEach(() => dom.cleanup());
  afterAll(() => dom.teardown());

  function harness() {
    const send = vi.fn(), abort = vi.fn();
    function Host({ enabled = true, group = true, saving = false, busy = false }) {
      const [draft, setDraft] = useState("");
      return <CollaborationContext.Provider value={{
        available: true, agents: [
          { id: "1", name: "Coder", avatar: "programmer", topicId: "coder", revision: 1, instructions: "", memory: "" },
        ], reload: vi.fn(), editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(),
        efforts: { busy: saving, select: vi.fn(), view: { topicId: "item", groupId: group ? "group" : undefined, revision: "1", members } },
      }}>
        <KuloComposer connected chatEfforts={enabled} busy={busy} onAbort={abort} draftText={draft}
          onDraftTextChange={setDraft} onSubmit={() => send(draft)} attachments={[]} onEnqueueFiles={vi.fn()} onRemoveAttachment={vi.fn()} />
      </CollaborationContext.Provider>;
    }
    const input = () => dom.q<HTMLTextAreaElement>("textarea");
    const fill = (value: string) => act(async () => {
      const el = input();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      Object.assign(el, { selectionStart: value.length, selectionEnd: value.length });
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const press = (key: string, composing = false) => act(async () => {
      input().dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key, keyCode: key === "Enter" ? 13 : 0, isComposing: composing,
      }));
    });
    return { Host, fill, press, input, send, abort };
  }

  it("supports keyboard, Escape, IME and pointer choice while sending plain text", async () => {
    const { Host, fill, press, input, send } = harness();
    await dom.mount(<Host />);
    await fill("@");
    expect(dom.qa('[role="option"]')).toHaveLength(4);
    await press("Escape");
    expect(dom.q('[role="listbox"]')).toBeNull();
    await fill("问 @");
    await press("ArrowDown");
    await press("Enter", true);
    expect(input().value).toBe("问 @");
    await press("Enter");
    expect(send).not.toHaveBeenCalled();
    expect(dom.q(".kulo-mention-target").textContent).toBe("@Coder (XHigh)");
    await fill(input().value + "@");
    await dom.click("王工", '[role="option"]');
    expect(dom.qa(".kulo-mention-target").map(n => n.textContent)).toEqual(["@Coder (XHigh)", "@王工 (Low)"]);
    await press("Enter");
    expect(send).toHaveBeenCalledWith("问 @Coder @王工 ");
  });

  it("shows agent portraits and fallbacks only in the suggestion menu", async () => {
    const { Host, fill, input } = harness();
    await dom.mount(<Host />);
    await fill("@Coder @");
    const portraits = dom.qa('[role="option"] .kulo-workspace-avatar');
    expect(portraits).toHaveLength(members.length);
    expect(portraits[1]?.querySelector("[data-appearance]")?.getAttribute("data-appearance")).toBe("programmer");
    expect(portraits[2]?.querySelector("[data-appearance]")?.getAttribute("data-appearance")).toBe("gameboy-bot");
    expect(dom.q(".kulo-mention-layer .kulo-workspace-avatar")).toBeNull();
    expect(input().value).toBe("@Coder @");
    expect(dom.q(".kulo-mention-label")).toBeNull();
  });

  it("offers every group member again even after all have been mentioned", async () => {
    const { Host, fill, press, send } = harness();
    await dom.mount(<Host />);
    await fill("@Kulo @Coder @王工 @Café @");
    expect(dom.qa('[role="option"]').map(n => n.textContent)).toEqual(members.map(m => m.name));
    await press("Enter");
    expect(send).not.toHaveBeenCalled();
    await press("Enter");
    expect(send).toHaveBeenCalledWith("@Kulo @Coder @王工 @Café @Kulo ");
  });

  it("keeps mentions highlighted through IME preedit without sending or changing the native text", async () => {
    const { Host, fill, input, press, send } = harness();
    await dom.mount(<Host />);
    await fill("@");
    await dom.click("Kulo", '[role="option"]');
    await fill(input().value + "@");
    await dom.click("Coder", '[role="option"]');
    const prefix = "@Kulo @Coder (XHigh) 123";
    await fill(prefix);
    expect(input().value).toBe(prefix);
    // The DOM harness uses React's keyboard fallback for composition events.
    const key = (type: string, keyCode: number) => act(async () => {
      input().dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { keyCode, isComposing: true }));
    });
    await key("keydown", 229);
    for (const suffix of ["z", "zai", "在"]) {
      await fill(prefix + suffix);
      expect(input().hasAttribute("data-mentions")).toBe(true);
      expect(dom.qa(".kulo-mention-target").map(n => n.textContent)).toEqual(["@Kulo", "@Coder (XHigh)"]);
      expect(dom.q(".kulo-mention-layer").textContent).toBe(input().value + "\u200b");
      expect(dom.q('[role="listbox"]')).toBeNull();
    }
    await press("Enter", true);
    await key("keyup", 13);
    expect(send).not.toHaveBeenCalled();
    await press("Enter");
    expect(send).toHaveBeenCalledWith("@Kulo @Coder 123在");
  });

  it("holds sending during effort saves and keeps stop available", async () => {
    const { Host, fill, press, send, abort } = harness();
    await dom.mount(<Host saving busy />);
    await fill("继续");
    await press("Enter");
    expect(send).not.toHaveBeenCalled();
    await dom.press(dom.q('[data-composer-action="stop"]'));
    expect(abort).toHaveBeenCalledOnce();
    await dom.mount(<Host />);
    await press("Enter");
    expect(send).toHaveBeenCalledWith("继续");
  });

  it("shows the direct menu only in primary conversations and excludes side questions", async () => {
    const { Host, fill } = harness();
    await dom.mount(<Host group={false} />);
    expect(dom.q(".kulo-chat-effort")).toBeTruthy();
    await fill("@");
    expect(dom.q('[role="listbox"]')).toBeNull();
    await fill("/btw @");
    expect(dom.q(".kulo-chat-effort")).toBeNull();
    await dom.mount(<Host enabled={false} />);
    await fill("@");
    expect(dom.q('[role="listbox"]')).toBeNull();
  });
});
