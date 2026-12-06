import { isValidElement, type ComponentProps as CP } from "react";
import { Button, ListBox, SearchField as SF } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationSearchPage } from "@kulo/protocol";
import { findElements as els, renderWithHooks as renderH, resetReactHarness as resetH } from "../../../test/helpers/react-harness";
import { kuloRest } from "../../kulo-api";
import { ConversationSearchDialog as Dlg } from "./conversation-library";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const nc = (f: ReturnType<typeof vi.fn>) => f.mock.calls.length;
const page: ConversationSearchPage = {
  items: [{ topicId: "a", topicTitle: "照明", kind: "message", messageId: 12, excerpt: "灯光" }, { topicId: "b", topicTitle: "卧室", kind: "topic", excerpt: "灯光" }],
};
const kev = (o: { key?: string; keyCode?: number; isComposing?: boolean } = {}) => ({
  key: o.key ?? "Enter", keyCode: o.keyCode ?? 13, nativeEvent: { isComposing: !!o.isComposing }, preventDefault: vi.fn(),
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  resetH();
});
afterEach(() => {
  resetH();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function mount(q = "灯光", pending = false, scope: "all" | "current" = "all") {
  resetH();
  const [oc, nav] = [vi.fn(), vi.fn()];
  vi.spyOn(kuloRest, "searchConversations").mockImplementation(() => (pending ? new Promise(() => {}) : Promise.resolve(page)));
  const ren = () => renderH(() => Dlg({ isOpen: true, onOpenChange: oc, topicId: "root", initialScope: scope, onNavigate: nav }));
  let t = ren();
  if (q) {
    els<CP<typeof SF>>(t, SF)[0]!.props.onChange?.(q);
    ren();
    await vi.advanceTimersByTimeAsync(250);
    t = ren();
  }
  const bs = els<CP<typeof Button>>(t, Button);
  const scopes = ["全部对话", "当前对话"].map((l) => {
    const p = bs.find((x) => x.props.children === l)!.props;
    return [p["aria-pressed"], p.variant];
  });
  return { input: els<CP<typeof SF.Input>>(t, SF.Input)[0]!, list: els<CP<typeof ListBox>>(t, ListBox)[0], scopes, oc, nav };
}

it("Enter, IME/loading/empty guards, ArrowDown, scopes", async () => {
  const r = await mount();
  const kd = (ev: unknown) => r.input.props.onKeyDown?.(ev as never);
  for (const ev of [kev({ isComposing: true }), kev({ keyCode: 229 })]) kd(ev);
  r.input.props.onCompositionStart?.({} as never);
  kd(kev());
  r.input.props.onCompositionEnd?.({} as never);
  expect(r.nav).not.toHaveBeenCalled();
  const enter = kev();
  kd(enter);
  eq([nc(enter.preventDefault), r.oc.mock.calls, r.nav.mock.calls], [1, [[false]], [[{ topicId: "a", messageId: 12 }]]]);
  const opt = { focus: vi.fn() };
  const ref = (r.list?.props as unknown as { ref?: { current: unknown } })?.ref;
  if (ref) ref.current = { querySelector: (s: string) => (s === '[role="option"]' ? opt : null) };
  const down = kev({ key: "ArrowDown", keyCode: 40 });
  kd(down);
  eq([nc(down.preventDefault), nc(opt.focus), r.scopes], [1, 1, [[true, "secondary"], [false, "ghost"]]]);
  const ld = await mount("灯光", true);
  ld.input.props.onKeyDown?.(kev() as never);
  const em = await mount("", false, "current");
  em.input.props.onKeyDown?.(kev() as never);
  eq([nc(ld.nav), em.list, nc(em.nav), em.scopes], [0, undefined, 0, [[false, "ghost"], [true, "secondary"]]]);
});
