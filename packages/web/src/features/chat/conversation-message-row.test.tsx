import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";
import { ConversationMessageRow, localizeSystemNoteText } from "./conversation-message-row";

afterEach(() => {
  setLanguage("zh-CN");
});

function renderSystemNote(text: string) {
  return renderToStaticMarkup(
    <ConversationMessageRow
      item={{ id: 42, role: "system_note", text }}
      activeTopicId="root"
      agentName="Kulo"
      connected={true}
      showProcess={false}
      motionKey="42"
      animateEntry={false}
      outboxReady={true}
      editing={false}
      isLastPaused={false}
      resumingPaused={false}
      liveBusy={false}
      isLiveTurn={false}
      onPreviewImage={vi.fn()}
      onReply={vi.fn()}
      onSideQuestion={vi.fn()}
      onNavigateReply={vi.fn()}
      onRetrySubmission={vi.fn()}
      onEditSubmission={vi.fn()}
      onResumePaused={vi.fn()}
      onAdjustCard={vi.fn()}
    />,
  );
}

describe("ConversationMessageRow system_note localization and wrapping", () => {
  it("localizes standard stop and compaction pills in EN and preserves device suffixes", () => {
    const en = (_zh: string, enText: string) => enText;
    const zh = (zhText: string) => zhText;

    expect(localizeSystemNoteText("已压缩早期上下文", zh)).toBe("已压缩早期上下文");
    expect(localizeSystemNoteText("已压缩早期上下文", en)).toBe("Earlier context compacted");
    expect(localizeSystemNoteText("已停止回复", zh)).toBe("已停止回复");
    expect(localizeSystemNoteText("已停止回复", en)).toBe("Stopped replying");
    expect(localizeSystemNoteText("已停止回复 · MacBook Pro", zh)).toBe("已停止回复 · MacBook Pro");
    expect(localizeSystemNoteText("已停止回复 · MacBook Pro", en)).toBe("Stopped replying · MacBook Pro");
    expect(localizeSystemNoteText("Custom system note", en)).toBe("Custom system note");
  });

  it("renders wrapped system notes with rounded-2xl, max-w-full, and text-center across languages", () => {
    setLanguage("zh-CN");
    const zhHtml = renderSystemNote("已停止回复 · Apple Watch");
    expect(zhHtml).toContain("已停止回复 · Apple Watch");
    expect(zhHtml).toContain("max-w-full");
    expect(zhHtml).toContain("rounded-2xl");
    expect(zhHtml).toContain("text-center");
    expect(zhHtml).not.toContain("rounded-full");

    setLanguage("en");
    const enStopHtml = renderSystemNote("已停止回复 · Apple Watch");
    expect(enStopHtml).toContain("Stopped replying · Apple Watch");
    expect(enStopHtml).not.toContain("已停止回复");

    const enCompactHtml = renderSystemNote("已压缩早期上下文");
    expect(enCompactHtml).toContain("Earlier context compacted");
    expect(enCompactHtml).not.toContain("已压缩早期上下文");
  });
});
