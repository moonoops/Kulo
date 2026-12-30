import { act, useLayoutEffect } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HTML_ARTIFACT_CSP, htmlArtifactDocument, isHtmlArtifact, type ChatAttachment, type TopicSummary } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { UserAttachmentList } from "../../kulo-composer";
import { MAX_OFFICE_PREVIEW_BYTES } from "./file-actions";
import { FileMessage } from "./asset-preview";
import { fileIconType } from "./file-icon";
import { MessageContent } from "./connected-message-content";
import { getFrozenTargetUnavailableReason, PreviewCommandProvider } from "./modal-footer-composer";

vi.mock("./pdf-preview", () => ({ default: () => null }));

const O = "application/vnd.openxmlformats-officedocument.";
const OCT = "application/octet-stream";
const html: ChatAttachment = { id: "f1", name: "报告.html", kind: "file", mimeType: "text/html", size: 1024, url: "/api/uploads/f1" };
const mk = (p: Partial<ChatAttachment>): ChatAttachment => ({ ...html, ...p });
const pdf = mk({ id: "p1", name: "复盘.pdf", mimeType: "application/pdf", size: 4096, url: "/api/uploads/p1" });
const msg = (role: "assistant" | "user", attachments: ChatAttachment[]) =>
  render(<MessageContent item={{ id: 1, role, text: "ok", attachments }} />);
const has = (s: string, ...parts: string[]) => parts.forEach((p) => expect(s).toContain(p));
const lacks = (s: string, ...parts: string[]) => parts.forEach((p) => expect(s).not.toContain(p));

describe("message artifacts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("recognizes file categories with or without preview metadata", () => {
    const types = ["合同.PDF", "方案.doc", "表格.csv", "汇报.pptx", "材料.tar.gz", "原型.HTML",
      "说明.md", "截图.heic", "剪辑.mov", "录音.m4a", "日志.txt", "无后缀", "未知.bin"];
    expect(types.map(name => fileIconType({ name, kind: "file" }))).toEqual([
      "pdf", "document", "spreadsheet", "presentation", "archive", "code",
      "markdown", "image", "video", "audio", "text", "file", "file",
    ]);
    expect(fileIconType({ name: "录音.webm", kind: "audio" })).toBe("audio");
    expect(fileIconType({ name: "报告", kind: "file", mimeType: "application/pdf" })).toBe("pdf");
  });

  it("renders HTML/Office/binary controls, desktop actions, oversized fallback, and CSP", () => {
    has(render(<FileMessage asset={html} />), "card--secondary", 'data-kind="html"', "放大预览：报告.html",
      "在浏览器打开：报告.html", "另存为：报告.html");
    for (const [name, mimeType] of [["包.zip", "application/zip"], ["旧.doc", OCT]] as const) {
      const bin = render(<FileMessage asset={mk({ name, mimeType })} />);
      has(bin, `另存为：${name}`);
      lacks(bin, "放大", "下载", "展开阅读", "此文件暂不支持内嵌预览", "kulo-artifact-inline-stage");
    }
    expect(msg("assistant", [html, mk({ id: "s2", name: "二.html" })]).match(/class="kulo-artifact-inline-stage"/g)).toHaveLength(2);
    const uZip = msg("user", [mk({ id: "z1", name: "包.zip", mimeType: "application/zip" })]);
    has(uZip, "另存为：包.zip");
    lacks(uZip, "此文件暂不支持内嵌预览");
    has(render(<UserAttachmentList attachments={[mk({ id: "p2", name: "手册.pdf", mimeType: "application/pdf" })]} />),
      "预览文件：手册.pdf");
    has(render(<FileMessage asset={html} defaultExpanded={false} />), 'class="kulo-artifact-inline-stage" hidden=""',
      "放大预览：报告.html");

    vi.stubGlobal("window", { kuloDesktop: { openFile: vi.fn(), revealFile: vi.fn(), saveFile: vi.fn() } });
    has(render(<FileMessage asset={mk({ name: "方案.zip", mimeType: "application/zip" })} />), "在默认应用打开：方案.zip", "在 Finder 中显示：方案.zip", "另存为：方案.zip");
    has(render(<FileMessage asset={mk({ name: "方案.pptx", mimeType: OCT })} />), 'data-kind="pptx"', "放大预览：方案.pptx");
    const deskH = render(<FileMessage asset={html} />);
    has(deskH, "在默认应用打开：报告.html");
    lacks(deskH, 'aria-label="在浏览器打开：报告.html"');
    const huge = render(<FileMessage asset={mk({ name: "大图.pptx", mimeType: OCT, size: MAX_OFFICE_PREVIEW_BYTES + 1024 })} />);
    has(huge, 'data-compact="true"', "在默认应用打开：大图.pptx", "另存为：大图.pptx");
    lacks(huge, "kulo-artifact-inline-stage");

    expect([isHtmlArtifact(mk({ name: "INDEX.HTM", mimeType: "text/html; charset=utf-8" })),
      isHtmlArtifact(mk({ mimeType: "image/svg+xml" })), isHtmlArtifact(mk({ name: "report.txt" }))]).toEqual([true, false, false]);
    has(HTML_ARTIFACT_CSP, "sandbox allow-scripts allow-forms", "connect-src 'none'");
    expect(HTML_ARTIFACT_CSP).not.toMatch(/allow-same-origin|allow-popups|unsafe-eval/);
    has(htmlArtifactDocument("<html><body>ok</body></html>"), "scrollbar-width:thin");
  });

  it.each([
    ["报告.html", "text/html", "html", "code"], ["报告.pdf", "application/pdf", "pdf", "pdf"],
    ["说明.md", "text/markdown", "markdown", "markdown"], ["记录.txt", "text/plain", "text", "text"],
    ["风景.svg", "image/svg+xml", "svg", "image"], ["数据.csv", "text/csv", "csv", "spreadsheet"],
    ["报表.xlsx", `${O}spreadsheetml.sheet`, "xlsx", "spreadsheet"],
    ["汇报.pptx", `${O}presentationml.presentation`, "pptx", "presentation"],
    ["纪要.docx", `${O}wordprocessingml.document`, "docx", "document"],
  ])("renders %s inline for the assistant and compact for the user without nested buttons", (name, mimeType, kind, icon) => {
    const asset = mk({ id: `a-${kind}`, name, mimeType });
    const aM = msg("assistant", [asset]);
    has(aM, `data-kind="${kind}"`, `data-file-type="${icon}"`, `放大预览：${name}`, `另存为：${name}`);
    lacks(aM, "下载", "展开阅读", 'data-compact="true"', 'class="kulo-artifact-inline-stage" hidden=""');
    const uM = msg("user", [asset]);
    has(uM, 'data-compact="true"', `data-file-type="${icon}"`, 'class="kulo-artifact-inline-stage" hidden=""', `预览文件：${name}`);
    lacks(uM, `展开阅读：${name}`);
    for (const btn of uM.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(btn.match(/<button\b/g)).toHaveLength(1);
  });
});

describe("FileMessage Modal.Footer quick-instruction composer", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(() => dom.cleanup());
  afterAll(() => dom.teardown());

  const setText = async (val: string) => {
    const el = dom.document!.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window!.HTMLTextAreaElement.prototype, "value")!.set!.call(el, val);
      el.dispatchEvent(new dom.window!.Event("input", { bubbles: true }));
    });
  };
  const open = async () => {
    await dom.press(dom.named("放大预览：复盘.pdf"));
    await dom.press(dom.named("发指令…"));
  };

  it("locates only the requested message when a shared attachment is loaded with a new history window", async () => {
    function Window() {
      useLayoutEffect(() => {
        dom.window!.dispatchEvent(new dom.window!.CustomEvent("kulo:reveal-file", { detail: { assetId: pdf.id, messageId: 42 } }));
      }, []);
      return <>{[41, 42].map((id) => (
        <div key={id} data-message-id={id}><FileMessage asset={pdf} compact defaultExpanded={false} /></div>
      ))}</>;
    }
    await dom.mount(<Window />);
    const files = dom.document!.querySelectorAll<HTMLElement>("[data-asset-id]");
    expect(Array.from(files, (f) => f.dataset.compact)).toEqual(["true", undefined]);
  });

  it("freezes topic snapshot across switches, handles Escape, and preserves draft on archive", async () => {
    const onSend = vi.fn(async () => {});
    const mountAt = (topicId: string, conversationId: number) => dom.mount(
      <PreviewCommandProvider value={{ topicId, conversationId, connected: true,
        onSendToTopic: onSend }}><FileMessage asset={pdf} /></PreviewCommandProvider>,
    );
    await mountAt("topic-a", 101);
    await dom.press(dom.named("放大预览：复盘.pdf"));
    await mountAt("topic-b", 202);
    await dom.press(dom.named("发指令…"));
    await setText("提炼风险点");
    await dom.press(dom.named("发送"));
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ targetKind: "file", topicId: "topic-a", conversationId: 101,
      fileLabel: "复盘.pdf" }, "提炼风险点");

    await dom.cleanup();
    await dom.mount(<FileMessage asset={pdf} topicId="topic-a" conversationId={101} onSendToTopic={vi.fn(async () => {})} />);
    await open();
    const esc = Object.assign(new dom.window!.Event("keydown", { bubbles: true, cancelable: true }),
      { key: "Escape", keyCode: 27 });
    await act(async () => {
      dom.document!.dispatchEvent(esc);
    });
    expect([esc.defaultPrevented, dom.document!.querySelector("textarea"),
      Boolean(dom.document!.querySelector(".kulo-artifact-large-stage"))]).toEqual([true, null, true]);

    await dom.cleanup();
    const onSend2 = vi.fn(async () => {});
    let topics: TopicSummary[] = [{ id: "topic-a", title: "A", conversationId: 101, createdAt: 1, updatedAt: 1 }];
    const mountArchived = () => dom.mount(
      <FileMessage asset={pdf} topicId="topic-a" conversationId={101} connected onSendToTopic={onSend2} getUnavailableReason={(t) =>
        getFrozenTargetUnavailableReason(t, { connected: true, topics })} />,
    );
    await mountArchived();
    await open();
    await setText("保留草稿");
    topics = [{ id: "topic-a", title: "A", conversationId: 101, archived: true, createdAt: 1, updatedAt: 2 }];
    await mountArchived();
    await dom.press(dom.named("发送"));
    expect([onSend2.mock.calls.length, (dom.document!.querySelector("textarea") as HTMLTextAreaElement).value,
      dom.document!.querySelector('[role="alert"]')?.textContent?.includes("归档")]).toEqual([0, "保留草稿", true]);
  });
});
