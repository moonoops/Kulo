import { isValidElement, type ComponentProps as CP } from "react";
import { Button, toast } from "@heroui/react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { findElements as els, renderWithHooks as renderH, requireButtonByLabel as reqBtn, resetReactHarness as resetH } from "../../../test/helpers/react-harness";
import { describeLocalizedKuloError as dErr } from "../../kulo-error";
import { setLanguage as setLang } from "../../kulo-i18n";
import { KuloTurnErrorCard as Card } from "./conversation-scene";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
afterEach(() => {
  resetH();
  setLang("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const base = () => ({ modelId: "gemini-4-neon", retrying: false, onRetry: vi.fn(), onOpenModelSettings: vi.fn(), onDismiss: vi.fn() });

it.each([
  ["zh-CN" as const, "复制", "复制失败，请选择文字复制", { reason: "model_error", detail: "502" }, { clipboard: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) } }],
  ["en" as const, "Copy", "Copy failed. Select the text to copy it.", { reason: "main_brain_offline", detail: "Offline.", rawMessage: "ECONNREFUSED" }, {}],
])("danger toast on clipboard failure (%s)", async (lang, label, msg, err, nav) => {
  setLang(lang);
  const danger = vi.spyOn(toast, "danger").mockImplementation(() => "t");
  vi.stubGlobal("navigator", nav);
  const tree = renderH(() => Card({ ...base(), descriptor: dErr(err) }));
  const btn = reqBtn(tree, new RegExp(label), Button) as ReturnType<typeof els<CP<typeof Button>>>[number];
  btn.props.onPress?.({} as never);
  await Promise.resolve();
  await Promise.resolve();
  expect(danger).toHaveBeenCalledWith(msg);
});

it.each([["main_brain_quota", "额度用完。", true], ["main_brain_isolation", "安全隔离未通过。", false]])(
  "ACP recovery actions for %s",
  (reason, detail, hasRetry) => {
    const html = ssr(<Card {...base()} descriptor={dErr({ reason, detail })} />);
    expect([html.includes(">重试<"), html.includes("前往模型设置"), html.includes("查看原始诊断信息")]).toEqual([hasRetry, true, false]);
  },
);
