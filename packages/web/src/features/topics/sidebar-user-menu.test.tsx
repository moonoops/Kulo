import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeSettings } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, mount, qa } = dom;
let SidebarUserMenu: typeof import("./sidebar-user-menu").SidebarUserMenu;
let kuloRest: typeof import("../../kulo-api").kuloRest;

beforeAll(async () => {
  await dom.setup();
  ({ SidebarUserMenu } = await import("./sidebar-user-menu"));
  ({ kuloRest } = await import("../../kulo-api"));
});
afterEach(async () => {
  await dom.cleanup();
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown());

const items = () => qa('[role="menuitem"]').map(item => item.textContent);

describe("sidebar user menu", () => {
  it("opens plans and profile without a quota provider", async () => {
    const onPlans = vi.fn();
    await mount(<SidebarUserMenu settings={makeSettings()} connected envs={[]} onPlans={onPlans} onSettingsUpdated={vi.fn()} />);
    await click("我，用户菜单");
    expect(items()).toEqual(["我的资料", "计划"]);
    await click("计划", '[role="menuitem"]');
    expect(onPlans).toHaveBeenCalledOnce();
    await click("我，用户菜单");
    await click("我的资料", '[role="menuitem"]');
    expect(dom.field("约定称呼").value).toBe("");
    expect(dom.named("更换我的头像")).toBeDefined();
  });

  it("loads quotas only on request and drops them when the binding disappears", async () => {
    const get = vi.spyOn(kuloRest, "getExternalClientQuotas").mockResolvedValue({
      serverTime: Date.now(), softTtlMs: 120000, minRefreshCooldownMs: 15000, items: [],
    });
    const settings = makeSettings({ externalClients: {
      "codex:local": { id: "codex:local", kind: "codex", envId: "local", models: [], updatedAt: 1 },
    } });
    const show = (value: typeof settings) => mount(<SidebarUserMenu settings={value} connected envs={[]}
      onPlans={vi.fn()} onSettingsUpdated={vi.fn()} />);
    await show(settings);
    await click("我，用户菜单");
    expect(items()).toEqual(["我的资料", "计划", "剩余额度"]);
    expect(get).not.toHaveBeenCalled();
    await click("剩余额度", '[role="menuitem"]');
    expect(get).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("暂无额度数据");
    await show(makeSettings());
    expect(document.body.textContent).not.toContain("暂无额度数据");
    await click("我，用户菜单");
    expect(items()).toEqual(["我的资料", "计划"]);
  });
});
