import { act } from "react";
import * as transfer from "./data-transfer";
import { KuloApiError } from "../../kulo-api-rest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";

const dom = createDomHarness();
let DataProtectionSection: typeof import("./data-protection-section").DataProtectionSection;
beforeAll(async () => {
  await dom.setup();
  ({ DataProtectionSection } = await import("./data-protection-section"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

describe("backup permissions granted by the Hub", () => {
  it("does not offer backup controls to mobile and watch clients", async () => {
    const code = "data_forbidden";
    const calls = dom.mockHttp({ "GET /api/data/status": Response.json({ code }, { status: 403 }) });
    await dom.mount(<DataProtectionSection connected />);
    expect(calls).toHaveLength(1);
    expect(dom.qa("button")).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/备份|恢复|密钥|重试|backup|retry/i);
  });
  it("offers a retry when a paired computer loses its secure connection", async () => {
    dom.mockHttp({ "GET /api/data/status": Response.json({
      code: "data_secure_transport_required", error: "请通过安全连接接入主机",
    }, { status: 403 }) });
    await dom.mount(<DataProtectionSection connected />);
    expect(document.body.textContent).toContain("请通过安全连接接入主机");
    expect(dom.qa("button")).toHaveLength(1);
  });
  it("retains retry for transient host failures", async () => {
    dom.mockHttp({ "GET /api/data/status": Response.json({ error: "主机正在切换，请稍候。" }, { status: 503 }) });
    await dom.mount(<DataProtectionSection connected />);
    expect(dom.qa("button")).toHaveLength(1);
    expect(document.body.textContent).toMatch(/重试|Retry/);
  });
  it("requires a verified pair and explicit confirmation, and cancels the old receipt when a file changes", async () => {
    const status = { saved: true, version: "1", canRestore: true };
    const calls = dom.mockHttp({
      "GET /api/data/status": status,
      "POST /api/data/restore/cancel": { ok: true },
    });
    const verify = vi.spyOn(transfer, "verifyFiles")
      .mockRejectedValueOnce(new KuloApiError(400, "文件不匹配"))
      .mockResolvedValueOnce("verified")
      .mockRejectedValueOnce(new KuloApiError(400, "文件损坏"));
    const restore = vi.spyOn(transfer, "restoreData");
    const choose = async (suffix: string) => {
      const picker = dom.q<HTMLInputElement>(`input[accept=".${suffix}"]`);
      Object.defineProperty(picker, "files", { configurable: true, value: [new File(["fixture"], "test." + suffix)] });
      await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    };
    await dom.mount(<DataProtectionSection connected />);
    await dom.click("导入备份");
    await choose("kulobackup");
    expect(verify).not.toHaveBeenCalled();
    await choose("kulokey");
    expect(document.body.textContent).toContain("文件不匹配");
    expect(dom.named("恢复数据").hasAttribute("disabled")).toBe(true);
    await choose("kulokey");
    expect(document.body.textContent).toContain("验证通过");
    await dom.click("恢复数据");
    expect(document.body.textContent).toContain("确认覆盖当前数据");
    await dom.click("取消", "button", dom.q('[role="alertdialog"]'));
    await choose("kulobackup");
    expect(calls.filter(c => c.path.endsWith("/cancel")).map(c => c.body)).toEqual([{ ticket: "verified" }]);
    expect(dom.named("恢复数据").hasAttribute("disabled")).toBe(true);
    expect(restore).not.toHaveBeenCalled();
  });
  it("retains the three actions for the Hub and paired computers", async () => {
    dom.mockHttp({ "GET /api/data/status": { saved: true, version: "1", canRestore: true } });
    await dom.mount(<DataProtectionSection connected />);
    expect(dom.qa("button")).toHaveLength(3);
  });
});
