import type { ChatAttachment } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { has, ord, renderHtml } from "../../../test/helpers/ssr-harness";
import { formatMediaTime, handleArrowSeek, MediaMessage } from "./media-message";

const audio: ChatAttachment = {
  id: "att_clip123", name: "sample.wav", kind: "audio", mimeType: "audio/wav", size: 2048,
  url: "/api/uploads/att_clip123", duration: 75,
};
const video: ChatAttachment = { ...audio, name: "sample.mp4", kind: "video", mimeType: "video/mp4" };

describe("inline media player", () => {
  it.each([audio, video])("puts file actions above the $kind stream and keeps a non-autoplay native fallback", (asset) => {
    const html = renderHtml(<MediaMessage asset={asset} />);
    const stream = `<${asset.kind} src="${asset.url}"`;
    has(html, [`data-file-type="${asset.kind}"`, "另存为", stream, 'controls=""'], ["下载", "autoplay", "autoPlay"]);
    ord(html, "另存为", stream);
  });

  it("does not leave an empty movie stage or playable URL when the source is invalid", () => {
    const html = renderHtml(<MediaMessage asset={{ ...video, url: "javascript:alert(1)" }} />);
    expect(html).toMatch(/class="kulo-chat-video-stage"[^>]* hidden=""/);
    has(html, ["媒体地址不可用", "另存为"], ["javascript:", "kulo-chat-playback-row"]);
  });

  it("leaves modified navigation keys to the app and seeks five seconds on plain arrows", () => {
    const preventDefault = vi.fn();
    const seek = vi.fn();
    const key = (key: string, metaKey = false) => handleArrowSeek({ key, metaKey, ctrlKey: false, altKey: false, preventDefault }, 30, seek);
    expect([key("ArrowLeft"), key("ArrowRight"), key("ArrowLeft", true), key("ArrowUp")]).toEqual([true, true, false, false]);
    expect(seek.mock.calls).toEqual([[25], [35]]);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect([0, 75, 3601].map(formatMediaTime)).toEqual(["0:00", "1:15", "1:00:01"]);
  });
});
