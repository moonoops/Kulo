import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VoiceCallTargets } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import type { KuloComposerProps } from "../../kulo-composer";
import { topicCallTarget } from "./voice-call-target";

const dom = createDomHarness();
let KuloComposer: typeof import("../../kulo-composer").KuloComposer;
let context: typeof import("./voice-context");
let api: typeof import("./voice-api").voiceApi;
const members = [{ id: "a", name: "Neon", avatar: "seal" }];
const list: VoiceCallTargets = { topicId: "work", revision: 4, kind: "group", members };
const group = topicCallTarget(makeTopic({ id: "work", collaboration: { kind: "topic", members: ["a"], revision: 4 } }), "work", "工作");
const noop = () => undefined;

beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  vi.stubGlobal("InputEvent", window.InputEvent ?? Event);
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ KuloComposer } = await import("../../kulo-composer"));
  context = await import("./voice-context");
  ({ voiceApi: api } = await import("./voice-api"));
});
afterEach(async () => {
  await dom.cleanup();
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown());

function setup(video = true) {
  const start = vi.fn();
  vi.spyOn(context, "useVoiceWorkspace").mockReturnValue({
    call: { active: false, start, canStartVideo: video }, setRecordingActive: noop,
    snapshot: { call: { enabled: true, hasCredential: true } },
  } as unknown as import("./voice-context").VoiceWorkspace);
  const targets = vi.spyOn(api, "targets").mockResolvedValue(list);
  const render = (props: Partial<KuloComposerProps> = {}) => dom.mount(
    <KuloComposer draftText="" onDraftTextChange={noop} attachments={[]} onEnqueueFiles={noop} onRemoveAttachment={noop}
      onSubmit={noop} connected voiceCallTarget={group} {...props} />,
  );
  return { start, targets, render };
}

describe("group call picker in the composer", () => {
  it("requires a choice for one member and dials the selected mode without a separate menu", async () => {
    const { render, start, targets } = setup();
    const resolve = vi.fn(async () => group);
    await render({ onResolveVoiceCallTarget: resolve });
    await dom.click("选择通话对象");
    expect(targets).toHaveBeenCalledWith("work", expect.any(AbortSignal));
    expect(dom.find("选择通话方式", "button")).toBeUndefined();
    expect(dom.find("与 Neon 语音通话", "button")).toBeTruthy();
    expect(resolve).not.toHaveBeenCalled();
    await dom.click("关闭");
    expect(start).not.toHaveBeenCalled();
    await dom.click("选择通话对象");
    expect(targets).toHaveBeenCalledTimes(2);
    await dom.click("与 Neon 视频通话");
    expect(resolve).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledExactlyOnceWith({ ...group, callee: { id: "a", name: "Neon" }, checkTarget: undefined }, "video");
  });

  it("shows only voice on an audio client, disambiguates names and handles an empty or failed lookup", async () => {
    const { render, start, targets } = setup(false);
    targets.mockRejectedValueOnce(new Error("暂时不可用")).mockResolvedValueOnce({ ...list, members: [] })
      .mockResolvedValueOnce({ ...list, members: [...members, { id: "b", name: "Neon" }] });
    await render();
    await dom.click("选择通话对象");
    expect(document.body.textContent).toContain("暂时不可用");
    await dom.click("重试");
    expect(document.body.textContent).toContain("暂无可通话的成员");
    await dom.click("重试");
    expect(dom.find("与 Neon (b) 视频通话", "button")).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    await dom.click("与 Neon (b) 语音通话");
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ callee: { id: "b", name: "Neon (b)" } }), "audio");
  });

  it("discards old candidates when the Hub changes and refuses stale group snapshots", async () => {
    const { render, targets, start } = setup();
    const pending = deferred<VoiceCallTargets>();
    targets.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...list, revision: 3 });
    await render({ voiceScope: "one" });
    await dom.click("选择通话对象");
    await render({ voiceScope: "two" });
    expect(targets.mock.calls[0]![1]?.aborted).toBe(true);
    await act(async () => pending.resolve(list));
    expect(dom.find("与 Neon 视频通话", "button")).toBeUndefined();
    await dom.click("选择通话对象");
    expect(document.body.textContent).toContain("通话对象已变更");
    expect(start).not.toHaveBeenCalled();
  });

  it("cancels a pending dial when the group changes after the click", async () => {
    const { render, start } = setup();
    const pending = deferred<typeof group>();
    await render({ onResolveVoiceCallTarget: () => pending.promise });
    await dom.click("选择通话对象");
    await dom.click("与 Neon 语音通话");
    await render({ voiceCallTarget: { ...group, topicId: "other" } });
    await act(async () => pending.resolve(group));
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps direct audio calls unchanged and treats workbench item origins as groups", async () => {
    const { render, targets, start } = setup(false);
    const item = makeTopic({ id: "item", collaboration: { kind: "item", members: ["a"], parentId: "work", revision: 7 } });
    expect(topicCallTarget(item, item.id, item.title, "folder")).toMatchObject({ groupRevision: 7, projectId: "folder" });
    const direct = makeTopic({ id: "dm", collaboration: { kind: "direct", members: ["a"], revision: 1 } });
    await render({ voiceCallTarget: topicCallTarget(direct, "dm", "Neon") });
    await dom.click("语音通话");
    expect(targets).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith({ topicId: "dm", title: "Neon", checkTarget: undefined }, "audio");
  });
});
