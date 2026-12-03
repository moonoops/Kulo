import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Input, ListBox, Select, Spinner, Switch, TextField } from "@heroui/react";
import type { ApnsPushConfigView, CloudP2pView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { PUSH_CONFIG_UPDATED_EVENT } from "./apns-api";
import { ApnsConfigEditor, ApnsPushSection } from "./apns-push-section";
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
    useId: () => hooks.current ? "test-form" : actual.useId(),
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
function confirm(tree: ReactNode) { return elements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!.props; }
function toggle(tree: ReactNode, label?: string) {
  const switches = elements<ComponentProps<typeof Switch>>(tree, Switch);
  const matched = label ? switches.find(item => item.props["aria-label"] === label) : switches[0];
  if (!matched) throw new Error(`Missing switch ${label ?? "(first)"}`);
  return matched.props;
}
function choice(tree: ReactNode) { return elements<ComponentProps<typeof Select>>(tree, Select)[0]!.props; }

const empty: ApnsPushConfigView = {
  enabled: false, configured: false, ready: false, keyScope: "both", sandboxReady: false, productionReady: false, source: "none",
  bundleId: "io.kulo.app", hasPrivateKey: false, canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true, registeredDevices: [],
};
const p2pOff: CloudP2pView = {
  enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true, hubGrantReady: false,
  vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0,
};
const ready: ApnsPushConfigView = {
  ...empty, configured: true, enabled: true, ready: true, sandboxReady: true, productionReady: true, source: "vault",
  keyId: "A123456789", teamId: "T123456789", hasPrivateKey: true, keyFingerprint: "987654abcdef",
  proxyUrl: "https://proxy.test:8080", hasProxyAuth: true,
  registeredDevices: [
    { deviceId: "phone", deviceName: "Paired iPhone", environment: "sandbox", bundleId: empty.bundleId, tokenPrefix: "01234567…", online: true, foreground: true, hasPushToStartToken: true, activeLiveActivityCount: 2, updatedAt: 1 },
    { deviceId: "tablet", deviceName: "Paired iPad", environment: "production", bundleId: empty.bundleId, tokenPrefix: "fedcba98…", online: false, foreground: false, hasPushToStartToken: false, activeLiveActivityCount: 0, updatedAt: 1 },
  ],
};
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const configPath = "/api/mobile/push/config";
const p2pPath = "/api/mobile/cloud/p2p/config";
const pem = ["-----BEGIN PRIVATE KEY-----", btoa("synthetic-ui-fixture"), "-----END PRIVATE KEY-----"].join("\n");
const upload = (value: string) => new File([value], "sample.p8");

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
function openEditor(page: () => ReactNode) {
  const headerAction = elements<ComponentProps<typeof Button>>(page(), Button).find(node =>
    node.props.children === "Developer direct" || node.props.children === "Direct settings");
  if (!headerAction) throw new Error("Missing direct settings action");
  headerAction.props.onPress?.({} as never);
  const renderEditor = mount(ApnsConfigEditor);
  const editor = () => {
    const [element] = elements<ComponentProps<typeof ApnsConfigEditor>>(page(), ApnsConfigEditor);
    if (!element) throw new Error("Editor is closed");
    return renderEditor(element.props);
  };
  // Render the form body directly because server-side React does not mount dialog portals.
  const form = () => elements<ComponentProps<"form">>(editor(), "form")[0]!;
  return {
    render: editor,
    html: () => renderToStaticMarkup(form()),
    submit: () => form().props.onSubmit?.({ preventDefault() {} } as never),
    keyDown: (key: string, keyCode: number, isComposing: boolean) => {
      const preventDefault = vi.fn();
      form().props.onKeyDown?.({ key, keyCode, nativeEvent: { isComposing }, preventDefault } as never);
      return preventDefault;
    },
    field: (label: string) => elements<ComponentProps<typeof TextField>>(editor(), TextField).find((node) =>
      renderToStaticMarkup(node).includes(`>${label}</label>`))!.props,
    proxy: (value: string) => {
      const ref = elements<ComponentProps<typeof Input>>(editor(), Input).find((node) => node.props.placeholder === "http://proxy:8080")!.props.ref;
      if (!ref || typeof ref === "function") throw new Error("Missing proxy input ref");
      ref.current = { value } as HTMLInputElement;
    },
    paste: (text: string) => elements<ComponentProps<typeof Input>>(editor(), Input).find((node) => node.props.onPaste)!.props
      .onPaste!({ preventDefault() {}, clipboardData: { getData: () => text } } as never),
    pick: (file: File) => elements<ComponentProps<"input">>(editor(), "input")[0]!.props
      .onChange!({ currentTarget: { value: "", files: [file] } } as never),
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Kulo Official Service push settings", () => {
  it("loads the global preferences, places P2P direct access above offline push, omits debug clutter, and keeps signing and proxy fields inside the direct configuration form", async () => {
    const hiddenRoomId = Buffer.alloc(32, 0x42).toString("base64url");
    const { page, fetch, p2pFetch } = await load(empty, { ...p2pOff, roomId: hiddenRoomId, hubGrantReady: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(configPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    expect(p2pFetch).toHaveBeenCalledExactlyOnceWith(p2pPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    const tree = page(), html = renderToStaticMarkup(tree);
    for (const text of ["Kulo Official Service (kulo.dev)", "Developer direct", "P2P direct access", "Offline push", "Lock screen preview"]) expect(html).toContain(text);
    expect(html.indexOf("P2P direct access")).toBeLessThan(html.indexOf("Offline push"));
    expect(html.indexOf("Offline push")).toBeLessThan(html.indexOf("Lock screen preview"));
    for (const text of ["iPhone and Apple Watch push", "Encrypted push", hiddenRoomId, "signal.kulo.dev", "Registered devices", "No devices registered for push.", "Unconfigured", "Key ID", "Bundle ID", ".p8", "<dl", "<ul", "chip__label"]) expect(html).not.toContain(text);
    expect(elements(tree, SettingsList)).toHaveLength(1);
    expect(toggle(tree, "P2P direct access").isSelected).toBe(false);
    expect(toggle(tree, "Offline push").isSelected).toBe(false);
    expect(choice(tree).value).toBe("title");
    expect(elements<ComponentProps<typeof ListBox.Item>>(tree, ListBox.Item).map(item => item.props.textValue)).toEqual(["Generic notification", "Title only", "Title and summary"]);
    const editor = openEditor(page);
    for (const label of ["Key ID", "Team ID", "Bundle ID", "Key scope", "Apple signing key (.p8)", "Proxy URL (optional)", "Choose .p8 file"]) expect(editor.html()).toContain(label);
    expect(editor.html()).toContain('type="file" class="hidden"');
    expect(editor.html()).not.toContain("Lock screen preview");
    expect(editor.html()).not.toContain("Clear direct configuration");
    expect(toggle(editor.render()).isSelected).toBe(false);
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

    // 1. P2P switch focused before Space -> browser drops activeElement to body while disabled -> restored
    ownerDocument.activeElement = p2pInput.input;
    const finishP2p = deferFetch(p2pFetch);
    toggle(page(), "P2P direct access").onChange?.(true);
    ownerDocument.activeElement = body;
    finishP2p({ ...p2pOff, enabled: true });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(p2pInput.input);

    // 2. Offline push switch focused before Space -> browser drops activeElement to body while disabled -> restored
    ownerDocument.activeElement = pushInput.input;
    const finishPush = deferFetch(fetch);
    toggle(page(), "Offline push").onChange?.(true);
    ownerDocument.activeElement = body;
    finishPush({ ...empty, pushRelayEnabled: true });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(pushInput.input);

    // 3. User Tabs away during save -> activeElement is another element -> must NOT steal focus
    ownerDocument.activeElement = p2pInput.input;
    const finishTabbed = deferFetch(p2pFetch);
    toggle(page(), "P2P direct access").onChange?.(false);
    ownerDocument.activeElement = other;
    finishTabbed({ ...p2pOff, enabled: false });
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(p2pInput.focus).toHaveBeenCalledTimes(1);
    expect(ownerDocument.activeElement).toBe(other);

    // 4. Triggered while unfocused -> must NOT pull focus onto switch
    ownerDocument.activeElement = body;
    fetch.mockResolvedValueOnce(response({ ...empty, pushRelayEnabled: false }));
    toggle(page(), "Offline push").onChange?.(false);
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect(pushInput.focus).toHaveBeenCalledTimes(1);
  });

  it.each(["window event", "parent revision"])("refreshes preferences on a %s while preserving the open editor and its draft", async source => {
    const announce = windowUpdates();
    const { page, fetch, refreshFromParent } = await load(ready);
    expect(renderToStaticMarkup(page())).not.toContain("Paired iPhone");
    expect(renderToStaticMarkup(page())).not.toContain("Registered devices");
    const editor = openEditor(page);
    editor.field("Bundle ID").onChange?.("io.kulo.draft");
    editor.paste(pem);
    const finish = deferFetch(fetch);
    if (source === "parent revision") refreshFromParent();
    else announce();
    expect(fetch.mock.lastCall).toEqual([configPath, expect.objectContaining({ method: "GET" })]);
    expect(toggle(page()).isDisabled).toBe(false);
    expect(editor.field("Bundle ID").value).toBe("io.kulo.draft");
    finish({ ...ready, pushRelayEnabled: true, bundleId: "io.kulo.updated", registeredDevices: [] });
    await vi.waitFor(() => expect(toggle(page()).isSelected).toBe(true));
    expect(editor.field("Bundle ID").value).toBe("io.kulo.draft");
    expect(editor.html()).toContain("New key selected");
    press(editor.render(), "Cancel");
    expect(openEditor(page).field("Bundle ID").value).toBe("io.kulo.updated");
  });

  it("keeps the editor open while reading and dismisses it if the host revokes write access", async () => {
    const announce = windowUpdates();
    const { page, fetch } = await load(ready);
    openEditor(page);
    fetch.mockResolvedValueOnce(response({ ...ready, contentPreview: "full" }));
    announce();
    await vi.waitFor(() => expect(choice(page()).value).toBe("full"));
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(1);
    fetch.mockResolvedValueOnce(response({ ...ready, canManageApnsCredentials: false }));
    announce();
    await vi.waitFor(() => expect(elements(page(), ApnsConfigEditor)).toHaveLength(0));
    expect(renderToStaticMarkup(page())).toContain("This connection is read-only.");
    fetch.mockResolvedValueOnce(response(ready));
    announce();
    await vi.waitFor(() => expect(elements(page(), Switch)).toHaveLength(1));
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(0);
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
    final({ ...ready, pushRelayEnabled: true, contentPreview: "full" });
    await vi.waitFor(() => expect(toggle(page()).isSelected).toBe(true));
    expect(renderToStaticMarkup(page())).not.toContain("Paired iPhone");
  });

  it("retains the direct form and its save error while applying a deferred update after a failed write", async () => {
    const announce = windowUpdates();
    const { page, fetch, refreshFromParent } = await load(ready);
    const editor = openEditor(page);
    editor.field("Bundle ID").onChange?.("io.kulo.draft");
    const save = deferFetch(fetch);
    editor.submit();
    announce();
    refreshFromParent();
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "PUT"]);
    fetch.mockResolvedValueOnce(response({ ...ready, contentPreview: "none" }));
    save({ code: "cluster_handover_in_progress", error: "private detail" }, 503);
    await vi.waitFor(() => expect(choice(page()).value).toBe("none"));
    expect(editor.field("Bundle ID").value).toBe("io.kulo.draft");
    expect(editor.html()).toContain("Host handover is in progress. Try again shortly.");
    expect(editor.html()).not.toContain("private detail");
    expect(button(editor.render(), "Save").isDisabled).toBe(false);
  });

  it("discards the queued refresh if a direct save finishes after leaving the section", async () => {
    const announce = windowUpdates();
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    const older = deferFetch(fetch);
    announce();
    const oldSignal = fetch.mock.lastCall?.[1]?.signal;
    const save = deferFetch(fetch);
    editor.submit();
    announce();
    page.unmount();
    expect(oldSignal?.aborted).toBe(true);
    save(ready);
    older(empty);
    await new Promise<void>(resolve => setImmediate(resolve));
    announce();
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "GET", "PUT"]);
  });

  it.each(["connection_vault_key_missing", "connection_vault_corrupt"])("shows host credential-vault guidance for %s", async code => {
    const { page, fetch } = await load(ready);
    fetch.mockResolvedValueOnce(response({ error: "private detail", code }, 503));
    toggle(page()).onChange?.(true);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Check or unlock the local credential vault on the host and try again."));
    expect(renderToStaticMarkup(page())).not.toContain("private detail");
  });

  it("blocks implicit submission for composition Enter and keyCode 229, and allows ordinary Enter", async () => {
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    const enter = (keyCode: number, composing: boolean) => {
      const prevented = editor.keyDown("Enter", keyCode, composing);
      if (!prevented.mock.calls.length) editor.submit();
      return prevented;
    };
    expect(enter(13, true)).toHaveBeenCalledOnce();
    expect(enter(229, false)).toHaveBeenCalledOnce();
    expect(editor.keyDown("ArrowDown", 229, true)).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(response(ready));
    expect(enter(13, false)).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(elements(page(), ApnsConfigEditor)).toHaveLength(0));
    expect(fetch.mock.calls.map(call => call[1]?.method)).toEqual(["GET", "PUT"]);
  });

  it("saves both directions of the offline push switch with only its boolean, and saves global preview without a signing key", async () => {
    const { page, fetch } = await load(empty);
    for (const value of [true, false]) {
      fetch.mockResolvedValueOnce(response({ ...empty, pushRelayEnabled: value }));
      toggle(page()).onChange?.(value);
      expect(elements(page(), Spinner)).toHaveLength(1);
      expect(elements(page(), ConfirmDialog)).toHaveLength(0);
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
    finishRelay(response({ ...empty, pushRelayEnabled: true, contentPreview: "full" }));
    await vi.waitFor(() => expect(elements(page(), Spinner)).toHaveLength(0));
    expect([toggle(page()).isSelected, choice(page()).value]).toEqual([true, "full"]);
    fetch.mockResolvedValueOnce(response({ code: "failed", error: "private failure" }, 500));
    toggle(page()).onChange?.(false);
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Could not save push settings"));
    expect(toggle(page()).isSelected).toBe(true);
    expect(choice(page()).isDisabled).toBe(false);
    expect(renderToStaticMarkup(page())).not.toContain("private failure");
  });

  it("shows read-only guidance on a read-only connection without rendering credentials or a registered-devices list", async () => {
    const readOnly = { ...ready, canManageApnsCredentials: false };
    const { page } = await load(readOnly);
    const tree = page(), html = renderToStaticMarkup(tree);
    expect(html).toContain("This connection is read-only. Manage push settings on the host or over a secure HTTPS connection.");
    for (const item of ["Direct settings", "Clear direct configuration", "Registered devices", "Paired iPhone", ready.bundleId, ready.keyId, ready.teamId, ready.proxyUrl]) expect(html).not.toContain(item);
    for (const control of [ApnsConfigEditor, ConfirmDialog, Switch, Select]) expect(elements(tree, control)).toHaveLength(0);
  });

  it("validates the IDs and signing key, preserves multiline paste, and keeps global settings and secrets out of the direct form response", async () => {
    const { page, fetch } = await load(empty);
    const editor = openEditor(page);
    editor.submit();
    expect(editor.html()).toContain("Key ID must contain 10");
    editor.field("Key ID").onChange?.(ready.keyId!);
    editor.submit();
    expect(editor.html()).toContain("Team ID must contain 10");
    editor.field("Team ID").onChange?.(ready.teamId!);
    editor.submit();
    expect(editor.html()).toContain("Choose or paste an Apple APNs .p8");
    editor.paste("unrelated text");
    expect(button(editor.render(), "Save").isDisabled).toBe(true);
    editor.paste(["-----BEGIN PRIVATE KEY-----", "A".repeat(8192), "-----END PRIVATE KEY-----"].join("\n"));
    expect(button(editor.render(), "Save").isDisabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    editor.paste(pem.replaceAll("\n", "\r\n"));
    expect(editor.html()).toContain("New key selected");
    expect(editor.html()).not.toContain(btoa("synthetic-ui-fixture"));
    toggle(editor.render()).onChange?.(true);
    choice(editor.render()).onChange?.("sandbox");
    fetch.mockResolvedValueOnce(response({ ...ready, keyScope: "sandbox" }));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Direct configuration saved."));
    const options = fetch.mock.calls[1]![1]!;
    expect(options.method).toBe("PUT");
    expect(options.redirect).toBe("error");
    const body = JSON.parse(String(options.body));
    expect(body.privateKeyPem === pem).toBe(true);
    expect(Object.keys(body).sort()).toEqual(["bundleId", "enabled", "keyId", "keyScope", "privateKeyPem", "teamId"]);
    expect(body).toMatchObject({ keyId: ready.keyId, teamId: ready.teamId, bundleId: empty.bundleId, keyScope: "sandbox", enabled: true });
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(0);
    const reopened = openEditor(page);
    expect(reopened.html()).toContain("Saved signing key");
    expect(reopened.html()).toContain(ready.keyFingerprint!);
    expect(reopened.html()).not.toContain(btoa("synthetic-ui-fixture"));
  });

  it("validates .p8 file extension and the 8 KiB limit before reading and keeps saved proxy credentials on key replacement", async () => {
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    for (const file of [upload("x".repeat(8193)), new File([pem], "wrong.txt")]) {
      const read = vi.spyOn(file, "text");
      editor.pick(file);
      expect(read).not.toHaveBeenCalled();
      expect(button(editor.render(), "Save").isDisabled).toBe(true);
    }
    editor.pick(upload(pem));
    await vi.waitFor(() => expect(editor.html()).toContain("New key selected"));
    fetch.mockResolvedValueOnce(response(ready));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Direct configuration saved."));
    const body = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    expect(body.privateKeyPem === pem).toBe(true);
    expect(body).not.toHaveProperty("proxyUrl");
  });

  it("validates proxy replacements, displays only the returned origin in the modal, and explicitly clears a removed proxy", async () => {
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    for (const invalid of ["socks5://proxy.test", "https://proxy.test/private", "https://proxy.test?x=y"]) {
      editor.proxy(invalid);
      editor.submit();
      expect(editor.html()).toContain("Enter an HTTP or HTTPS proxy");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    const nextProxy = "https://fixture-user:fixture-word@new-proxy.test";
    const publicView = { ...ready, proxyUrl: "https://new-proxy.test", hasProxyAuth: true };
    editor.proxy(nextProxy);
    fetch.mockResolvedValueOnce(response(publicView));
    editor.submit();
    await vi.waitFor(() => expect(elements(page(), ApnsConfigEditor)).toHaveLength(0));
    const request = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    expect(request.proxyUrl === nextProxy).toBe(true);
    expect(request).not.toHaveProperty("privateKeyPem");
    expect(renderToStaticMarkup(page())).not.toContain("fixture-word");
    const again = openEditor(page);
    expect(again.html()).toContain(publicView.proxyUrl);
    expect(again.html()).not.toContain("fixture-user");
    again.proxy("");
    fetch.mockResolvedValueOnce(response({ ...ready, proxyUrl: undefined, hasProxyAuth: false }));
    again.submit();
    await vi.waitFor(() => expect(elements(page(), ApnsConfigEditor)).toHaveLength(0));
    expect(JSON.parse(String(fetch.mock.calls[2]![1]!.body)).proxyUrl).toBeNull();
  });

  it("shows vault and configuration errors, permits refreshing after unlock, and permits disabling incomplete direct credentials", async () => {
    const { page, fetch } = await load({ ...empty, enabled: true, vaultAvailable: false, vaultError: "connection_vault_locked", lastConfigError: "InvalidProviderToken" });
    expect(renderToStaticMarkup(page())).toContain("The credential vault is unavailable");
    expect(renderToStaticMarkup(page())).toContain("InvalidProviderToken");
    fetch.mockResolvedValueOnce(response({ ...empty, enabled: true, vaultAvailable: true, lastConfigError: "InvalidProviderToken" }));
    press(page(), "Refresh");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).not.toContain("The credential vault is unavailable"));
    const editor = openEditor(page);
    toggle(editor.render()).onChange?.(false);
    fetch.mockResolvedValueOnce(response(empty));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Direct configuration saved."));
    expect(JSON.parse(String(fetch.mock.calls[2]![1]!.body))).toEqual({ enabled: false });
  });

  it("confirms clear inside the editor, supports cancel, and applies the returned global preferences", async () => {
    const { page, fetch } = await load({ ...ready, pushRelayEnabled: true, contentPreview: "full" });
    const headerFocus = vi.fn(), headerRef = button(page(), "Direct settings").ref;
    if (!headerRef || typeof headerRef === "function") throw new Error("Missing direct settings button ref");
    const body = {};
    headerRef.current = { focus: headerFocus, ownerDocument: { body, activeElement: body } } as unknown as HTMLButtonElement;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 1; });
    press(openEditor(page).render(), "Cancel");
    expect(headerFocus).not.toHaveBeenCalled();
    const editor = openEditor(page);
    const label = "Clear direct configuration";
    expect(button(editor.render(), label).variant).toBe("danger-soft");
    press(editor.render(), label);
    expect(confirm(editor.render()).open).toBe(true);
    expect(renderToStaticMarkup(<>{confirm(editor.render()).description}</>)).toContain("remove its saved signing key and proxy credentials");
    confirm(editor.render()).onCancel();
    expect(confirm(editor.render()).open).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    press(editor.render(), label);
    fetch.mockResolvedValueOnce(response({ ...empty, pushRelayEnabled: true, contentPreview: "full", registeredDevices: ready.registeredDevices }));
    confirm(editor.render()).onConfirm();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Direct configuration cleared."));
    expect(fetch.mock.calls[1]).toEqual([configPath, expect.objectContaining({ method: "DELETE", redirect: "error" })]);
    expect(renderToStaticMarkup(page())).toContain("Developer direct");
    expect(headerFocus).toHaveBeenCalledOnce();
    expect(renderToStaticMarkup(page())).not.toContain("Paired iPhone");
    expect([toggle(page()).isSelected, choice(page()).value]).toEqual([true, "full"]);
  });

  it("rejects a response containing proxy userinfo without rendering its value and recovers on refresh", async () => {
    const { page, fetch } = start(response({ ...ready, proxyUrl: "https://test-user:example@proxy.test" }));
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Could not load the push configuration."));
    expect(renderToStaticMarkup(page())).not.toContain("test-user");
    fetch.mockResolvedValueOnce(response(empty));
    press(page(), "Retry");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Developer direct"));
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
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(0);
  });
});
