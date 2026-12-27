import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeEnvNode } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";

const dom = createDomHarness();
const { click, q, mount, mockHttp, toggleInput } = dom;
const mac = makeEnvNode({ kind: "local", capabilities: ["agent-desktop"] });
const route = "/api/envs/local/system-permissions";
const dialog = () => q('[data-slot="modal-dialog"]');
let SystemPermissionsModule: typeof import("./system-permissions-module").SystemPermissionsModule;
beforeAll(async () => {
  await dom.setup();
  ({ SystemPermissionsModule } = await import("./system-permissions-module"));
});
afterEach(async () => {
  await dom.cleanup();
  Reflect.deleteProperty(window, "kuloDesktop");
});
afterAll(() => dom.teardown());

const status = (screen: string) => ({
  platform: "darwin", permissions: [
    { kind: "accessibility", state: "granted" }, { kind: "screen", state: screen },
    { kind: "full-disk-access", state: "unknown" },
  ],
});
const show = async () => {
  const revealApp = vi.fn(async () => {});
  const media = { platform: "darwin", canRevealApp: true, permissions: [
    { kind: "microphone", state: "granted" }, { kind: "camera", state: "granted" },
  ] };
  Reflect.set(window, "kuloDesktop", { notify: async () => true, systemPermissions: { revealApp, openSettings: async () => {}, status: async () => media } });
  await mount(<SystemPermissionsModule envs={[mac]} currentDeviceId="local" />);
  return revealApp;
};

describe("system permission setup", () => {
  it("does not prompt on mount, and retries only the failed step before waiting for manual review", async () => {
    const requests: unknown[] = [];
    const calls = mockHttp({
      [`GET ${route}`]: status("denied"),
      [`POST ${route}/guide`]: (body?: Record<string, unknown>) => {
        requests.push(body?.kind);
        if (requests.length === 1) return Response.json({ error: "请求失败" }, { status: 502 });
        return { ...status("granted"), guide: "started" };
      },
    });
    const reveal = await show();
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await click("开始授权");
    const checkboxes = dom.qa<HTMLInputElement>('input[type="checkbox"]', dialog());
    expect(checkboxes.map((c) => Boolean(c.checked))).toEqual([false, true, false, false]);
    await toggleInput(checkboxes[0]!);
    await click("申请所选权限");
    expect(requests).toEqual(["screen"]);
    await click("申请授权");
    expect(requests).toEqual(["screen", "screen", "full-disk-access"]);
    expect(dialog().textContent).toContain("无法直接核实");
    await click("在访达中显示 Kulo");
    expect(reveal).toHaveBeenCalledOnce();
    await click("已核对，继续");
    await click("跳过");
    expect(dialog().textContent).toContain("已手动核对");
    expect(dialog().textContent).toContain("还有 1 项尚未确认");
  });

  it("aborts a pending request without advancing when its late receipt arrives", async () => {
    const pending = deferred<unknown>();
    let signal: AbortSignal | null | undefined;
    const calls = mockHttp({
      [`GET ${route}`]: status("denied"),
      [`POST ${route}/guide`]: (_body?: unknown, init?: RequestInit) => {
        signal = init?.signal;
        return pending.promise;
      },
    });
    await show();
    await click("开始授权");
    await toggleInput(q<HTMLInputElement>('input[type="checkbox"]', dialog()));
    await click("申请所选权限");
    await click("取消", "button", dialog());
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve({ ...status("granted"), guide: "started" }));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(dialog()).toBeNull();
  });
});
