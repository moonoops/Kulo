import fs from "node:fs";
import path from "node:path";
import { isValidElement, type ComponentProps as CP, type ReactNode } from "react";
import { Modal } from "@heroui/react";
import { afterEach, expect, it, vi } from "vitest";
import { findElements as els, renderWithHooks as renderH, resetReactHarness as resetH } from "../../../test/helpers/react-harness";
import { setLanguage as setLang } from "../../kulo-i18n";
import { CodeBlock } from "./code-block";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return { ...mockReactModule(await orig<typeof import("react")>()), memo: (c: unknown) => c };
});
vi.mock("./message-actions", () => ({ useMessageReply: () => undefined }));
vi.mock("./use-content-motion", () => ({ useContentResize: () => () => {} }));
afterEach(() => {
  resetH();
  setLang("zh-CN");
});

const K = "kulo-chat-code-";
const renderCode = (code: string, language = "ts") => {
  resetH();
  return renderH(() => (CodeBlock as unknown as (p: { code: string; language?: string }) => ReactNode)({ code, language }));
};

it.each([["zh-CN" as const, "关闭完整代码"], ["en" as const, "Close full code"]])("Modal.CloseTrigger in Modal.Header (%s)", (lang, label) => {
  setLang(lang);
  const dlg = els<CP<typeof Modal.Dialog>>(renderCode("const x = 1;"), Modal.Dialog)[0]!;
  const hdr = els<CP<typeof Modal.Header>>(dlg, Modal.Header)[0]!;
  const hc = els<CP<typeof Modal.CloseTrigger>>(hdr, Modal.CloseTrigger);
  expect([els(dlg, Modal.CloseTrigger).length, hc.length, hc[0]?.props["aria-label"]]).toEqual([1, 1, label]);
});

it("clips long code blocks and enforces toolbar CSS", () => {
  const body = (code: string) => els<{ className?: string; "data-collapsed"?: boolean }>(renderCode(code, "typescript"), "div").find((n) => n.props.className === `${K}body`);
  expect(body("const a = 1;\nconst b = 2;")?.props["data-collapsed"]).toBeUndefined();
  expect(body(Array.from({ length: 23 }, (_, i) => `const l_${i + 1} = 'x';`).join("\n"))?.props["data-collapsed"]).toBe(true);
  const css = fs.readFileSync(path.resolve(import.meta.dirname, "chat-content.css"), "utf8");
  expect(css).toContain(`.${K}pre[data-collapsed] { max-height: calc(18lh + 12px); overflow-y: hidden; }`);
  expect(css).not.toContain("29.7em");
  expect(css).toContain(`.${K}body[data-collapsed]::after`);
  expect(css).toMatch(/\.kulo-chat-code-toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
  expect(css).toMatch(/\.kulo-chat-code-language\s*\{[^}]*flex:\s*1 1 7\.5rem/);
});
