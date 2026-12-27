import { act } from "react";
import { defaultQuietHours } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { QUIET_HOURS_CHANGED } from "../../kulo-api-rest";

const dom = createDomHarness();
const { mount, mockHttp, q, qa, click, toggleInput } = dom;
let QuietHoursSettings: typeof import("./quiet-hours-settings").QuietHoursSettings;
const rule = { ...defaultQuietHours("Asia/Shanghai"), revision: 1 };
const get = "GET /api/quiet-hours", post = "POST /api/quiet-hours";
const toggle = () => toggleInput(q<HTMLInputElement>('input[role="switch"]'));
const text = () => document.body.textContent;

beforeAll(async () => {
  await dom.setup();
  ({ QuietHoursSettings } = await import("./quiet-hours-settings"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

describe("Hub quiet hours", () => {
  it("commits the time on Enter before the segment consumes it and ignores IME composition", async () => {
    const calls = mockHttp({ [get]: rule, [post]: { ...rule, start: "22:00", revision: 2 } });
    await mount(<QuietHoursSettings connected />);
    const start = q('[role="spinbutton"]');
    const key = (name: string, keyCode: number, isComposing = false) => act(async () => {
      start.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: name, keyCode, isComposing }));
    });
    await key("ArrowDown", 40);
    expect(start.textContent).toBe("22");
    await key("Enter", 229);
    await key("Enter", 13, true);
    expect(calls.map(c => c.key)).toEqual([get]);
    await key("Enter", 13);
    expect(calls.map(c => c.key)).toEqual([get, post]);
    expect(calls.at(-1)?.body).toMatchObject({ start: "22:00", end: "08:00", expectedRevision: 1 });
  });

  it("waits for the Hub instead of writing defaults, keeps both times and mode through an off/on cycle", async () => {
    let resolve!: (value: unknown) => void;
    const current = new Promise(res => { resolve = res; });
    const calls = mockHttp({
      [get]: () => current,
      [post]: (body: Record<string, unknown>) => ({ ...rule, enabled: body.enabled, revision: Number(body.expectedRevision) + 1 }),
    }, { requireNoRedirect: true });
    await mount(<QuietHoursSettings connected />);
    expect(qa('input[role="switch"]')).toHaveLength(0);
    expect(calls.map(c => c.key)).toEqual([get]);
    await act(async () => resolve(rule));
    expect(text()).toContain("至次日");
    expect(qa('[role="spinbutton"]').map(el => el.textContent)).toEqual(["23", "00", "08", "00"]);
    expect(text()).toContain("绝不打扰");
    await toggle();
    expect(text()).not.toContain("免打扰强度");
    await toggle();
    expect(text()).toContain("免打扰强度");
    const { revision, ...fields } = rule;
    expect(calls.slice(1).map(c => c.body)).toEqual([
      { ...fields, expectedRevision: revision, enabled: false },
      { ...fields, expectedRevision: revision + 1, enabled: true },
    ]);
  });

  it("keeps the draft through a revision conflict and requires explicit resubmission", async () => {
    const other = { ...rule, start: "21:00", revision: 2 };
    const dirty = vi.fn();
    const calls = mockHttp({
      [get]: vi.fn().mockReturnValueOnce(rule).mockReturnValue(other),
      [post]: vi.fn().mockReturnValueOnce(Response.json({ error: "conflict" }, { status: 409 }))
        .mockReturnValue({ ...rule, enabled: false, revision: 5 }),
    });
    await mount(<QuietHoursSettings connected onDirtyChange={dirty} />);
    await toggle();
    expect(text()).toContain("21:00");
    expect(text()).toContain("重新保存");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUIET_HOURS_CHANGED, { detail: { ...other, revision: 4 } })); });
    expect(calls.map(c => c.key)).toEqual([get, post, get]);
    await click("重新保存");
    expect(calls.at(-1)?.body).toMatchObject({ enabled: false, expectedRevision: 4 });
    expect(dirty).toHaveBeenLastCalledWith(false);
  });

  it("does not let a stale save response clear a draft after a newer device edit", async () => {
    let finish!: (rule: unknown) => void;
    const pending = new Promise(res => { finish = res; });
    mockHttp({ [get]: rule, [post]: () => pending });
    const dirty = vi.fn();
    await mount(<QuietHoursSettings connected onDirtyChange={dirty} />);
    await toggle();
    const detail = { ...rule, revision: 3, start: "20:00" };
    await act(async () => { window.dispatchEvent(new CustomEvent(QUIET_HOURS_CHANGED, { detail })); });
    await act(async () => finish({ ...rule, revision: 2, enabled: false }));
    expect(text()).toContain("20:00");
    expect(text()).toContain("重新保存");
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it("shows only current schedule conflicts and accepts clean updates from another device", async () => {
    const calls = mockHttp({
      [get]: { ...rule, enabled: false },
      [post]: { ...rule, revision: 2, affectedSchedules: 2 },
    });
    await mount(<QuietHoursSettings connected />);
    await toggle();
    expect(text()).toContain("2 个预约");
    const detail = { ...rule, revision: 3, start: "12:00", end: "13:00", mode: "strict" };
    await act(async () => { window.dispatchEvent(new CustomEvent(QUIET_HOURS_CHANGED, { detail })); });
    expect(text()).not.toContain("2 个预约");
    expect(text()).not.toContain("次日");
    expect(qa('[role="spinbutton"]').map(el => el.textContent)).toEqual(["12", "00", "13", "00"]);
    expect(calls.map(c => c.key)).toEqual([get, post]);
  });

  it("never shows a writable guessed policy while offline, forbidden or invalid", async () => {
    const calls = mockHttp({
      [get]: vi.fn().mockReturnValueOnce(Response.json({ error: "无权限" }, { status: 403 }))
        .mockReturnValueOnce({ ...rule, end: rule.start }).mockReturnValue(rule),
    });
    await mount(<QuietHoursSettings connected={false} />);
    expect(calls).toHaveLength(0);
    expect(text()).toContain("连接 Hub");
    await mount(<QuietHoursSettings connected />);
    expect(text()).toContain("无权限");
    await click("重新加载");
    expect(text()).toContain("免打扰设置无效");
    await click("重新加载");
    expect(text()).toContain("免打扰时段");
    expect(calls.every(c => c.method === "GET")).toBe(true);
  });
});
