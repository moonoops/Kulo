import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import type { ToolActionMeta as TM } from "@kulo/protocol";
import { setLanguage } from "../../kulo-i18n";
import { resolveLiveWaitStatus as waitSt, resolveToolActionLabel as toolLbl } from "./live-status";
import { ChatToolStepList, groupChatToolSteps as group, isFoldableReadStep, type ChatToolCallItem as TI } from "./conversation-message-row";

type S = TM["status"];
const [Z, E, LK, RG, WF, WS, BR, R, O] = ["zh-CN", "en", "kulo_lark_bridge", "read_group", "web_fetch", "web_search", "kulo_browser", "running", "ok"] as const;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const step = (id: string, name: string, actionMeta?: TM): TI => ({
  id, name, argsSummary: "{}", ...(actionMeta ? { actionMeta } : {}),
});
const m = (id: string, name: string, category: TM["category"], labelKey = name, targetLabel?: string, x: Partial<TM> = {}) =>
  step(id, name, { category, labelKey, status: O, ...(targetLabel ? { targetLabel } : {}), ...x });
const rd = (id: string, name: string, target?: string, status: S = O, errorBrief?: string) =>
  m(id, name, "read", name, target, { status, errorBrief });
const list = (toolCalls: TI[], language?: "zh-CN" | "en", exp?: string[]) =>
  ssr(<ChatToolStepList toolCalls={toolCalls} language={language} defaultExpandedGroupIds={exp} />);
const ids = (segs: ReturnType<typeof group>) => segs.map((s) => [s.kind, s.id]);
const [rg, st] = [(id: string) => [RG, `read-group:${id}`], (id: string) => ["step", id]];
const has = (h: string, ...xs: string[]) => xs.forEach((s) => expect(h).toContain(s));
const confirm = (id: string) => m(id, LK, "confirm", "lark_propose_reply", undefined, { status: "awaiting_confirm" });
afterEach(() => setLanguage(Z));

it("folds reads, expands 1:1, keeps non-foldable separate", () => {
  const c = [rd("c1", WS, "Kulo"), rd("c2", WF, "docs.t"), rd("c3", "read", "README.md")];
  const segs = group(c);
  eq(
    [segs.length, segs[0]?.kind, segs[0]?.id, segs[0]?.kind === RG ? segs[0].steps.map((s) => s.id) : []],
    [1, RG, "read-group:c1", ["c1", "c2", "c3"]],
  );
  has(list(c, Z), "已查阅 3 项资料", 'aria-expanded="false"', 'data-call-id="c1"', 'data-call-id="c2"', 'data-call-id="c3"');
  has(list(c, Z, ["read-group:c1"]), 'aria-expanded="true"', "搜索网页", "读取网页", "读取文件", "docs.t", "README.md");

  const mix = [
    rd("r1", "read", "a.ts"), rd("r2", WF, "e.t"),
    m("w1", "bash", "write"), m("w2", "edit", "write", "edit", "a.ts"), confirm("k1"),
    rd("e1", WF, "bad.t", "error", "HTTP 503"),
    m("r3", LK, "read", "lark_read_chat", "work"), m("r4", BR, "read", "browser_observe"),
    m("o1", "kulo_host_action", "other", "kulo_host_action_inspect"), step("u1", "legacy_tool"),
  ];
  for (const i of [2, 4, 5, 8, 9]) expect(isFoldableReadStep(mix[i]!)).toBe(false);
  eq(ids(group(mix)), [rg("r1"), st("w1"), st("w2"), st("k1"), st("e1"), rg("r3"), st("o1"), st("u1")]);
  has(list(mix, Z), "已查阅 2 项资料", "执行命令", "编辑文件", "草拟飞书回复", "待确认", "失败", "HTTP 503", "诊断本机状态");
});

it("bilingual live/history and flicker-free parallel/errored reads", () => {
  const samples = [
    rd("1", WS, "Kulo"), m("2", LK, "read", "lark_read_chat", "work"),
    m("3", BR, "write", "browser_interact", "e.t"), m("4", "bash", "write", "bash", undefined, { status: "error", errorBrief: "Exit 1" }),
  ];
  for (const language of [Z, E] as const) {
    for (const { name, actionMeta } of samples) {
      const live = { busy: true, activeTools: [{ callId: "l", name, actionMeta: { ...actionMeta!, status: R } }], queuedCount: 0 };
      expect(waitSt(live, { showProcess: false, language }).label)
        .toBe(`${toolLbl({ name, actionMeta, running: true, language })}…`);
    }
  }
  const bi = [rd("c1", "read", "a.ts"), m("c2", "kulo_memory_recall", "read", "memory_recall"), confirm("c3")];
  setLanguage(E);
  has(list(bi), "Checked 2 sources", "Drafted Feishu reply", "Awaiting confirmation");
  setLanguage(Z);
  has(list(bi), "已查阅 2 项资料", "草拟飞书回复", "待确认");

  const trio = (s1: S, s2: S, s3: S, err?: string) => [
    rd("c1", WS, undefined, s1), rd("c2", WF, undefined, s2, err), rd("c3", "read", undefined, s3),
  ];
  const grp = (cs: TI[], a: string[] = []) => group(cs, { activeToolIds: new Set(a), liveBusy: true });
  const flat = ["c1", "c2", "c3"].map(st);
  const frames: Array<[S[], string[]]> = [
    [[R, R, R], ["c1", "c2", "c3"]],
    [[R, R, O], ["c1", "c2"]],
    [[R, O, O], ["c1"]],
  ];
  for (const [[s1, s2, s3], a] of frames) eq(ids(grp(trio(s1, s2, s3), a)), flat);
  const settled = grp(trio(O, O, O));
  eq([ids(settled), settled[0]?.kind === RG ? settled[0].steps.map((s) => s.id) : []], [[rg("c1")], ["c1", "c2", "c3"]]);
  eq(ids(grp(trio(O, "error", O, "Timeout"))), flat);
});
