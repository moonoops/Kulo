import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Spinner, Switch } from "@heroui/react";
import type { ApnsPushConfigView, CloudP2pView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, is, len } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { has } from "../../../test/helpers/ssr-harness";
import { SelectField } from "../../components/ui-primitives";
import { PUSH_CONFIG_UPDATED_EVENT } from "./apns-api";
import { ApnsPushSection, CLOUD_P2P_UPDATED_EVENT } from "./apns-push-section";
import { SettingsList } from "./settings-layout";

void isValidElement;
const scoped = vi.hoisted(() => ({ current: undefined as ReturnType<typeof rh.createScopedReactHarness> | undefined }));
vi.mock("react", async (orig) => {
  const { createScopedReactHarness } = await import("../../../test/helpers/react-harness");
  scoped.current ??= createScopedReactHarness();
  return scoped.current.mockReact(await orig<typeof import("react")>());
});
vi.mock("../../kulo-i18n", async (orig) => (await import("../../../test/helpers/fixtures")).mockI18nModule(await orig(), "en"));

const toggle = (tree: ReactNode, label?: string) => {
  const list = rh.findElements<ComponentProps<typeof Switch>>(tree, Switch);
  return (label ? list.find((i) => i.props["aria-label"] === label) : list[0])!.props;
};
const choice = (tree: ReactNode) => rh.findElements<ComponentProps<typeof SelectField>>(tree, SelectField)[0]!.props;
const jsonRes = (data: unknown, status = 200) => Response.json(data, { status });

const configPath = "/api/mobile/push/config", p2pPath = "/api/mobile/cloud/p2p/config";
const empty: ApnsPushConfigView = {
  canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true,
  pushRelayEnabled: false, relayPolicy: { enabled: false }, registeredDevices: [],
};
const p2pOff: CloudP2pView = {
  enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true,
  hubGrantReady: false, vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0,
};
const ready: ApnsPushConfigView = {
  ...empty, pushRelayEnabled: true, relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" },
  registeredDevices: [{
    deviceId: "phone", deviceName: "Paired iPhone", environment: "sandbox", bundleId: "io.kulo.app",
    tokenPrefix: "01234567…", online: true, foreground: true, hasPushToStartToken: false,
    activeLiveActivityCount: 0, updatedAt: 1, route: "pushRelay", e2eeStatus: "ready",
  }],
};

function start(initial: Response, p2pInitial?: Response) {
  const pushFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(initial);
  const p2pFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    p2pInitial ? p2pInitial.clone() : jsonRes({ code: "not_found", error: "Not found" }, 404));
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === p2pPath ? p2pFetch(input, init) : pushFetch(input, init)) as typeof globalThis.fetch);
  let rev = 0;
  const page = scoped.current!.mount(() => ApnsPushSection({ refreshRevision: rev }));
  page();
  return {
    fetch: pushFetch,
    p2pFetch,
    page,
    refreshFromParent: () => {
      rev++;
      page();
    },
  };
}

async function load(view: ApnsPushConfigView, p2p?: CloudP2pView) {
  const ctx = start(jsonRes(view), p2p ? jsonRes(p2p) : undefined);
  await vi.waitFor(() => {
    const html = renderToStaticMarkup(ctx.page());
    has(html, ["Kulo Official Service (kulo.dev)"], ["Loading push configuration"]);
    if (p2p?.canManageCloudP2p) has(html, ["P2P direct access"]);
  });
  return ctx;
}

function windowUpdates() {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  return Object.assign(() => target.dispatchEvent(new Event(PUSH_CONFIG_UPDATED_EVENT)),
    { p2p: () => target.dispatchEvent(new Event(CLOUD_P2P_UPDATED_EVENT)) });
}

function deferFetch(fn: ReturnType<typeof start>["fetch"]) {
  const d = rh.deferred<Response>();
  fn.mockImplementationOnce(() => d.promise);
  return (data: unknown, status = 200) => d.resolve(jsonRes(data, status));
}

afterEach(() => {
  scoped.current?.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Kulo Official Service push settings", () => {
  it("loads official service preferences in order and omits debug clutter", async () => {
    const hiddenRoomId = Buffer.alloc(32, 0x42).toString("base64url");
    const { page, fetch, p2pFetch } = await load(empty, { ...p2pOff, roomId: hiddenRoomId, hubGrantReady: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(configPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    expect(p2pFetch).toHaveBeenCalledExactlyOnceWith(p2pPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    const tree = page(), html = renderToStaticMarkup(tree);
    expect(html.indexOf("P2P direct access")).toBeLessThan(html.indexOf("Offline push"));
    expect(html.indexOf("Offline push")).toBeLessThan(html.indexOf("Lock screen preview"));
    has(html, [], ["Developer direct", hiddenRoomId, "signal.kulo.dev", "Registered devices", ".p8", "<dl", "chip__label"]);
    len(rh.findElements(tree, SettingsList), 1);
    len(rh.findElements(tree, Button), 0);
    eq([toggle(tree, "P2P direct access").isSelected, toggle(tree, "Offline push").isSelected, choice(tree).value], [false, false, "title"]);
    eq(choice(tree).options.map((o) => o.label), ["Generic notification", "Title only", "Title and summary"]);
  });

  it("saves P2P toggles, handles window events/errors, hides P2P on 404 hosts", async () => {
    const announce = windowUpdates(), { page, p2pFetch } = await load(empty, p2pOff);
    for (const value of [true, false]) {
      p2pFetch.mockResolvedValueOnce(jsonRes({ ...p2pOff, enabled: value }));
      toggle(page(), "P2P direct access").onChange?.(value);
      len(rh.findElements(page(), Spinner), 1);
      await vi.waitFor(() => len(rh.findElements(page(), Spinner), 0));
      eq(p2pFetch.mock.lastCall, [p2pPath, expect.objectContaining({ method: "PUT", body: JSON.stringify({ enabled: value }), redirect: "error" })]);
      is(toggle(page(), "P2P direct access").isSelected, value);
    }
    p2pFetch.mockResolvedValueOnce(jsonRes({ ...p2pOff, enabled: true }));
    announce.p2p();
    await vi.waitFor(() => is(toggle(page(), "P2P direct access").isSelected, true));
    p2pFetch.mockResolvedValueOnce(jsonRes({ code: "cluster_handover_in_progress", error: "private detail" }, 503));
    toggle(page(), "P2P direct access").onChange?.(false);
    await vi.waitFor(() => has(renderToStaticMarkup(page()), ["Host handover is in progress."]));
    has(renderToStaticMarkup(page()), [], ["private detail"]);
    is(toggle(page(), "P2P direct access").isSelected, true);

    const legacy = await load(empty);
    has(renderToStaticMarkup(legacy.page()), [], ["P2P direct access"]);
    len(rh.findElements(legacy.page(), Switch), 1);
  });

  it("restores keyboard focus to switches after save without stealing moved focus", async () => {
    const { page, fetch, p2pFetch } = await load(empty, p2pOff);
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      fn(0);
      return 1;
    });
    const body = {}, other = {}, ownerDocument: { body: object; activeElement: object } = { body, activeElement: body };
    const attach = (label: string) => {
      const ref = toggle(page(), label).inputRef as { current: HTMLInputElement | null };
      const focus = vi.fn(() => { ownerDocument.activeElement = input; });
      const input = { focus, disabled: false, isConnected: true, ownerDocument } as unknown as HTMLInputElement;
      ref.current = input;
      return { focus, input };
    };
    const runFocusCase = async (label: string, target: ReturnType<typeof attach>, fn: typeof fetch, next: boolean, data: unknown, midActive: object) => {
      ownerDocument.activeElement = target.input;
      const finish = deferFetch(fn);
      toggle(page(), label).onChange?.(next);
      ownerDocument.activeElement = midActive;
      finish(data);
      await vi.waitFor(() => len(rh.findElements(page(), Spinner), 0));
    };
    const p2pInput = attach("P2P direct access"), pushInput = attach("Offline push");
    await runFocusCase("P2P direct access", p2pInput, p2pFetch, true, { ...p2pOff, enabled: true }, body);
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    await runFocusCase("Offline push", pushInput, fetch, true, { ...empty, pushRelayEnabled: true }, body);
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
    await runFocusCase("P2P direct access", p2pInput, p2pFetch, false, { ...p2pOff, enabled: false }, other);
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    is(ownerDocument.activeElement, other);
  });

  it("refreshes on window events/parent revision, guards races, unmounts cleanly", async () => {
    const announce = windowUpdates(), { page, fetch, refreshFromParent } = await load(empty);
    const finishRev = deferFetch(fetch);
    refreshFromParent();
    finishRev({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => is(choice(page()).value, "full"));

    const older = deferFetch(fetch);
    announce();
    const oldSignal = fetch.mock.lastCall?.[1]?.signal;
    const save = deferFetch(fetch);
    choice(page()).onChange?.("none");
    is(oldSignal?.aborted, true);
    announce();
    announce();
    const finalRead = deferFetch(fetch);
    save({ ...empty, contentPreview: "none" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    older(empty);
    await new Promise<void>((r) => setImmediate(r));
    is(choice(page()).value, "none");
    finalRead({ ...ready, contentPreview: "none" });
    await vi.waitFor(() => is(toggle(page()).isSelected, true));

    const last = deferFetch(fetch);
    announce();
    const lastSignal = fetch.mock.lastCall?.[1]?.signal;
    page.unmount();
    is(lastSignal?.aborted, true);
    announce();
    expect(fetch).toHaveBeenCalledTimes(6);
    last(empty);
  });

  it("saves push/preview, disables controls while saving, handles vault/access/malformed", async () => {
    const { page, fetch } = await load(empty), finishSave = deferFetch(fetch);
    toggle(page()).onChange?.(true);
    eq([toggle(page()).isDisabled, choice(page()).isDisabled], [true, true]);
    choice(page()).onChange?.("full");
    expect(fetch).toHaveBeenCalledTimes(2);
    finishSave({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => eq([toggle(page()).isSelected, choice(page()).value], [true, "full"]));

    fetch.mockResolvedValueOnce(jsonRes({ error: "private detail", code: "connection_vault_key_missing" }, 503));
    toggle(page()).onChange?.(false);
    await vi.waitFor(() => has(renderToStaticMarkup(page()), ["Check or unlock the local credential vault"]));
    has(renderToStaticMarkup(page()), [], ["private detail"]);

    const ro = await load({ ...ready, canManageApnsCredentials: false });
    has(renderToStaticMarkup(ro.page()), ["This connection is read-only."]);
    eq([rh.findElements(ro.page(), Switch).length, rh.findElements(ro.page(), SelectField).length], [0, 0]);

    const locked = await load({ ...empty, vaultAvailable: false });
    has(renderToStaticMarkup(locked.page()), ["The credential vault is unavailable"]);
    locked.fetch.mockResolvedValueOnce(jsonRes({ ...empty, vaultAvailable: true }));
    rh.pressButton(locked.page(), "Refresh", Button);
    await vi.waitFor(() => has(renderToStaticMarkup(locked.page()), [], ["The credential vault is unavailable"]));

    const bad = start(jsonRes({ ...ready, unexpectedSecret: "leak-value" }));
    await vi.waitFor(() => has(renderToStaticMarkup(bad.page()), ["Could not load the push configuration."]));
    has(renderToStaticMarkup(bad.page()), [], ["leak-value"]);
    bad.fetch.mockResolvedValueOnce(jsonRes(empty));
    rh.pressButton(bad.page(), "Retry", Button);
    await vi.waitFor(() => has(renderToStaticMarkup(bad.page()), ["Offline push"]));

    const denied = start(jsonRes({ code: "device_owner_control_required", error: "Owner required" }, 403));
    await vi.waitFor(() => is(denied.page(), null));
    const transport = start(jsonRes({ code: "apns_secure_transport_required", error: "private" }, 403));
    await vi.waitFor(() => has(renderToStaticMarkup(transport.page()), ["Manage push settings on the host or over a secure HTTPS connection."]));
    expect((rh.requireButtonByLabel(transport.page(), "Retry", Button).props as ComponentProps<typeof Button>).isDisabled).toBeFalsy();
  });
});
