import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { MessageContent } from "./connected-message-content";
import { inlineMarkdown, isStandaloneMarkdown } from "./markdown-document";

const body = "产品演示与客户会议。".repeat(11);
const report = `# 行程报告\n\n## 上午\n${body}\n## 下午\n${body}`;
const show = (text: string, bubbleMode = true, role: "user" | "assistant" = "assistant") =>
  renderToStaticMarkup(<MessageContent item={{ id: 1, role, text }} bubbleMode={bubbleMode} />);

describe("Markdown delivery", () => {
  it.each([true, false])("uses one local document for a report and an explicit short delivery, bubble=%s", (bubble) => {
    expect(show(report, bubble)).toContain("放大预览：行程报告.md");
    const delivery = show("已整理。\n\n```markdown-document\n# 出差行程\n周二出发\n```", bubble);
    expect(delivery).toContain("已整理。");
    expect(delivery).toContain("查看原文：出差行程.md");
    expect(delivery).not.toContain("data-asset-id");
    expect(delivery).not.toContain("周二出发"); // no duplicate text outside the lazy preview
    expect(show("```md\n# 示例\n```", bubble)).toContain("查看预览：Markdown.md");
  });
  it("does not promote ordinary messages, user input, multiple documents or headings inside code", () => {
    expect(show(report, true, "user")).not.toContain("kulo-chat-artifact");
    expect(isStandaloneMarkdown("# 计划\n## 小节\n- 一\n## 第二节\n- 二")).toBe(false);
    expect(isStandaloneMarkdown(report.replace("## 下午", "# 下午"))).toBe(false);
    expect(isStandaloneMarkdown(report.replace("## 下午", "## 下午\n```") + "\n```")).toBe(false);
    expect(isStandaloneMarkdown("# 标题\n~~~md\n" + report + "\n~~~")).toBe(false);
    expect(isStandaloneMarkdown(report + "\n~~~markdown-document\n# 独立文稿\n~~~")).toBe(false);
    expect(isStandaloneMarkdown(report + "\n~~~js\nx")).toBe(false);
    expect(isStandaloneMarkdown(report.replaceAll("\n", "\r\n"))).toBe(true);
  });
  it("keeps synthetic downloads local and strips path components", () => {
    expect(inlineMarkdown("原文", "preview", "../../报告.MD")).toMatchObject({ name: "报告.md", size: 6 });
    expect(inlineMarkdown("# a/b\n", "preview").name).toBe("a_b.md");
  });
});

describe("reading Markdown in chat", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => {
    await dom.cleanup();
    vi.restoreAllMocks();
  });
  afterAll(() => dom.teardown());
  const asset = { kind: "file" as const, id: "md1", name: "行程.md", size: 100, mimeType: "text/markdown", url: "/api/uploads/md1" };

  it("switches views in place and copies the original Markdown without another fetch", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(report));
    await dom.mount(<MessageContent item={{ id: 1, role: "assistant", text: "已整理。", attachments: [asset] }} />);
    expect(dom.document!.querySelector("h1")?.textContent).toBe("行程报告");
    await dom.click("查看原文：行程.md");
    expect(dom.document!.querySelector("h1")).toBeNull();
    expect(dom.document!.querySelector("pre")?.textContent).toBe(report);
    await dom.click("复制原文：行程.md");
    expect(dom.clipboardWrites).toEqual([report]);
    await dom.click("查看预览：行程.md");
    expect(dom.document!.querySelector("pre")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not create another document from the caption of an attached report", () => {
    const html = renderToStaticMarkup(<MessageContent bubbleMode item={{ id: 4, role: "assistant", text: report, attachments: [asset] }} />);
    expect(html).toContain("放大预览：行程.md");
    expect(html).not.toContain("放大预览：行程报告.md");
  });

  it("does not offer a truncated preview as the full source", async () => {
    const original = "# 记录" + "a".repeat(262145) + "尾段";
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(original));
    await dom.mount(<MessageContent item={{ id: 2, role: "assistant", text: "", attachments: [asset] }} />);
    expect(dom.document!.body.textContent).not.toContain("尾段");
    expect(fetch).toHaveBeenCalledTimes(1);
    await dom.click("复制原文：行程.md");
    expect(dom.clipboardWrites).toEqual([original]);
  });

  it("keeps marked examples inside a delivered document as code and never calls an upload API", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
    const code = "# 教程\n\n```md\n**示例**\n```";
    await dom.mount(<MessageContent bubbleMode item={{ id: 3, role: "assistant", text: "",
      parts: [{ partId: "p", type: "code", code, language: "md", fileName: "教程.md" }] }} />);
    expect(dom.document!.querySelectorAll(".kulo-chat-artifact")).toHaveLength(1);
    expect(dom.document!.querySelector("h1")?.textContent).toBe("教程");
    expect(dom.document!.querySelector(".kulo-chat-code")).toBeTruthy();
    await dom.click("复制原文：教程.md");
    expect(dom.clipboardWrites).toEqual([code]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
