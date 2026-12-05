import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, ListBox, Select, Spinner, Switch } from "@heroui/react";
import type { ApnsPushConfigView, CloudP2pView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUSH_CONFIG_UPDATED_EVENT } from "./apns-api";
import { ApnsPushSection } from "./apns-push-section";
import { CLOUD_P2P_UPDATED_EVENT } from "./cloud-p2p-api";
import { SettingsList } from "./settings-layout";

const hooks = vi.hoisted(() => ({
  current: undefined as unknown[] | undefined,
  cursor: 0,
  effects: [] as Array<() => void>,
}));

// Drive the real control handlers in the Node test suite, and render their HeroUI output with React.
vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const cells = hooks.current;
      if (!cells) return actual.useState(initial as never);
      const i = hooks.cursor++;
      if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], (value: unknown) => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }];
    },
    useRef: (initial: unknown) => {
      if (!hooks.current) return actual.useRef(initial);
      return hooks.current[hooks.cursor++] ??= { current: initial };
    },
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      if (!hooks.current) return actual.useEffect(effect, deps);
      const cells = hooks.current;
      const i = hooks.cursor++;
      const previous = cells[i] as { deps: readonly unknown[]; cleanup?: () => void } | undefined;
      if (!previous || deps.some((value, k) => !Object.is(value, previous.deps[k]))) {
        hooks.effects.push(() => { previous?.cleanup?.(); cells[i] = { deps, cleanup: effect() }; });
      }
    },
  };
});
vi.mock("../../kulo-i18n", async (load) => {
  const actual = await load<typeof import("../../kulo-i18n")>();
  const t = (_zh: string, en: string) => en;
  return { ...actual, translate: t, useI18n: () => ({ t, language: "en", locale: "en" }) };
});

function mount<Args extends unknown[]>(render: (...args: Args) => ReactNode) {
  const cells: unknown[] = [];
  const rerender = (...args: Args) => {
    hooks.current = cells;
    hooks.cursor = 0;
    try { return render(...args); }
    finally { hooks.current = undefined; for (const effect of hooks.effects.splice(0)) effect(); }
  };
  return Object.assign(rerender, { unmount() {
    for (const cell of cells) {
      if (cell && typeof cell === "object" && "cleanup" in cell && typeof cell.cleanup === "function") cell.cleanup();
    }
  } });
}

function elements<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  if (Array.isArray(tree)) return tree.flatMap((item) => elements<P>(item, type));
  if (!isValidElement<{ children?: ReactNode; action?: ReactNode }>(tree)) return [];
  return [
    ...(tree.type === type ? [tree as ReactElement<P>] : []),
    ...elements<P>(tree.props.children, type), ...elements<P>(tree.props.action, type),
  ];
}
function button(tree: ReactNode, label: string) {
  const result = elements<ComponentProps<typeof Button>>(tree, Button).find((item) =>
    (item.props["aria-label"] ?? item.props.children) === label);
  if (!result) throw new Error(`Missing button ${label}`);
  return result.props;
}
function press(tree: ReactNode, label: string) { button(tree, label).onPress?.({} as never); }
function toggle(tree: ReactNode, label?: string) {
  const switches = elements<ComponentProps<typeof Switch>>(tree, Switch);
  const matched = label ? switches.find(item => item.props["aria-label"] === label) : switches[0];
  if (!matched) throw new Error(`Missing switch ${label ?? "(first)"}`);
  return matched.props;
}
function choice(tree: ReactNode) { return elements<ComponentProps<typeof Select>>(tree, Select)[0]!.props; }

const empty: ApnsPushConfigView = {
  canManageApnsCredentials: true,
  contentPreview: "title",
  vaultAvailable: true,
  pushRelayEnabled: false,
  relayPolicy: { enabled: false },
  registeredDevices: [],
};
const p2pOff: CloudP2pView = {
  enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true, hubGrantReady: false,
  vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0,
};
const ready: ApnsPushConfigView = {
  ...empty,
  pushRelayEnabled: true,
  relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" },
  registeredDevices: [
    { deviceId: "phone", deviceName: "Paired iPhone", environment: "sandbox", bundleId: "io.kulo.app", tokenPrefix: "01234567…", online: true, foreground: true, hasPushToStartToken: false, activeLiveActivityCount: 0, updatedAt: 1, route: "pushRelay", e2eeStatus: "ready" },
    { deviceId: "tablet", deviceName: "Paired iPad", environment: "production", bundleId: "io.kulo.app", tokenPrefix: "fedcba98…", online: false, foreground: false, hasPushToStartToken: false, activeLiveActivityCount: 0, updatedAt: 1, route: "pending", e2eeStatus: "missing" },
  ],
};
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const configPath = "/api/mobile/push/config";
const p2pPath = "/api/mobile/cloud/p2p/config";

function start(initial: Response, p2pInitial?: Response) {
  const pushFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(initial);
  const p2pFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    p2pInitial ? p2pInitial.clone() : response({ code: "not_found", error: "Not found" }, 404));
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === p2pPath ? p2pFetch(input, init) : pushFetch(input, init)) as typeof globalThis.fetch);
  let refreshRevision = 0;
  const page = mount(() => ApnsPushSection({ refreshRevision }));
  page();
  return { fetch: pushFetch, p2pFetch, page, refreshFromParent() { refreshRevision++; page(); } };
}
async function load(view: ApnsPushConfigView, p2p?: CloudP2pView) {
  const page = start(response(view), p2p ? response(p2p) : undefined);
  await vi.waitFor(() => {
    const html = renderToStaticMarkup(page.page());
    expect(html).toContain("Kulo Official Service (kulo.dev)");
    expect(html).not.toContain("Loading push configuration");
    if (p2p?.canManageCloudP2p) expect(html).toContain("P2P direct access");
  });
  return page;
}
function windowUpdates() {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  return Object.assign(
    () => target.dispatchEvent(new Event(PUSH_CONFIG_UPDATED_EVENT)),
    { p2p: () => target.dispatchEvent(new Event(CLOUD_P2P_UPDATED_EVENT)) },
  );
}
function deferFetch(fetch: ReturnType<typeof start>["fetch"]) {
  let finish!: (result: Response) => void;
  fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  return (data: unknown, status = 200) => finish(response(data, status));
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Kulo Official Service push settings", () => {
  it("loads official service preferences, places P2P direct access above offline push, and omits developer direct and debug clutter", async () => {
    const hiddenRoomId = Buffer.alloc(32, 0x42).toString("base64url");
    const { page, fetch, p2pFetch } = await load(empty, { ...p2pOff, roomId: hiddenRoomId, hubGrantReady: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(configPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    expect(p2pFetch).toHaveBeenCalledExactlyOnceWith(p2pPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    const tree = page(), html = renderToStaticMarkup(tree);
    for (const text of ["Kulo Official Service (kulo.dev)", "P2P direct access", "Offline push", "Lock screen preview"]) expect(html).toContain(text);
    expect(html.indexOf("P2P direct access")).toBeLessThan(html.indexOf("Offline push"));
    expect(html.indexOf("Offline push")).toBeLessThan(html.indexOf("Lock screen preview"));
    for (const text of ["Developer direct", "Direct settings", "iPhone and Apple Watch push", "Encrypted push", hiddenRoomId, "signal.kulo.dev", "Registered devices", "No devices registered for push.", "Unconfigured", "Key ID", "Bundle ID", ".p8", "<dl", "<ul", "chip__label"]) expect(html).not.toContain(text);
    expect(elements(tree, SettingsList)).toHaveLength(1);
    expect(elements(tree, Button)).toHaveLength(0);
    expect(toggle(tree, "P2P direct access").isSelected).toBe(false);
    expect(toggle(tree, "Offline push").isSelected).toBe(false);
    expect(choice(tree).value).toBe("title");
    expect(elements<ComponentProps<typeof ListBox.Item>>(tree, ListBox.Item).map(item => item.props.textValue)).toEqual(["Generic notification", "Title only", "Title and summary"]);
  });

  it("saves P2P direct access toggles, refreshes on cloud-p2p window events, surfaces errors, and hides the row on legacy 404 hosts", async () => {
    const announce = windowUpdates();
    const { page, p2pFetch } = await load(empty, p2pOff);
    for (const value of [true, false]) {
      p2pFetch.mockResolvedValueOnce(response({ ...p2pOff, enabled: value }));
      toggle(page(), "P2P direct access").onChange?.(value);
      expect(elements(page(), Spinner)).toHaveLength(1);
      await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
      expect(p2pFetch.mock.lastCall).toEqual([p2pPath, expect.objectContaining({ method: "PUT", body: JSON.stringify({ enabled: value }), redirect: "error" })]);
      expect(toggle(page(), "P2P direct access").isSelected).toBe(value);
    }
    p2pFetch.mockResolvedValueOnce(response({ ...p2pOff, enabled: true }));
    announce.p2p();
    await vi.waitFor(() => expect(toggle(page(), "P2P direct access").isSelected).toBe(true));
    p2pFetch.mockResolvedValueOnce(response({ code: "cluster_handover_in_progress", error: "private detail" }, 503));
    toggle(page(), "P2P direct access").onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Host handover is in progress. Try again shortly."));
    expect(renderToStaticMarkup(page())).not.toContain("private detail");
    expect(toggle(page(), "P2P direct access").isSelected).toBe(true);

    const legacy = await load(empty);
    expect(renderToStaticMarkup(legacy.page())).not.toContain("P2P direct access");
    expect(renderToStaticMarkup(legacy.page())).toContain("Offline push");
    expect(elements(legacy.page(), Switch)).toHaveLength(1);
  });

  it("restores keyboard focus to the P2P and offline push switches when saving drops focus to body, without stealing user-moved focus", async () => {
    const { page, fetch, p2pFetch } = await load(empty, p2pOff);
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 1; });

    const body = {};
    const other = {};
    const ownerDocument: { body: object; activeElement: object } = { body, activeElement: body };
    const attachInput = (label: string) => {
      const ref = toggle(page(), label).inputRef;
      if (!ref || typeof ref === "function") throw new Error(`Missing inputRef for ${label}`);
      const focus = vi.fn(() => { ownerDocument.activeElement = input; });
      const input = { focus, disabled: false, isConnected: true, ownerDocument } as unknown as HTMLInputElement;
      ref.current = input;
      return { focus, input };
    };

    const p2pInput = attachInput("P2P direct access");
    const pushInput = attachInput("Offline push");

    ownerDocument.activeElement = p2pInput.input;
    const finishP2p = deferFetch(p2pFetch);
    toggle(page(), "P2P direct access").onChange?.(true);
    ownerDocument.activeElement = body;
    finishP2p({ ...p2pOff, enabled: true });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(p2pInput.input);

    ownerDocument.activeElement = pushInput.input;
    const finishPush = deferFetch(fetch);
    toggle(page(), "Offline push").onChange?.(true);
    ownerDocument.activeElement = body;
    finishPush({ ...empty, pushRelayEnabled: true, relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" } });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(pushInput.input);

    ownerDocument.activeElement = p2pInput.input;
    const finishTabbed = deferFetch(p2pFetch);
    toggle(page(), "P2P direct access").onChange?.(false);
    ownerDocument.activeElement = other;
    finishTabbed({ ...p2pOff, enabled: false });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(other);

    ownerDocument.activeElement = body;
    fetch.mockResolvedValueOnce(response(empty));
    toggle(page(), "Offline push").onChange?.(false);
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
  });

  it.each(["window event", "parent revision"])("refreshes preferences on a %s", async source => {
    const announce = windowUpdates();
    const { page, fetch, refreshFromParent } = await load(empty);
    const finish = deferFetch(fetch);
    if (source === "parent revision") refreshFromParent();
    else announce();
    expect(fetch.mock.lastCall).toEqual([configPath, expect.objectContaining({ method: "GET" })]);
    expect(toggle(page()).isDisabled).toBe(false);
    finish({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => expect(toggle(page()).isSelected).toBe(true));
    expect(choice(page()).value).toBe("full");
    expect(renderToStaticMarkup(page())).not.toContain("Paired iPhone");
    expect(renderToStaticMarkup(page())).not.toContain("Registered devices");
  });

  it("switches to read-only notice when host revokes write access and restores controls when access returns", async () => {
    const announce = windowUpdates();
    const { page, fetch } = await load(ready);
    fetch.mockResolvedValueOnce(response({ ...ready, canManageApnsCredentials: false }));
    announce();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("This connection is read-only."));
    expect(elements(page(), Switch)).toHaveLength(0);
    expect(elements(page(), Select)).toHaveLength(0);
    fetch.mockResolvedValueOnce(response(ready));
    announce();
    await vi.waitFor(() => expect(elements(page(), Switch)).toHaveLength(1));
  });

  it("ignores superseded responses and stops listening and reading on unmount", async () => {
    const announce = windowUpdates();
    const { page, fetch } = await load(empty);
    const older = deferFetch(fetch);
    announce();
    const oldSignal = fetch.mock.lastCall?.[1]?.signal;
    fetch.mockResolvedValueOnce(response({ ...ready, contentPreview: "full" }));
    announce();
    expect(oldSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(choice(page()).value).toBe("full"));
    older({ code: "device_owner_control_required", error: "Owner required" }, 403);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(choice(page()).value).toBe("full");
    const last = deferFetch(fetch);
    announce();
    const lastSignal = fetch.mock.lastCall?.[1]?.signal;
    page.unmount();
    expect(lastSignal?.aborted).toBe(true);
    announce();
    expect(fetch).toHaveBeenCalledTimes(4);
    last(empty);
  });

  it("prevents an older read from replacing a saved preference and reconciles once after events during the write", async () => {
    const announce = windowUpdates();
    const { page, fetch } = await load(empty);
    const older = deferFetch(fetch);
    announce();
    const oldSignal = fetch.mock.lastCall?.[1]?.signal;
    const save = deferFetch(fetch);
    choice(page()).onChange?.("full");
    expect(oldSignal?.aborted).toBe(true);
    announce();
    announce();
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "GET", "PUT"]);
    const final = deferFetch(fetch);
    save({ ...empty, contentPreview: "full" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    older(empty);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(choice(page()).value).toBe("full");
    final({ ...ready, contentPreview: "full" });
    await vi.waitFor(() => expect(toggle(page()).isSelected).toBe(true));
    expect(renderToStaticMarkup(page())).not.toContain("Paired iPhone");
  });

  it.each(["connection_vault_key_missing", "connection_vault_corrupt"])("shows host credential-vault guidance for %s", async code => {
    const { page, fetch } = await load(ready);
    fetch.mockResolvedValueOnce(response({ error: "private detail", code }, 503));
    toggle(page()).onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Check or unlock the local credential vault on the host and try again."));
    expect(renderToStaticMarkup(page())).not.toContain("private detail");
  });

  it("saves both directions of the offline push switch and global preview", async () => {
    const { page, fetch } = await load(empty);
    for (const value of [true, false]) {
      fetch.mockResolvedValueOnce(response({ ...empty, pushRelayEnabled: value, relayPolicy: value ? { enabled: true, origin: "https://push-relay.kulo.dev" } : { enabled: false } }));
      toggle(page()).onChange?.(value);
      expect(elements(page(), Spinner)).toHaveLength(1);
      await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
      expect(fetch.mock.lastCall).toEqual([configPath, expect.objectContaining({ method: "PUT", body: JSON.stringify({ pushRelayEnabled: value }), redirect: "error" })]);
      expect(toggle(page()).isSelected).toBe(value);
    }
    for (const value of ["none", "full", "title"] as const) {
      fetch.mockResolvedValueOnce(response({ ...empty, contentPreview: value }));
      choice(page()).onChange?.(value);
      expect(elements(page(), Spinner)).toHaveLength(1);
      await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
      expect(fetch.mock.lastCall).toEqual([configPath, expect.objectContaining({ method: "PUT", body: JSON.stringify({ contentPreview: value }) })]);
      expect(choice(page()).value).toBe(value);
    }
  });

  it("disables both preferences while saving and keeps the server-confirmed values after a failed write", async () => {
    const { page, fetch } = await load(empty);
    let finishRelay!: (value: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finishRelay = resolve; }));
    toggle(page()).onChange?.(true);
    expect(toggle(page()).isSelected).toBe(false);
    expect(toggle(page()).isDisabled).toBe(true);
    expect(choice(page()).isDisabled).toBe(true);
    choice(page()).onChange?.("full");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(elements(page(), Spinner)).toHaveLength(1);
    finishRelay(response({ ...ready, contentPreview: "full" }));
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect([toggle(page()).isSelected, choice(page()).value]).toEqual([true, "full"]);
    fetch.mockResolvedValueOnce(response({ code: "failed", error: "private failure" }, 500));
    toggle(page()).onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Could not save push settings"));
    expect(toggle(page()).isSelected).toBe(true);
    expect(choice(page()).isDisabled).toBe(false);
    expect(renderToStaticMarkup(page())).not.toContain("private failure");
  });

  it("shows read-only guidance on a read-only connection without rendering controls or registered devices", async () => {
    const readOnly = { ...ready, canManageApnsCredentials: false };
    const { page } = await load(readOnly);
    const tree = page(), html = renderToStaticMarkup(tree);
    expect(html).toContain("This connection is read-only. Manage push settings on the host or over a secure HTTPS connection.");
    for (const item of ["Developer direct", "Direct settings", "Registered devices", "Paired iPhone"]) expect(html).not.toContain(item);
    for (const control of [Switch, Select]) expect(elements(tree, control)).toHaveLength(0);
  });

  it("shows vault unavailable warning and permits refreshing after unlock", async () => {
    const { page, fetch } = await load({ ...empty, vaultAvailable: false, vaultError: "connection_vault_locked" });
    expect(renderToStaticMarkup(page())).toContain("The credential vault is unavailable");
    fetch.mockResolvedValueOnce(response({ ...empty, vaultAvailable: true }));
    press(page(), "Refresh");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).not.toContain("The credential vault is unavailable"));
  });

  it("rejects malformed responses without rendering extra fields and recovers on retry", async () => {
    const { page, fetch } = start(response({ ...ready, unexpectedSecret: "leak-value" }));
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Could not load the push configuration."));
    expect(renderToStaticMarkup(page())).not.toContain("leak-value");
    fetch.mockResolvedValueOnce(response(empty));
    press(page(), "Retry");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Offline push"));
  });

  it("omits the whole section when the Hub denies owner control", async () => {
    const { page } = start(response({ code: "device_owner_control_required", error: "Owner required" }, 403));
    await vi.waitFor(() => expect(page()).toBeNull());
    const otherStatus = start(response({ code: "device_owner_control_required", error: "Server failed" }, 500));
    await vi.waitFor(() => expect(renderToStaticMarkup(otherStatus.page())).toContain("Could not load the push configuration."));
  });

  it("offers secure-connection guidance and a retry when the first read is denied for its transport", async () => {
    const { page } = start(response({ code: "apns_secure_transport_required", error: "private detail" }, 403));
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Manage push settings on the host or over a secure HTTPS connection."));
    expect(button(page(), "Retry").isDisabled).toBeFalsy();
  });
});
