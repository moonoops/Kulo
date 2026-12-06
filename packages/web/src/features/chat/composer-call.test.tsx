import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { KuloComposer, type DraftAttachment as Att } from "../../kulo-composer";
import { KULO_ICONS as IC } from "../../kulo-icons";
import type { ActiveVoiceCall } from "../voice/use-voice-call";
import * as voiceCtx from "../voice/voice-context";
afterEach(() => vi.restoreAllMocks());
const [CALL, SEND, DIS, CTRL, PRI, RET, VC] = ["kulo-composer-call", 'aria-label="发送"', "disabled", "kulo-composer-control", "button--primary", "返回通话", "语音通话"];
const noop = () => {};
const btn = (h: string, l: string) => h.match(new RegExp(`<button\\b[^>]*aria-label="${l}"[^>]*>`))?.[0] ?? "";
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
const DEF = {
  act: false, cs: "listening" as ActiveVoiceCall["state"], mut: false, rec: false, con: true,
  ld: false, cfg: true, nm: false, wt: true, tx: "", av: true, bsy: false, att: [] as Att[],
};
type O = Partial<typeof DEF>;
function ren(over: O = {}) {
  const o = { ...DEF, ...over };
  vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({
    recordingActive: o.rec, loading: o.ld, snapshot: { call: { enabled: o.cfg, hasCredential: o.cfg } },
    call: { active: o.act, call: o.act ? { state: o.cs, muted: o.mut } : null },
  } as voiceCtx.VoiceWorkspace);
  return ssr(<KuloComposer
    draftText={o.tx} onDraftTextChange={noop} attachments={o.att} onEnqueueFiles={noop} onRemoveAttachment={noop} onSubmit={noop}
    onTranscribeVoice={async () => ""} connected={o.con} placeholder="输入" allowVoice={o.av} busy={o.bsy} onAbort={noop}
    voiceCallTarget={o.wt ? { topicId: "d", title: "t", projectId: "k" } : undefined} onOpenCall={noop} onConfigureVoice={noop}
    onConfigure={o.nm ? noop : undefined} />);
}
it("switches composer and call actions", () => {
  const up: Att = { localId: "u", status: "uploading", name: "a.pdf", size: 9, kind: "file", mimeType: "application/pdf" };
  type C = [O, string[], string[], Array<[string, string[], string[]]>];
  const A = { act: true };
  const cases: C[] = [
    [{}, ['data-composer-action="call"'], [SEND], [[VC, [CTRL], [DIS]], ["语音输入", [], [DIS]]]],
    [{ tx: "草稿" }, ["草稿</textarea>"], [CALL], [["发送", [], [DIS]]]],
    [{ bsy: true, ...A }, [], [SEND, CALL], [["停止生成", [PRI], [DIS]]]],
    [{ tx: "下条", bsy: true, ...A }, ["下条</textarea>"], [CALL], [["停止生成", [CTRL], [DIS]], ["发送", [PRI], [DIS]]]],
    [{ att: [up] }, [], [CALL], [["发送", [DIS], []]]],
    [{ av: false }, [], [CALL], [["发送", [DIS], []]]],
    [{ nm: true }, ["连接模型"], [CALL, SEND], []],
    [{ wt: false }, [], [CALL], []],
    [{ cfg: false }, [], [], [["设置语音通话", [], [DIS]]]],
    [{ ...A, con: false, ld: true }, [], [], [[RET, [], [DIS]], ["语音输入", [DIS], []]]],
    [{ ...A, mut: true }, ["badge--warning"], ['aria-label="挂断通话"'], [[`${RET}（已静音）`, [], [DIS]]]],
    ...(["listening", "speaking", "working"] as const).map((cs): C => [{ ...A, cs }, [IC.phone, "badge--success"], [IC.waveform], [[RET, [], [DIS]]]]),
    ...(["connecting", "reconnecting"] as const).map((cs): C => [{ ...A, cs }, ["spinner"], [IC.waveform, "badge--success"], []]),
    ...([{ con: false }, { ld: true }, { rec: true }]).map((s): C => [s, [], [], [[VC, [DIS], []]]]),
  ];
  for (const [o, ys, ns, bs] of cases) {
    const h = ren(o);
    has(h, ys, ns);
    for (const [l, by, bn] of bs) has(btn(h, l), by, bn);
  }
  expect([ren().match(/kulo-composer-call/g)?.length, btn(ren({ ...A, con: false, ld: true }), VC)]).toEqual([1, ""]);
});
