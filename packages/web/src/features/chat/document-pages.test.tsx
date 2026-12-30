import { act, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { DocumentPages } from "./document-pages";
import DocxPreview from "./docx-preview";
import * as archive from "./office-archive";
import { pdfPaperClip } from "./pdf-preview";

function Reader({ total = 3 }: { total?: number }) {
  const [page, setPage] = useState(1);
  return (
    <DocumentPages kind="pptx" label="Slides" page={page} total={total} onPage={setPage}>
      <article>Slide {page}</article>
    </DocumentPages>
  );
}

describe("paged chat documents", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => {
    vi.restoreAllMocks();
    await dom.cleanup();
  });
  afterAll(() => dom.teardown());
  const viewport = () => dom.q(".kulo-document-scroll");
  const send = async (type: string, props: Record<string, unknown>) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries(props)) Object.defineProperty(e, key, { value });
    await act(async () => { viewport().dispatchEvent(e); });
    return e.defaultPrevented;
  };
  const wheel = (t: number, y: number, x = 0) => send("wheel", { deltaY: y, deltaX: x, deltaMode: 0, timeStamp: t });

  it("does not add a footer or intercept wheel events for one slide", async () => {
    await dom.mount(<Reader total={1} />);
    expect(dom.qa(".kulo-document-pager")).toHaveLength(0);
    expect(await wheel(1, 50)).toBe(false);
  });

  it("keeps the buttons below the page and scopes arrows to the reader", async () => {
    await dom.mount(<Reader />);
    expect(viewport().nextElementSibling?.classList.contains("kulo-document-pager")).toBe(true);
    expect(dom.named("上一页").hasAttribute("disabled")).toBe(true);
    await dom.click("下一页");
    expect(viewport().textContent).toBe("Slide 2");
    expect(await send("keydown", { key: "ArrowRight", metaKey: true })).toBe(false);
    expect(await send("keydown", { key: "ArrowRight" })).toBe(true);
    expect(dom.named("下一页").hasAttribute("disabled")).toBe(true);
    expect(viewport().dataset.turn).toBe("forward");
    expect(await send("keydown", { key: "ArrowLeft" })).toBe(true);
    expect(viewport().dataset.turn).toBe("back");
    expect(viewport().textContent).toBe("Slide 2");
  });

  it("scrolls within a page first, consumes one gesture per turn, and releases at the ends", async () => {
    await dom.mount(<Reader />);
    const el = viewport();
    Object.assign(el, { clientHeight: 100, scrollHeight: 200, clientWidth: 300, scrollWidth: 300 });
    expect(await wheel(1, -60)).toBe(false);
    expect(await wheel(200, 60)).toBe(false);
    el.scrollTop = 100;
    expect(await wheel(400, 12)).toBe(true);
    expect(viewport().textContent).toBe("Slide 1");
    expect(await wheel(450, 25)).toBe(true);
    expect(el.scrollTop).toBe(0);
    expect(await wheel(480, 50)).toBe(true);
    expect(el.textContent).toBe("Slide 2");
    expect(await send("wheel", { deltaX: 80, deltaY: 0, ctrlKey: true })).toBe(false);
    expect(await wheel(900, 0, 80)).toBe(true);
    expect(el.textContent).toBe("Slide 3");
    expect(await wheel(940, 0, 80)).toBe(false);
    expect(await wheel(1600, -50)).toBe(true);
    expect(el.textContent).toBe("Slide 2");
  });

  const mountDocx = async (body: string) => {
    const xml = `<document><body>${body}</body></document>`;
    const ar = {
      requireXml: async () => new dom.window!.DOMParser().parseFromString(xml, "application/xml"),
      readXml: async () => undefined,
    } as unknown as archive.OfficeArchive;
    vi.spyOn(archive, "fetchOfficeArchive").mockResolvedValue(ar);
    await dom.mount(<DocxPreview asset={{ id: "one", kind: "file", mimeType: "application/octet-stream", url: "/api/uploads/one", name: "test.docx", size: 123 }} />);
  };

  it("honors explicit DOCX breaks in runs and before paragraphs without empty edge pages", async () => {
    await mountDocx('<p><r><br type="page"/><t>One</t><br type="page"/><t>Two</t></r></p>' +
      '<p><pPr><pageBreakBefore/></pPr><r><t>Three</t><br/><t>more</t><br type="page"/></r></p>');
    expect(dom.q("[data-paged] .kulo-docx-paper").textContent).toBe("One");
    await dom.click("下一页");
    expect(viewport().textContent).toBe("Two");
    await dom.click("下一页");
    expect(viewport().textContent).toBe("Threemore");
    expect(viewport().querySelector("br")).toBeTruthy();
    expect(dom.named("下一页").hasAttribute("disabled")).toBe(true);
  });

  it("leaves unpaginated DOCX in the natural height reader", async () => {
    await mountDocx('<p><r><t>First</t><br/><t>Second</t></r></p>');
    expect(dom.q(".kulo-docx-paper").textContent).toBe("FirstSecond");
    expect(dom.qa("[data-paged], .kulo-document-pager")).toHaveLength(0);
  });

  it("leaves PDF illustrations in color but still darkens full-page scans", () => {
    expect(pdfPaperClip([0, 0, 0, 1, 1, 0])).toBeUndefined();
    expect(pdfPaperClip([0, 0, 0, 0.5, 1, 0])).toContain("0% 0%,0% 50%,100% 50%,100% 0%");
    expect(pdfPaperClip([0, 0, 0, NaN, 1, 0])).toBeUndefined();
  });
});
