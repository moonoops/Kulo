import "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalClientQuotaItem, ExternalClientQuotasView } from "@kulo/protocol";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useExternalAgentQuotas } from "./use-external-agent-quotas";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

const now = 1_770_000_000_000;
const codex: ExternalClientQuotaItem = {
  clientId: "codex:local", kind: "codex", envId: "local", envName: "Local", deviceOnline: true, label: "Codex",
  canRefresh: true, stale: false, status: "ok", fetchedAt: now, windows: [{ id: "a", label: "5h", usedPercent: 15 }],
};
const view = (...items: ExternalClientQuotaItem[]): ExternalClientQuotasView => ({
  items, serverTime: now, softTtlMs: 120_000, minRefreshCooldownMs: 15_000,
});
const draw = (open = true) => renderWithHooks(() => useExternalAgentQuotas(open));
const flush = () => vi.advanceTimersByTimeAsync(0);
const setup = (initial = view(codex)) => ({
  get: vi.spyOn(kuloRest, "getExternalClientQuotas").mockResolvedValue(initial),
  post: vi.spyOn(kuloRest, "refreshExternalClientQuotas").mockResolvedValue(view(codex)),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now + 10_000);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
});
afterEach(() => {
  resetReactHarness();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("external quota loading", () => {
  it("does no work before opening, reuses fresh data, and stops polling on close", async () => {
    const { get, post } = setup();
    const usage = vi.spyOn(kuloRest, "getUsage");
    draw(false);
    expect(get).not.toHaveBeenCalled();
    draw();
    await flush();
    expect(draw()).toMatchObject({ view: view(codex), clockOffsetMs: 10_000, busy: false });
    draw(false);
    expect(draw().view?.items).toEqual([codex]);
    window.dispatchEvent(new Event("focus"));
    expect(get).toHaveBeenCalledTimes(1);
    draw(false);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(draw().view?.items).toEqual([codex]);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });

  it("shares pending reads on reopen, checks for expiry at reset, and aborts on unmount", async () => {
    const { get } = setup();
    let finish!: (result: ExternalClientQuotasView) => void;
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    draw();
    draw(false);
    draw();
    window.dispatchEvent(new Event("focus"));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[0]?.signal?.aborted).toBe(false);
    finish(view({ ...codex, windows: [{ ...codex.windows[0]!, resetsAt: now + 2_000 }] }));
    await flush();
    draw(false);
    await vi.advanceTimersByTimeAsync(2_100);
    draw();
    expect(get).toHaveBeenCalledTimes(2);
    resetReactHarness();
    expect(get.mock.calls[1]?.[0]?.signal?.aborted).toBe(true);
    await flush();
    expect(draw(false).view).toBeUndefined();
  });

  it("renders each stale agent as soon as it responds without overwriting it with slower data", async () => {
    const remote: ExternalClientQuotaItem = { ...codex, clientId: "grok:remote", kind: "grok", envId: "remote", label: "Grok" };
    const localOld = { ...codex, stale: true, windows: [] };
    const remoteOld = { ...remote, stale: true, windows: [] };
    const blocked = { ...codex, clientId: "codex:other", canRefresh: false, stale: true };
    const { post } = setup(view(localOld, remoteOld, blocked));
    let finish!: (result: ExternalClientQuotasView) => void;
    post.mockResolvedValueOnce(view(codex, remoteOld, blocked)).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    draw();
    await flush();
    expect(post.mock.calls.map(([body]) => body)).toEqual([
      { clientId: codex.clientId, force: false }, { clientId: remote.clientId, force: false },
    ]);
    expect(draw().view?.items).toEqual([codex, remoteOld, blocked]);
    expect(draw().busy).toBe(true);
    draw(false);
    finish(view(localOld, remote, blocked));
    await flush();
    expect(draw().view?.items).toEqual([codex, remote, blocked]);
    expect(draw().busy).toBe(false);
  });

  it("preserves the last result on network failure, clears it on denial and supports explicit recovery", async () => {
    const { post, get } = setup();
    draw();
    await flush();
    post.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new KuloApiError(403, "denied"));
    await draw().refresh();
    expect(post.mock.calls[0]?.[0]).toEqual({ clientId: codex.clientId, force: true });
    expect(draw()).toMatchObject({ error: "request", view: view(codex), busy: false });
    await draw().refresh();
    expect(draw().error).toBe("permission");
    expect(draw().view).toBeUndefined();
    await draw().refresh();
    expect(get).toHaveBeenCalledTimes(2);
    expect(draw().error).toBeUndefined();
    expect(draw().view).toEqual(view(codex));
  });

  it("retries an initial read and polls only while visible", async () => {
    const { get } = setup();
    get.mockRejectedValueOnce(new Error("offline"));
    draw();
    await flush();
    expect(draw().error).toBe("request");
    await draw().refresh();
    expect(draw().error).toBeUndefined();
    Object.assign(document, { visibilityState: "hidden" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(2);
    Object.assign(document, { visibilityState: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(get).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(4);
  });
});
