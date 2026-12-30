import { runInNewContext } from "node:vm";
import { htmlArtifactDocument, type ChatAttachment } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { FileMessage } from "./asset-preview";
import { previewDocumentHeight } from "./file-reading";
import { delimitedSheet, MAX_XLSX_COLS, MAX_XLSX_ROWS } from "./table-preview";

it("previews bounded CSV and TSV grids, including literal formulas, quotes, newlines and empty fields", () => {
  const csv = delimitedSheet('\uFEFFa,b,c\r\n"one,two","x""y\nz",\r\n=2+2,4,5\n', ",", "test.csv");
  expect(csv.rows.map(row => row.map(cell => cell?.text))).toEqual([
    ["a", "b", "c"], ["one,two", 'x"y\nz', ""], ["=2+2", "4", "5"],
  ]);
  expect(csv.rows[2]![0]?.kind).toBe("text");
  expect(delimitedSheet("", ",", "").rows).toHaveLength(0);
  const tsv = delimitedSheet(("x\t".repeat(MAX_XLSX_COLS) + "y\n").repeat(MAX_XLSX_ROWS + 1), "\t", "wide.tsv");
  expect(tsv).toMatchObject({ totalRows: MAX_XLSX_ROWS + 1, totalCols: MAX_XLSX_COLS + 1, truncatedRows: true, truncatedCols: true });
  expect(tsv.rows).toHaveLength(MAX_XLSX_ROWS);
  expect(tsv.rows[0]).toHaveLength(MAX_XLSX_COLS);
});

it("accepts bounded HTML sizes only from this sandboxed preview", () => {
  const source = {} as Window;
  const frame = { contentWindow: source } as HTMLIFrameElement;
  const receive = (height: unknown, overrides = {}) => previewDocumentHeight({
    source, origin: "null", data: { type: "kulo:artifact-height", height }, ...overrides,
  } as MessageEvent, frame);
  expect([receive(17), receive(258), receive(999999)]).toEqual([40, 258, 4096]);
  for (const height of [NaN, Infinity, -1, 1.5, "123"]) expect(receive(height)).toBeUndefined();
  for (const bad of [{ origin: "https://example.com" }, { source: {} }, { data: { type: "resize", height: 120 } }]) {
    expect(receive(120, bad)).toBeUndefined();
  }
});

it("lets a label toggle a hidden checkbox without scrolling to it or overriding visible input behavior", () => {
  const script = htmlArtifactDocument("").match(/<script data-kulo-layout>([\s\S]*?)<\/script>/)![1]!;
  const focus = vi.fn();
  const opacity = { opacity: "0" };
  class Input {
    type = "checkbox";
    getBoundingClientRect() { return { width: 15, height: 15 }; }
    focus = focus;
  }
  const input = new Input();
  class Target { closest() { return { control: input }; } }
  const doc = new EventTarget();
  const top = {};
  runInNewContext(script, { window: Object.assign(top, { parent: top }), document: doc,
    Element: Target, HTMLInputElement: Input, getComputedStyle: () => opacity });
  const click = () => {
    const event = new Event("click", { cancelable: true });
    Object.defineProperty(event, "target", { value: new Target() });
    expect(doc.dispatchEvent(event)).toBe(true);
  };
  click();
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  opacity.opacity = "1";
  click();
  expect(focus).toHaveBeenCalledOnce();
});

describe("inline file controls", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => { delete window.kuloDesktop; await dom.cleanup(); });
  afterAll(() => dom.teardown());

  it("keeps the extension, opens with the OS, reveals the same attachment and saves the original", async () => {
    const asset: ChatAttachment = { id: "doc", name: "A".repeat(150) + ".tar.gz", kind: "file", size: 2048,
      mimeType: "application/gzip", url: "/api/uploads/doc" };
    const openFile = vi.fn(), revealFile = vi.fn(), saveFile = vi.fn();
    window.kuloDesktop = { openFile, revealFile, saveFile };
    await dom.mount(<FileMessage asset={asset} />);
    expect(dom.q(".kulo-file-extension").textContent).toBe(".tar.gz");
    expect(dom.q(".kulo-file-name").getAttribute("title")).toBe(asset.name);
    expect(dom.q(".kulo-file-size").textContent).toBe("2.0 KB");
    expect(dom.document!.querySelectorAll("button")).toHaveLength(3);
    await dom.click("在默认应用打开：" + asset.name);
    await dom.click("在 Finder 中显示：" + asset.name);
    await dom.click("另存为：" + asset.name);
    expect(openFile).toHaveBeenCalledExactlyOnceWith("doc", "default");
    expect(revealFile).toHaveBeenCalledExactlyOnceWith("doc");
    expect(saveFile).toHaveBeenCalledExactlyOnceWith("doc");
  });
});
