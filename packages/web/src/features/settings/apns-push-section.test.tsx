import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Input, Select, Switch, TextField } from "@heroui/react";
import type { ApnsPushConfigView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { ApnsConfigEditor, ApnsPushSection } from "./apns-push-section";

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

function mount(render: () => ReactNode) {
  const cells: unknown[] = [];
  return () => {
    hooks.current = cells;
    hooks.cursor = 0;
    try { return render(); }
    finally { hooks.current = undefined; for (const effect of hooks.effects.splice(0)) effect(); }
  };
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
    renderToStaticMarkup(<>{item.props.children}</>).includes(label));
  if (!result) throw new Error(`Missing button ${label}`);
  return result.props;
}
function press(tree: ReactNode, label: string) { button(tree, label).onPress?.({} as never); }

const empty: ApnsPushConfigView = {
  enabled: false, configured: false, ready: false, keyScope: "both", sandboxReady: false, productionReady: false, source: "none",
  bundleId: "io.kulo.app", hasPrivateKey: false, canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true, registeredDevices: [],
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
const pem = ["-----BEGIN PRIVATE KEY-----", btoa("synthetic-ui-fixture"), "-----END PRIVATE KEY-----"].join("\n");
const upload = (value: string) => new File([value], "sample.p8");

function start(initial: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(initial);
  vi.stubGlobal("fetch", fetch);
  const page = mount(ApnsPushSection);
  page();
  return { fetch, page };
}
async function load(view: ApnsPushConfigView) {
  const page = start(response(view));
  await vi.waitFor(() => expect(renderToStaticMarkup(page.page())).toContain("Registered iOS devices"));
  return page;
}
function openEditor(page: () => ReactNode) {
  press(page(), "Configure push");
  const [element] = elements<ComponentProps<typeof ApnsConfigEditor>>(page(), ApnsConfigEditor);
  if (!element) throw new Error("Editor is closed");
  const editor = mount(() => ApnsConfigEditor(element.props));
  // Render the form body directly because server-side React does not mount dialog portals.
  const form = () => elements<ComponentProps<"form">>(editor(), "form")[0]!;
  return {
    render: editor,
    html: () => renderToStaticMarkup(form()),
    submit: () => form().props.onSubmit?.({ preventDefault() {} } as never),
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

describe("desktop iOS push settings", () => {
  it("loads the unconfigured state, starts with private message bodies hidden, and disables testing until ready", async () => {
    const { page, fetch } = await load(empty);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(configPath, expect.objectContaining({ method: "GET", redirect: "error", signal: expect.any(AbortSignal) }));
    expect(renderToStaticMarkup(page())).toContain("Unconfigured");
    expect(renderToStaticMarkup(page())).toContain("No devices have registered for push.");
    expect(button(page(), "Send test push").isDisabled).toBe(true);
    const editor = openEditor(page);
    const html = editor.html();
    for (const label of ["Key ID", "Team ID", "Bundle ID", "Key scope", "Lock screen preview", "Apple signing key (.p8)", "Proxy URL (optional)", "Choose .p8 file"]) expect(html).toContain(label);
    expect(html).toContain('type="file" class="hidden"');
    expect(elements<ComponentProps<typeof Select>>(editor.render(), Select).map((node) => node.props.value)).toEqual(["both", "title"]);
    expect(elements<ComponentProps<typeof Switch>>(editor.render(), Switch)[0]?.props.isSelected).toBe(false);
  });

  it("keeps credential entry and deletion off a read-only desktop connection while allowing an owner test", async () => {
    const { page } = await load({ ...ready, canManageApnsCredentials: false });
    const html = renderToStaticMarkup(page());
    for (const item of ["This connection is read-only", "secure HTTPS", ready.bundleId, ready.keyId, ready.teamId, ready.proxyUrl]) expect(html).toContain(item);
    for (const item of ["Configure push", "Clear configuration", 'type="file"', 'type="password"']) expect(html).not.toContain(item);
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(0);
    expect(elements(page(), ConfirmDialog)).toHaveLength(0);
    expect(button(page(), "Send test push to all devices").isDisabled).toBe(false);
  });

  it("validates the IDs and private key, saves a multiline paste, and only renders public settings after save", async () => {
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
    expect(fetch).toHaveBeenCalledTimes(1);

    editor.paste(pem.replaceAll("\n", "\r\n"));
    expect(editor.html()).toContain("New key selected");
    expect(editor.html()).not.toContain(btoa("synthetic-ui-fixture"));
    elements<ComponentProps<typeof Switch>>(editor.render(), Switch)[0]!.props.onChange?.(true);
    elements<ComponentProps<typeof Select>>(editor.render(), Select)[0]!.props.onChange?.("sandbox");
    elements<ComponentProps<typeof Select>>(editor.render(), Select)[1]!.props.onChange?.("none");
    fetch.mockResolvedValueOnce(response({ ...ready, keyScope: "sandbox", contentPreview: "none" }));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Push configuration saved."));
    expect(fetch.mock.calls[1]![0]).toBe(configPath);
    const options = fetch.mock.calls[1]![1]!;
    expect(options.method).toBe("PUT");
    expect(options.redirect).toBe("error");
    const body = JSON.parse(String(options.body));
    expect(body.privateKeyPem === pem).toBe(true);
    expect(body).toMatchObject({ keyId: ready.keyId, teamId: ready.teamId, bundleId: empty.bundleId, keyScope: "sandbox", contentPreview: "none", enabled: true });
    expect(elements(page(), ApnsConfigEditor)).toHaveLength(0);
    expect(renderToStaticMarkup(page())).not.toContain(btoa("synthetic-ui-fixture"));
    const reopened = openEditor(page);
    expect(reopened.html()).toContain("Leave blank to keep the existing key.");
    expect(reopened.html()).not.toContain(btoa("synthetic-ui-fixture"));
  });

  it("validates .p8 file size before reading and preserves proxy credentials when only the signing key changes", async () => {
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    const large = upload("x".repeat(8193));
    const read = vi.spyOn(large, "text");
    editor.pick(large);
    expect(read).not.toHaveBeenCalled();
    expect(button(editor.render(), "Save").isDisabled).toBe(true);
    editor.pick(upload(pem));
    await vi.waitFor(() => expect(editor.html()).toContain("New key selected"));
    fetch.mockResolvedValueOnce(response(ready));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Push configuration saved."));
    const body = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    expect(body.privateKeyPem === pem).toBe(true);
    expect(body).not.toHaveProperty("proxyUrl");
  });

  it("validates proxy replacements, displays only the returned origin, and explicitly clears a removed proxy", async () => {
    const { page, fetch } = await load(ready);
    const editor = openEditor(page);
    editor.proxy("socks5://proxy.test");
    editor.submit();
    expect(editor.html()).toContain("Enter an HTTP or HTTPS proxy");
    expect(fetch).toHaveBeenCalledTimes(1);
    const nextProxy = "https://fixture-user:fixture-word@new-proxy.test";
    const publicView = { ...ready, proxyUrl: "https://new-proxy.test", hasProxyAuth: true };
    editor.proxy(nextProxy);
    fetch.mockResolvedValueOnce(response(publicView));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain(publicView.proxyUrl));
    const request = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    expect(request.proxyUrl === nextProxy).toBe(true);
    expect(request).not.toHaveProperty("privateKeyPem");
    expect(renderToStaticMarkup(page())).not.toContain("fixture-word");
    const again = openEditor(page);
    expect(again.html()).not.toContain("fixture-user");
    again.proxy("");
    fetch.mockResolvedValueOnce(response({ ...ready, proxyUrl: undefined, hasProxyAuth: false }));
    again.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Push configuration saved."));
    expect(JSON.parse(String(fetch.mock.calls[2]![1]!.body)).proxyUrl).toBeNull();
  });

  it("allows an owner to disable an incomplete configuration without submitting new credentials", async () => {
    const { page, fetch } = await load({ ...empty, enabled: true, vaultAvailable: false, vaultError: "connection_vault_locked" });
    const editor = openEditor(page);
    elements<ComponentProps<typeof Switch>>(editor.render(), Switch)[0]!.props.onChange?.(false);
    fetch.mockResolvedValueOnce(response(empty));
    editor.submit();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Push configuration saved."));
    expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body))).toEqual({ enabled: false });
  });

  it("shows device registration and per-device APNs acceptance and failures", async () => {
    const { page, fetch } = await load(ready);
    const html = renderToStaticMarkup(page());
    for (const item of ["Paired iPhone", "Paired iPad", "Foreground", "Offline", "Sandbox", "Production", "01234567…", "2 Live Activities", "Remote start available"]) expect(html).toContain(item);
    fetch.mockResolvedValueOnce(response({ results: [
      { deviceId: "phone", deviceName: "Paired iPhone", environment: "sandbox", ok: true, status: 200 },
      { deviceId: "tablet", deviceName: "Paired iPad", environment: "production", ok: false, status: 400, reason: "BadDeviceToken" },
    ] }));
    press(page(), "Send test push to all devices");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Accepted by APNs"));
    expect(renderToStaticMarkup(page())).toContain("BadDeviceToken");
    expect(fetch.mock.calls[1]).toEqual(["/api/mobile/push/test", expect.objectContaining({ method: "POST", body: "{}", redirect: "error" })]);
  });

  it("requires confirmation before clearing, accepts cancellation, and restores the unconfigured view on success", async () => {
    const { page, fetch } = await load(ready);
    const confirm = () => elements<ComponentProps<typeof ConfirmDialog>>(page(), ConfirmDialog)[0]!.props;
    press(page(), "Clear configuration");
    expect(confirm().open).toBe(true);
    expect(confirm().title).toBe("Clear push configuration?");
    expect(renderToStaticMarkup(<>{confirm().description}</>)).toContain("remove its saved signing key and proxy credentials");
    confirm().onCancel();
    expect(confirm().open).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    press(page(), "Clear configuration");
    fetch.mockResolvedValueOnce(response({ ...empty, registeredDevices: ready.registeredDevices }));
    confirm().onConfirm();
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Push configuration cleared."));
    expect(fetch.mock.calls[1]).toEqual([configPath, expect.objectContaining({ method: "DELETE", redirect: "error" })]);
    expect(renderToStaticMarkup(page())).toContain("Unconfigured");
    expect(renderToStaticMarkup(page())).toContain("Paired iPhone");
  });

  it("rejects a response containing proxy userinfo without rendering its value and recovers on refresh", async () => {
    const { page, fetch } = start(response({ ...ready, proxyUrl: "https://test-user:example@proxy.test" }));
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Could not load the push configuration."));
    expect(renderToStaticMarkup(page())).not.toContain("test-user");
    fetch.mockResolvedValueOnce(response(empty));
    press(page(), "Retry");
    await vi.waitFor(() => expect(renderToStaticMarkup(page())).toContain("Unconfigured"));
  });

  it("omits the admin section when the Hub denies owner control", async () => {
    const { page } = start(response({ code: "device_owner_control_required", error: "Owner required" }, 403));
    await vi.waitFor(() => expect(page()).toBeNull());
  });
});
