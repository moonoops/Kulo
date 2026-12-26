import { isValidElement, type ComponentProps } from "react";
import { Button, TextArea } from "@heroui/react";
import type { ExternalAgentQuickConnectResult, ExternalAgentScanCandidate, ExternalClientConnection } from "@kulo/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeSettings } from "../test/helpers/fixtures";
import { deferred, findElements, findElementsWhere, pressButton, renderWithHooks, resetReactHarness, visibleText } from "../test/helpers/react-harness";
import { FirstChatAIButton, type FirstChatSetup } from "./features/chat/first-chat-ai";
import {
  buildMainBrainProviderGroups, buildMainModelChangePatch, buildMainProviderChangePatch, buildMainThinkingChangePatch, firstChatModelPatch,
} from "./features/settings/main-brain-provider-options";
import { KuloApiError, kuloRest } from "./kulo-api";
import { focusComposerIfUnblocked } from "./features/shell/use-conversation-state";
import { KuloComposer, type DraftAttachment } from "./kulo-composer";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../test/helpers/react-harness");
  const react = mockReactModule(await orig<typeof import("react")>());
  // Resource effects depend on React's guarantee that the state setter is stable.
  return { ...react, useState: (init: unknown) => {
    const [value, set] = react.useState(init);
    return [value, react.useRef(set).current];
  } };
});
vi.mock("react-aria", () => ({ useFocusRing: () => ({ focusProps: {}, isFocusVisible: false }) }));
vi.mock("./kulo-appearance", () => ({ useKuloAppearance: () => ({ chatFontSize: 15 }) }));
vi.mock("./features/chat/voice-recorder", () => ({
  MicrophoneGlyph: () => null, RecordingStopGlyph: () => null, RecordingWaveform: () => null,
  useVoiceRecorder: () => ({ phase: "idle", duration: 0, levels: [], canRetry: false, permissionRequired: false, start: () => {}, stop: () => {}, discard: () => {}, retry: () => {} }),
}));

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const enter = (x: { keyCode?: number; isComposing?: boolean } = {}) => ({
  key: "Enter", keyCode: x.keyCode ?? 13, nativeEvent: { isComposing: !!x.isComposing }, preventDefault: vi.fn(),
  currentTarget: { value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange: vi.fn() }, });
let rafs: FrameRequestCallback[] = [];
const flushRaf = () => rafs.splice(0).forEach((cb) => cb(0));
const setOverlay = (open: boolean) => vi.stubGlobal("document", { querySelectorAll: () => (open ? [{ closest: () => null }] : []) });
beforeEach(() => {
  rafs = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafs.push(cb));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("getComputedStyle", () => ({ minHeight: "36px", maxHeight: "200px", borderTopWidth: "0", borderBottomWidth: "0", display: "block", visibility: "visible" }));
  resetReactHarness();
});
afterEach(() => {
  resetReactHarness();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function renderC(opts: Partial<ComponentProps<typeof KuloComposer>> = {}) {
  resetReactHarness();
  const [onConfigure, onSubmit, onDraftTextChange] = [vi.fn(), vi.fn(), vi.fn()];
  const tree = renderWithHooks(() => KuloComposer({
    draftText: "", attachments: [], onEnqueueFiles: vi.fn(), onRemoveAttachment: vi.fn(),
    connected: true, onConfigure, onSubmit, onDraftTextChange, ...opts, }));
  return { tree, ta: findElements<ComponentProps<typeof TextArea>>(tree, TextArea)[0]!, onConfigure, onSubmit, onDraftTextChange };
}

it("first-run Enter opens config and respects IME/deviceJoin", () => {
  const att: DraftAttachment = { localId: "a1", status: "uploading", name: "a.pdf", mimeType: "application/pdf", size: 9, kind: "file" };
  const join = { phase: "preview", preview: "kulo-join://abc", sameHost: false, cancel: vi.fn(), confirmStop: vi.fn() } as never;
  const cases: Array<[Partial<ComponentProps<typeof KuloComposer>>, number[]]> = [
    [{ draftText: "总结" }, [1, 1, 0, 0]], [{ attachments: [att] }, [1, 1, 0, 0]],
    [{ draftText: "   " }, [1, 0, 0, 0]], [{ draftText: "kulo-join://abc", deviceJoin: join }, [1, 0, 1, 0]],
  ];
  for (const [opts, want] of cases) {
    const r = renderC(opts);
    const ev = enter();
    r.ta.props.onKeyDown?.(ev as never);
    eq([ev.preventDefault, r.onConfigure, r.onSubmit, r.onDraftTextChange].map((f) => f.mock.calls.length), want);
  }
  const ime = renderC({ draftText: "你好" });
  for (const ev of [enter({ isComposing: true }), enter({ keyCode: 229 })]) ime.ta.props.onKeyDown?.(ev as never);
  expect(ime.onConfigure).not.toHaveBeenCalled();
});

const agy: ExternalAgentScanCandidate = {
  kind: "antigravity", label: "Antigravity", envId: "desk", envName: "书房", status: "supported",
  installed: true, online: true, authenticated: true, alreadyConnected: false, version: "1.2",
};
const client: ExternalClientConnection = {
  id: "antigravity:desk", envId: "desk", kind: "antigravity", version: "1.2", updatedAt: 1, verifiedAt: 1,
  models: [{ id: "one", name: "One" }, { id: "neon", name: "Neon", isDefault: true }],
};
const codex: ExternalAgentScanCandidate = { ...agy, kind: "codex", label: "Codex" };
const verified = { ...agy, alreadyConnected: true, connectedClientId: client.id, connectedVerified: true };
const model = { ...makeSettings().blocks.model.value, defaultModel: "", defaultProvider: "", gatewayDisabled: true };
const firstSettings = (connected = false) => makeSettings({
  externalClients: connected ? { [client.id]: client } : {}, blocks: { model: { revision: 5, value: model } },
});
const connectedResult = (): ExternalAgentQuickConnectResult => ({
  clientId: client.id, envId: client.envId, kind: client.kind, label: agy.label, enabled: true,
  version: client.version, verificationLevel: "roundtrip", modelsCount: client.models.length, settings: firstSettings(true),
});
const firstChatSetup = (settings = firstSettings()): FirstChatSetup =>
  ({ settings, clientId: "console", onOpenSettings: vi.fn(), onSettingsUpdated: vi.fn() });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function picker(candidates: ExternalAgentScanCandidate[], settings = firstSettings()) {
  const data = { devices: [{ id: agy.envId, name: agy.envName, online: true }], scannedAt: 1, candidates };
  const scan = vi.spyOn(kuloRest, "scanExternalAgents").mockResolvedValue(data);
  const connect = vi.spyOn(kuloRest, "connectExternalAgent").mockResolvedValue(connectedResult());
  const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockImplementation(async (_, __, value) => {
    const next = firstSettings(true);
    Object.assign(next.blocks.model.value, value);
    return { settings: next, summary: "" };
  });
  const props = { ...firstChatSetup(settings), open: false, connected: true, onOpenChange: vi.fn() };
  const render = () => renderWithHooks(() => FirstChatAIButton(props));
  render();
  await tick();
  props.open = true;
  const press = (name: string | RegExp) => pressButton(render(), name, Button);
  return { props, data, scan, connect, save, render, press };
}

it("uses the same AI trigger for first chat and per-agent setup without submitting the draft", async () => {
  const { tree, onConfigure, onSubmit } = renderC({ draftText: "draft" });
  const trigger = (view: Parameters<typeof findElements>[0]) => findElements<ComponentProps<typeof Button>>(view, Button)
    .find(b => typeof b.props.className === "string" && b.props.className.includes("kulo-composer-configure"))!.props;
  const direct = trigger(tree);
  expect(direct.children).toBe("选择 AI");
  pressButton(tree, "选择 AI", Button);
  expect(onConfigure).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  resetReactHarness();
  const first = trigger((await picker([])).render());
  expect([first.children, first.size, first.className]).toEqual([direct.children, direct.size, direct.className]);
});

it("opens the in-place picker from a draft and requires an explicit send after choosing, including with an attachment", () => {
  const attachment = { id: "file", kind: "file" as const, url: "/file", name: "安排.pdf", size: 3, mimeType: "application/pdf" };
  const opts: ComponentProps<typeof KuloComposer> = {
    draftText: "帮我整理今天的安排", attachments: [{ ...attachment, status: "ready", attachment, localId: "a" }],
    connected: true, firstChat: firstChatSetup(), onSubmit: vi.fn(), onDraftTextChange: vi.fn(), onRemoveAttachment: vi.fn(), onEnqueueFiles: vi.fn(),
  };
  const render = () => renderWithHooks(() => KuloComposer(opts));
  const pressEnter = (event = enter()) => findElements<ComponentProps<typeof TextArea>>(render(), TextArea)[0]!.props.onKeyDown?.(event as never);
  const pick = () => findElements<ComponentProps<typeof FirstChatAIButton>>(render(), FirstChatAIButton)[0]?.props;
  pressEnter(enter({ isComposing: true }));
  pressEnter(enter({ keyCode: 229 }));
  expect(pick()?.open).toBe(false);
  pressEnter();
  expect(pick()?.open).toBe(true);
  pick()!.onOpenChange(false);
  expect(pick()?.open).toBe(false);
  pressEnter();
  opts.firstChat = undefined;
  expect(pick()).toBeUndefined();
  expect(visibleText(render())).toContain(attachment.name);
  expect(findElements<ComponentProps<typeof TextArea>>(render(), TextArea)[0]!.props.value).toBe(opts.draftText);
  for (const cb of [opts.onSubmit, opts.onDraftTextChange, opts.onRemoveAttachment]) expect(cb).not.toHaveBeenCalled();
  pressEnter();
  expect(opts.onSubmit).toHaveBeenCalledOnce();
});

it("distinguishes identically named computers before the first connection", async () => {
  const p = await picker([agy, { ...agy, envId: "mini" }]);
  p.data.devices.push({ id: "mini", name: agy.envName, online: true });
  const text = visibleText(p.render());
  expect(text).toContain("书房 · desk");
  expect(text).toContain("书房 · mini");
  p.press(/验证并使用 Antigravity · 书房 · desk/);
  await tick();
  expect(p.connect.mock.calls[0]?.[0].envId).toBe("desk");
  expect(p.save).toHaveBeenCalledOnce();
});

it("only validates the selected chat AI and saves its exact client and default model without a gateway", async () => {
  const p = await picker([codex, agy, { ...agy, kind: "pi", label: "Pi", authenticated: null }]);
  expect(p.scan).toHaveBeenCalledOnce();
  expect(p.connect).not.toHaveBeenCalled();
  expect(p.save).not.toHaveBeenCalled();
  const list = visibleText(p.render());
  expect(p.scan.mock.calls[0]![0]).toEqual({ kinds: ["antigravity", "pi"] });
  expect(list).not.toContain("Codex");
  for (const label of ["已登录", "需要验证", "已发现"]) expect(list).toContain(label);
  p.press(/验证并使用 Antigravity/);
  p.press(/验证并使用 Pi/);
  await tick();
  expect(p.connect).toHaveBeenCalledOnce();
  eq(p.connect.mock.calls[0]![0], { kind: agy.kind, envId: agy.envId, clientId: "console", runTest: true, commandId: expect.any(String) });
  eq(p.save.mock.calls[0]?.slice(0, 3), ["model", 5, { mainBrain: {
    provider: "acp:antigravity", clientId: client.id, modelId: "neon", thinkingLevel: "medium",
  } }]);
  expect(p.props.onOpenChange).toHaveBeenCalledWith(false);
  expect(p.props.onOpenSettings).not.toHaveBeenCalled();
});

it.each([true, false])("excludes Codex even when discovery and the client report chat capability (%s)", async (mainBrain) => {
  const p = await picker([{ ...codex, canChat: mainBrain }, { ...agy, kind: "dsh", label: "DSH" }]);
  const app: ExternalClientConnection = {
    ...client, id: "codex:desk", kind: "codex", models: [{ id: "astra", name: "Astra", isDefault: true }],
    capabilities: { mainBrain, models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native" },
  };
  expect(firstChatModelPatch(model, app)).toBeNull();
  expect(visibleText(p.render())).not.toMatch(/Codex|DSH|验证并使用/);
  expect(p.connect).not.toHaveBeenCalled();
  expect(p.save).not.toHaveBeenCalled();
});

it("recovers a failed settings load before searching or testing any AI", async () => {
  const settings = makeSettings();
  const reload = vi.spyOn(kuloRest, "getSettings").mockResolvedValue(settings);
  const scan = vi.spyOn(kuloRest, "scanExternalAgents");
  const connect = vi.spyOn(kuloRest, "connectExternalAgent");
  const props = { ...firstChatSetup(), settings: null, connected: true, open: true, onOpenChange: vi.fn() };
  const tree = renderWithHooks(() => FirstChatAIButton(props));
  expect(visibleText(tree)).toContain("暂时无法读取聊天设置");
  pressButton(tree, "重试", Button);
  await tick();
  expect(reload).toHaveBeenCalledOnce();
  expect(props.onSettingsUpdated).toHaveBeenCalledWith(settings);
  expect(scan).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it.each([["暂不支持", [{ ...agy, status: "reserved" }]], ["未发现", []], ["请在原应用登录", [{ ...agy, authenticated: false }]]] as const)(
  "offers recovery without verification in the %s state", async (message, candidates) => {
    const p = await picker([...candidates]);
    const list = visibleText(p.render());
    for (const text of [message, "连接电脑", "使用 API 模型"]) expect(list).toContain(text);
    expect(list).not.toContain("验证并使用");
    p.scan.mockResolvedValue({ ...p.data, candidates: [agy] });
    p.press("重新检测");
    await tick();
    expect(visibleText(p.render())).toContain("验证并使用");
    expect(p.connect).not.toHaveBeenCalled();
    expect(p.save).not.toHaveBeenCalled();
  },
);

it("cancels an in-flight connection, ignoring a late verification result", async () => {
  const p = await picker([agy]);
  const late = deferred<ExternalAgentQuickConnectResult>();
  p.connect.mockReturnValue(late.promise);
  p.press("验证并使用");
  const pending = findElements<ComponentProps<typeof Button>>(p.render(), Button).find((b) => b.props.isPending);
  expect(pending?.props.isDisabled).toBe(false);
  p.press("取消");
  expect(p.connect.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  late.resolve(connectedResult());
  await tick();
  expect(p.save).not.toHaveBeenCalled();
  expect(p.props.onSettingsUpdated).not.toHaveBeenCalled();
  expect(p.props.onOpenChange).toHaveBeenCalledWith(false);
});

it("keeps the picker open on login failure, retries explicitly and rejects a mismatched receipt", async () => {
  const p = await picker([agy]);
  p.connect.mockRejectedValueOnce(new KuloApiError(409, "auth", "agent_not_authenticated"))
    .mockResolvedValueOnce({ ...connectedResult(), envId: "other" });
  p.press("验证并使用");
  await tick();
  expect(visibleText(p.render())).toContain("请在原应用登录后重试");
  expect(visibleText(p.render())).not.toContain("已登录");
  p.press("重试");
  await tick();
  expect(visibleText(p.render())).toContain("应用或设置已变化");
  expect(p.props.onOpenChange).not.toHaveBeenCalled();
  expect(p.save).not.toHaveBeenCalled();
  p.press("重试");
  await tick();
  expect(p.save).toHaveBeenCalledOnce();
});

it("rejects protocol-only connections, empty model lists and stale model revisions", async () => {
  const p = await picker([agy]);
  const stale = connectedResult();
  stale.settings.blocks.model.revision++;
  const none = connectedResult();
  none.settings.externalClients = { [client.id]: { ...client, models: [] } };
  p.connect.mockResolvedValueOnce({ ...connectedResult(), verificationLevel: "protocol" })
    .mockResolvedValueOnce(none).mockResolvedValueOnce(stale);
  for (const action of ["验证并使用", "重试", "重试"]) {
    p.press(action);
    await tick();
    expect(p.save).not.toHaveBeenCalled();
    expect(p.props.onOpenChange).not.toHaveBeenCalled();
  }
});

it("reuses a verified chat client only when device, login, identity and version still match", async () => {
  const p = await picker([verified], firstSettings(true));
  expect(visibleText(p.render())).toContain("可以对话");
  p.press("使用");
  await tick();
  expect(p.connect).not.toHaveBeenCalled();
  expect(p.save).toHaveBeenCalledOnce();
  for (const change of [{ version: "2" }, { authenticated: null }, { connectedClientId: "another" }, { envId: "other" }]) {
    p.scan.mockResolvedValueOnce({ ...p.data, candidates: [{ ...verified, ...change }] });
    p.press("重新检测");
    await tick();
    expect(visibleText(p.render())).toContain("需要验证");
  }
});

it("limits chat models to the chosen client until the provider is changed", () => {
  const remote = { ...client, id: "antigravity:remote", envId: "remote", models: [{ id: "other", name: "Other" }] };
  const clients = { [client.id]: client, [remote.id]: remote, h: { ...remote, id: "h", kind: "hermes" as const } };
  const brain = { provider: "acp:antigravity" as const, modelId: "neon", thinkingLevel: "medium" as const, clientId: client.id };
  const value = { ...model, mainBrain: brain };
  const groups = buildMainBrainProviderGroups(clients, brain);
  eq(groups.find((g) => g.providerId === brain.provider)?.models.map((m) => m.id), ["one", "neon"]);
  eq(buildMainModelChangePatch(value, "other", groups), null);
  eq(buildMainModelChangePatch(value, "one", groups), { mainBrain: { ...brain, modelId: "one" } });
  eq(buildMainThinkingChangePatch(value, "high"), { mainBrain: { ...brain, thinkingLevel: "high" } });
  eq(buildMainProviderChangePatch(value, brain.provider, groups, clients), { mainBrain: brain });
  eq(buildMainProviderChangePatch(value, "acp:hermes", groups, clients), null);
});

it.each([false, true])("M11 Stop restores focus when unblocked (overlay=%s)", (blocked) => {
  setOverlay(blocked);
  const [focus, onAbort] = [vi.fn(), vi.fn()];
  const textareaRef = { current: { focus, style: { height: "" }, value: "", scrollHeight: 0, clientWidth: 0 } as unknown as HTMLTextAreaElement };
  const { tree } = renderC({ busy: true, onAbort, onConfigure: undefined, textareaRef });
  findElementsWhere<{ "data-composer-action"?: string; onPress?: () => void }>(tree, (el) => el.props["data-composer-action"] === "stop")[0]!.props.onPress?.();
  flushRaf();
  expect(onAbort).toHaveBeenCalledTimes(1);
  eq(focus.mock.calls, blocked ? [] : [[{ preventScroll: true }]]);
});

it("M11 focusComposerIfUnblocked focuses via rAF if unblocked", () => {
  const focus = vi.fn();
  const ref = { current: { focus } as unknown as HTMLTextAreaElement };
  setOverlay(false);
  focusComposerIfUnblocked(ref);
  expect(focus).not.toHaveBeenCalled();
  flushRaf();
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  focus.mockClear();
  for (const mid of [false, true]) {
    setOverlay(!mid);
    focusComposerIfUnblocked(ref);
    if (mid) setOverlay(true);
    flushRaf();
  }
  expect(focus).not.toHaveBeenCalled();
});
