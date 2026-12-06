import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Spinner, Switch } from "@heroui/react";
import type { ApnsPushConfigView, CloudP2pView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReactHookHarness, deferred } from "../../../test/helpers/react-harness";
import { SelectField } from "../../components/ui-primitives";
import { PUSH_CONFIG_UPDATED_EVENT } from "./apns-api";
import { ApnsPushSection } from "./apns-push-section";
import { CLOUD_P2P_UPDATED_EVENT } from "./cloud-p2p-api";
import { SettingsList } from "./settings-layout";

const hookState = vi.hoisted(() => ({ current: undefined as ReturnType<typeof createReactHookHarness> | undefined }));
vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  const forward = <K extends "useState" | "useRef" | "useEffect">(key: K) => (...args: unknown[]) =>
    hookState.current ? (mockReactModule(actual, hookState.current)[key] as (...a: unknown[]) => unknown)(...args) : (actual[key] as (...a: unknown[]) => unknown)(...args);
  return { ...actual, useState: forward("useState"), useRef: forward("useRef"), useEffect: forward("useEffect") };
});
vi.mock("../../kulo-i18n", async (load) => {
  const actual = await load<typeof import("../../kulo-i18n")>();
  const t = (_zh: string, en: string) => en;
  return { ...actual, translate: t, useI18n: () => ({ t, language: "en", locale: "en" }) };
});

function mount<Args extends unknown[]>(render: (...args: Args) => ReactNode) {
  const h = createReactHookHarness();
  const rerender = (...args: Args) => {
    hookState.current = h;
    h.beginRender();
    try { return render(...args); }
    finally {
      hookState.current = undefined;
      h.flushEffects();
    }
  };
  return Object.assign(rerender, { unmount: () => h.unmount() });
}

function elements<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  if (Array.isArray(tree)) return tree.flatMap((i) => elements<P>(i, type));
  if (!isValidElement<{ children?: ReactNode; action?: ReactNode }>(tree)) return [];
  return [...(tree.type === type ? [tree as ReactElement<P>] : []), ...elements<P>(tree.props.children, type), ...elements<P>(tree.props.action, type)];
}
const button = (tree: ReactNode, label: string) => elements<ComponentProps<typeof Button>>(tree, Button).find((i) => (i.props["aria-label"] ?? i.props.children) === label)!.props;
const toggle = (tree: ReactNode, label?: string) => {
  const list = elements<ComponentProps<typeof Switch>>(tree, Switch);
  return (label ? list.find((i) => i.props["aria-label"] === label) : list[0])!.props;
};
const choice = (tree: ReactNode) => elements<ComponentProps<typeof SelectField>>(tree, SelectField)[0]!.props;
const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const configPath = "/api/mobile/push/config";
const p2pPath = "/api/mobile/cloud/p2p/config";
const empty: ApnsPushConfigView = { canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true, pushRelayEnabled: false, relayPolicy: { enabled: false }, registeredDevices: [] };
const p2pOff: CloudP2pView = { enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true, hubGrantReady: false, vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0 };
const ready: ApnsPushConfigView = {
  ...empty, pushRelayEnabled: true, relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" },
  registeredDevices: [{ deviceId: "phone", deviceName: "Paired iPhone", environment: "sandbox", bundleId: "io.kulo.app", tokenPrefix: "01234567…", online: true, foreground: true, hasPushToStartToken: false, activeLiveActivityCount: 0, updatedAt: 1, route: "pushRelay", e2eeStatus: "ready" }],
};

function start(initial: Response, p2pInitial?: Response) {
  const pushFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(initial);
  const p2pFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => p2pInitial ? p2pInitial.clone() : jsonRes({ code: "not_found", error: "Not found" }, 404));
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => String(input) === p2pPath ? p2pFetch(input, init) : pushFetch(input, init)) as typeof globalThis.fetch);
  let rev = 0;
  const page = mount(() => ApnsPushSection({ refreshRevision: rev }));
  page();
  return {
    fetch: pushFetch, p2pFetch, page,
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
    expect(html).toContain("Kulo Official Service (kulo.dev)");
    expect(html).not.toContain("Loading push configuration");
    if (p2p?.canManageCloudP2p) expect(html).toContain("P2P direct access");
  });
  return ctx;
}

function windowUpdates() {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  return Object.assign(() => target.dispatchEvent(new Event(PUSH_CONFIG_UPDATED_EVENT)), { p2p: () => target.dispatchEvent(new Event(CLOUD_P2P_UPDATED_EVENT)) });
}

function deferFetch(fn: ReturnType<typeof start>["fetch"]) {
  const d = deferred<Response>();
  fn.mockImplementationOnce(() => d.promise);
  return (data: unknown, status = 200) => d.resolve(jsonRes(data, status));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Kulo Official Service push settings", () => {
  it("loads official service preferences in order and omits debug/developer clutter", async () => {
    const hiddenRoomId = Buffer.alloc(32, 0x42).toString("base64url");
    const { page, fetch, p2pFetch } = await load(empty, { ...p2pOff, roomId: hiddenRoomId, hubGrantReady: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(configPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    expect(p2pFetch).toHaveBeenCalledExactlyOnceWith(p2pPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    const tree = page();
    const html = renderToStaticMarkup(tree);
    expect(html.indexOf("P2P direct access")).toBeLessThan(html.indexOf("Offline push"));
    expect(html.indexOf("Offline push")).toBeLessThan(html.indexOf("Lock screen preview"));
    for (const bad of ["Developer direct", hiddenRoomId, "signal.kulo.dev", "Registered devices", ".p8", "<dl", "chip__label"]) expect(html).not.toContain(bad);
    expect(elements(tree, SettingsList)).toHaveLength(1);
    expect(elements(tree, Button)).toHaveLength(0);
    expect([toggle(tree, "P2P direct access").isSelected, toggle(tree, "Offline push").isSelected, choice(tree).value]).toEqual([false, false, "title"]);
    expect(choice(tree).options.map((o) => o.label)).toEqual(["Generic notification", "Title only", "Title and summary"]);
  });

  it("saves P2P toggles, handles window events/errors, and hides P2P on legacy 404 hosts", async () => {
    const announce = windowUpdates();
    const { page, p2pFetch } = await load(empty, p2pOff);
    for (const value of [true, false]) {
      p2pFetch.mockResolvedValueOnce(jsonRes({ ...p2pOff, enabled: value }));
      toggle(page(), "P2P direct access").onChange?.(value);
      expect(elements(page(), Spinner)).toHaveLength(1);
      await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
      expect(p2pFetch.mock.lastCall).toEqual([p2pPath, expect.objectContaining({ method: "PUT", body: JSON.stringify({ enabled: value }), redirect: "error" })]);
      expect(toggle(page(), "P2P direct access").isSelected).toBe(value);
    }
    p2pFetch.mockResolvedValueOnce(jsonRes({ ...p2pOff, enabled: true }));
    announce.p2p();
    await vi.waitFor(() => expect(toggle(page(), "P2P direct access").isSelected).toBe(true));
    p2pFetch.mockResolvedValueOnce(jsonRes({ code: "cluster_handover_in_progress", error: "private detail" }, 503));
    toggle(page(), "P2P direct access").onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Host handover is in progress."));
    expect(renderToStaticMarkup(page())).not.toContain("private detail");
    expect(toggle(page(), "P2P direct access").isSelected).toBe(true);

    const legacy = await load(empty);
    expect(renderToStaticMarkup(legacy.page())).not.toContain("P2P direct access");
    expect(elements(legacy.page(), Switch)).toHaveLength(1);
  });

  it("restores keyboard focus to switches after save drops focus to body without stealing user-moved focus", async () => {
    const { page, fetch, p2pFetch } = await load(empty, p2pOff);
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      fn(0);
      return 1;
    });
    const body = {};
    const other = {};
    const ownerDocument: { body: object; activeElement: object } = { body, activeElement: body };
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
      await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    };
    const p2pInput = attach("P2P direct access");
    const pushInput = attach("Offline push");
    await runFocusCase("P2P direct access", p2pInput, p2pFetch, true, { ...p2pOff, enabled: true }, body);
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    await runFocusCase("Offline push", pushInput, fetch, true, { ...empty, pushRelayEnabled: true }, body);
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
    await runFocusCase("P2P direct access", p2pInput, p2pFetch, false, { ...p2pOff, enabled: false }, other);
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(other);
  });

  it("refreshes on window events and parent revision, guards read/write races, and unmounts cleanly", async () => {
    const announce = windowUpdates();
    const { page, fetch, refreshFromParent } = await load(empty);
    const finishRev = deferFetch(fetch);
    refreshFromParent();
    finishRev({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => expect(choice(page()).value).toBe("full"));

    const older = deferFetch(fetch);
    announce();
    const oldSignal = fetch.mock.lastCall?.[1]?.signal;
    const save = deferFetch(fetch);
    choice(page()).onChange?.("none");
    expect(oldSignal?.aborted).toBe(true);
    announce();
    announce();
    const finalRead = deferFetch(fetch);
    save({ ...empty, contentPreview: "none" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    older(empty);
    await new Promise<void>((r) => setImmediate(r));
    expect(choice(page()).value).toBe("none");
    finalRead({ ...ready, contentPreview: "none" });
    await vi.waitFor(() => expect(toggle(page()).isSelected).toBe(true));

    const last = deferFetch(fetch);
    announce();
    const lastSignal = fetch.mock.lastCall?.[1]?.signal;
    page.unmount();
    expect(lastSignal?.aborted).toBe(true);
    announce();
    expect(fetch).toHaveBeenCalledTimes(6);
    last(empty);
  });

  it("saves offline push and preview, disables controls while saving, and handles vault/access/malformed errors", async () => {
    const { page, fetch } = await load(empty);
    const finishSave = deferFetch(fetch);
    toggle(page()).onChange?.(true);
    expect([toggle(page()).isDisabled, choice(page()).isDisabled]).toEqual([true, true]);
    choice(page()).onChange?.("full");
    expect(fetch).toHaveBeenCalledTimes(2);
    finishSave({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => expect([toggle(page()).isSelected, choice(page()).value]).toEqual([true, "full"]));

    fetch.mockResolvedValueOnce(jsonRes({ error: "private detail", code: "connection_vault_key_missing" }, 503));
    toggle(page()).onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Check or unlock the local credential vault"));
    expect(renderToStaticMarkup(page())).not.toContain("private detail");

    const ro = await load({ ...ready, canManageApnsCredentials: false });
    expect(renderToStaticMarkup(ro.page())).toContain("This connection is read-only.");
    expect([elements(ro.page(), Switch).length, elements(ro.page(), SelectField).length]).toEqual([0, 0]);

    const locked = await load({ ...empty, vaultAvailable: false });
    expect(renderToStaticMarkup(locked.page())).toContain("The credential vault is unavailable");
    locked.fetch.mockResolvedValueOnce(jsonRes({ ...empty, vaultAvailable: true }));
    button(locked.page(), "Refresh").onPress?.({} as never);
    await vi.waitFor(() => expect(renderToStaticMarkup(locked.page())).not.toContain("The credential vault is unavailable"));

    const bad = start(jsonRes({ ...ready, unexpectedSecret: "leak-value" }));
    await vi.waitFor(() => expect(renderToStaticMarkup(bad.page())).toContain("Could not load the push configuration."));
    expect(renderToStaticMarkup(bad.page())).not.toContain("leak-value");
    bad.fetch.mockResolvedValueOnce(jsonRes(empty));
    button(bad.page(), "Retry").onPress?.({} as never);
    await vi.waitFor(() => expect(renderToStaticMarkup(bad.page())).toContain("Offline push"));

    const denied = start(jsonRes({ code: "device_owner_control_required", error: "Owner required" }, 403));
    await vi.waitFor(() => expect(denied.page()).toBeNull());
    const transport = start(jsonRes({ code: "apns_secure_transport_required", error: "private" }, 403));
    await vi.waitFor(() => expect(renderToStaticMarkup(transport.page())).toContain("Manage push settings on the host or over a secure HTTPS connection."));
    expect(button(transport.page(), "Retry").isDisabled).toBeFalsy();
  });
});
