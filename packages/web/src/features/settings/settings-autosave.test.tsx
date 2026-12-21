import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button, Input, Switch, Tabs, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { eq, fakeKeyEvent, makeSettings, makeTicket, makeTopic, mo } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest, providerCatalog } from "../../kulo-api";
import { AgentPresetFields } from "./agent-preset-fields";
import { ConcurrencyModule, ExecutorSettingConflict, ExecutorSettingWriter, executorSettingValue } from "./concurrency-module";
import { IdentityModule } from "./identity-module";
import { HelpTip } from "./model-selection-fields";
import { usePersonalityControls } from "./personality-controls";
import { recentWorkUpdateKey } from "./recent-work-updates";
import { SearchModule, SearchPlanFields, searchPlanDraft, searchPlanDraftDirty } from "./search-module";
import { SettingsNumberField } from "./settings-layout";
import { SkillSettingsFields, SkillsModule, skillDraftDirty } from "./skills-module";
import { WorkersModule } from "./workers-module";

void isValidElement;
const state = vi.hoisted(() => ({ pending: false, lang: "zh" as "zh" | "en" }));
const { deferred, resetReactHarness } = rh;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("../../kulo-i18n", async (orig) => {
  const actual = await orig<typeof import("../../kulo-i18n")>();
  const t = (zh: string, en: string) => (state.lang === "en" ? en : zh);
  return { ...actual, translate: t, useI18n: () => ({ t, language: state.lang === "en" ? "en" : "zh-CN", locale: state.lang }) };
});
vi.mock("./settings-save-activity", () => ({
  useSettingsPending: (p: boolean) => { state.pending = p; },
}));
vi.mock("react-aria-components", async (orig) => ({
  ...(await orig<typeof import("react-aria-components")>()),
  useDragAndDrop: () => ({ dragAndDropHooks: {} }),
}));

beforeEach(() => {
  rh.resetReactHarness();
  state.pending = false;
  state.lang = "zh";
  vi.restoreAllMocks();
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => vi.unstubAllGlobals());

describe("ExecutorSettingWriter and ConcurrencyModule autosave", () => {
  const baseVal: P.ExecutorSlotsConfig = {
    maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
    completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7,
  };
  const makeExec = (rev = 1, value = baseVal) =>
    makeSettings({ globalRevision: rev, blocks: { executor: { revision: rev, value } } });
  const okSave = async (_k: string, rev: number, val: unknown) =>
    ({ settings: makeExec(rev + 1, val as P.ExecutorSlotsConfig), summary: "saved" });

  function page() {
    let current = makeExec();
    const onUpdated = vi.fn((next: P.KuloSettingsView) => { current = next; });
    const onDirty = vi.fn();
    const ui = () => {
      const tree = rh.renderWithHooks(() =>
        ConcurrencyModule({ settings: current, onSettingsUpdated: onUpdated, onDirtyChange: onDirty }));
      const selects = rh.findElements<ComponentProps<typeof SelectField>>(tree, SelectField);
      return {
        num: rh.findElements<ComponentProps<typeof SettingsNumberField>>(tree, SettingsNumberField),
        sw: rh.findElements<ComponentProps<typeof SwitchRow>>(tree, SwitchRow),
        trust: selects[0]!,
        trustTip: rh.findElements<ComponentProps<typeof HelpTip>>(selects[0]!.props.labelAction, HelpTip)[0]!,
        sel: selects[1]!,
        selCount: selects.length,
        confirm: rh.findElements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!,
        click: (label: string) => rh.pressButton(tree, label, Button),
      };
    };
    return { ui, onUpdated, onDirty, waitUpd: (n = 1) => vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(n)) };
  }

  it("serializes queued writes, keeps external updates, recovers/blocks on errors", async () => {
    const reqs: Array<{ rev: number; val: P.ExecutorSlotsConfig }> = [];
    const save = vi.fn(async (rev: number, val: P.ExecutorSlotsConfig) => {
      reqs.push({ rev, val });
      return { settings: makeExec(rev + 1, val) };
    });
    const w = new ExecutorSettingWriter(makeExec(), save);
    await Promise.all([w.commit("paused", true), w.commit("autoArchiveEnabled", false)]);
    eq(reqs.map((r) => r.rev), [1, 2]);
    eq(reqs[1]!.val, { ...baseVal, paused: true, autoArchiveEnabled: false });

    const baseN = w.snapshot.blocks.executor.value.maxConcurrentWorkers;
    w.accept(makeExec(4, { ...baseVal, autoArchiveDays: 30 }));
    await w.commit("maxConcurrentWorkers", 6, baseN);
    expect(save).toHaveBeenLastCalledWith(4, { ...baseVal, autoArchiveDays: 30, maxConcurrentWorkers: 6 });

    w.accept(makeExec(6, { ...baseVal, maxConcurrentWorkers: 8 }));
    await expect(w.commit("maxConcurrentWorkers", 5, 6)).rejects.toBeInstanceOf(ExecutorSettingConflict);
    await expect(w.commit("paused", true)).rejects.toBeInstanceOf(ExecutorSettingConflict);
    w.reload(w.snapshot);
    await w.commit("maxConcurrentWorkers", 5, 8);
    expect(w.blocked).toBe(false);

    const failSave = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
    const w1 = new ExecutorSettingWriter(makeExec(), failSave);
    const [p1, p2] = [w1.commit("paused", true), w1.commit("autoArchiveEnabled", false)];
    await expect(p1).rejects.toThrow("offline");
    await p2;
    mo(w1.snapshot.blocks.executor.value, { paused: false, autoArchiveEnabled: false });

    const save409 = vi.fn().mockRejectedValueOnce(new KuloApiError(409, "changed"))
      .mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
    const w2 = new ExecutorSettingWriter(makeExec(), save409);
    const [a, b] = [w2.commit("paused", true), w2.commit("autoArchiveEnabled", false)];
    await expect(a).rejects.toBeInstanceOf(KuloApiError);
    await expect(b).rejects.toBeInstanceOf(ExecutorSettingConflict);
    w2.reload(makeExec(3, { ...baseVal, watchdogMinutes: 10 }));
    await w2.commit("paused", true);
    eq(save409.mock.calls[1], [3, { ...baseVal, watchdogMinutes: 10, paused: true }]);

    const gate = deferred<{ settings: P.KuloSettingsView }>();
    const w3 = new ExecutorSettingWriter(makeExec(), vi.fn(() => gate.promise));
    const pend = w3.commit("maxConcurrentWorkers", 6, 3);
    await Promise.resolve();
    w3.accept(makeExec(3, { ...baseVal, maxConcurrentWorkers: 8 }));
    gate.resolve({ settings: makeExec(2, { ...baseVal, maxConcurrentWorkers: 6 }) });
    await expect(pend).rejects.toBeInstanceOf(ExecutorSettingConflict);
    expect(w3.snapshot.blocks.executor.value.maxConcurrentWorkers).toBe(8);

    const legacy = { maxConcurrentWorkers: 3, paused: false } as P.ExecutorSlotsConfig;
    for (const [k, v] of [
      ["watchdogMinutes", 5], ["completedTaskDisplayHours", 3],
      ["autoArchiveEnabled", true], ["autoArchiveDays", 7], ["executionTrustMode", "sandboxed"],
    ] as const) expect(executorSettingValue(legacy, k)).toBe(v);
    expect(executorSettingValue({ ...baseVal, completedTaskDisplayHours: null }, "completedTaskDisplayHours")).toBeNull();
  });

  it("isolates drafts, commits selects, handles failures/409s, confirms trust escalation", async () => {
    const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockImplementation(okSave);
    const { ui, onDirty, waitUpd } = page();
    eq(ui().num.map((n) => n.props.label), ["并发智能体上限", "超时检查", "未活动超过"]);
    eq([ui().trustTip.props.label, ui().trustTip.props.text], [
      "执行权限说明",
      "隔离沙箱在暂存副本中执行并隔离敏感凭据与受保护路径；本机信任直接在原目录读写并使用本地工具与钥匙串。",
    ]);
    state.lang = "en";
    eq([ui().trustTip.props.label, ui().trustTip.props.text], [
      "About execution permissions",
      "Sandboxed runs in a staged copy and isolates sensitive credentials and protected paths; Trusted host edits in place with local CLIs and keychain.",
    ]);
    state.lang = "zh";
    ui().num[0]!.props.onChange(6);
    ui().num[1]!.props.onChange(12);
    ui();
    expect(save).not.toHaveBeenCalled();
    expect(onDirty).toHaveBeenLastCalledWith(true);

    ui().sw[0]!.props.onChange(false);
    await waitUpd();
    eq(save.mock.calls[0], ["executor", 1, { ...baseVal, paused: true }]);
    await ui().num[0]!.props.onCommit(6);
    await ui().num[1]!.props.onCommit(12);
    ui();
    expect(onDirty).toHaveBeenLastCalledWith(false);

    const req = deferred<Awaited<ReturnType<typeof kuloRest.saveSettingsBlock>>>();
    save.mockReturnValueOnce(req.promise);
    ui().sel.props.onChange("6");
    const mid = ui();
    eq([state.pending, mid.sel.props.value, mid.sel.props.isDisabled], [true, "6", true]);
    req.resolve({ settings: makeExec(5, { ...baseVal, completedTaskDisplayHours: 6 }), summary: "saved" });
    await waitUpd(4);
    eq([ui().sel.props.value, state.pending], ["6", false]);

    save.mockRejectedValueOnce(new Error("Offline")).mockImplementation(okSave);
    rh.resetReactHarness();
    const p2 = page();
    p2.ui().num[0]!.props.onChange(6);
    await Promise.all([p2.ui().num[0]!.props.onCommit(6), p2.ui().num[0]!.props.onCommit(6)]);
    expect(save).toHaveBeenCalledTimes(5);
    await p2.ui().num[0]!.props.onCommit(6);
    expect(save).toHaveBeenCalledTimes(5);
    p2.ui().click("重试");
    await p2.waitUpd();

    p2.ui().num[0]!.props.onChange(NaN);
    const bad = p2.ui();
    await bad.num[0]!.props.onCommit(NaN);
    expect(bad.num[0]!.props.isInvalid).toBe(true);
    bad.num[0]!.props.onChange(6);
    p2.ui();

    save.mockRejectedValueOnce(new KuloApiError(409, "Changed"));
    const get = vi.spyOn(kuloRest, "getSettings")
      .mockResolvedValue(makeExec(4, { ...baseVal, maxConcurrentWorkers: 8, autoArchiveDays: 30 }));
    p2.ui().num[0]!.props.onChange(5);
    await p2.ui().num[0]!.props.onCommit(5);
    expect(p2.ui().sw[0]!.props.isDisabled).toBe(true);
    p2.ui().click("加载最新版本");
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    p2.ui().click("重试");
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith("executor", 4, { ...baseVal, maxConcurrentWorkers: 5, autoArchiveDays: 30 }));

    rh.resetReactHarness();
    const p3 = page();
    eq([p3.ui().selCount, p3.ui().trust.props.value], [2, "sandboxed"]);
    p3.ui().trust.props.onChange("trusted");
    expect(p3.ui().confirm.props.open).toBe(true);
    p3.ui().confirm.props.onCancel();
    expect(p3.ui().confirm.props.open).toBe(false);
    p3.ui().trust.props.onChange("trusted");
    p3.ui().confirm.props.onConfirm();
    await p3.waitUpd();
    eq(save.mock.calls.at(-1), ["executor", 1, { ...baseVal, executionTrustMode: "trusted" }]);
    p3.ui().trust.props.onChange("sandboxed");
    await p3.waitUpd(2);
    eq(save.mock.calls.at(-1), ["executor", 2, { ...baseVal, executionTrustMode: "sandboxed" }]);
  });

  it("keeps persisted role allowSubagents clean on load and preserves it across saves", async () => {
    vi.spyOn(providerCatalog, "configure").mockResolvedValue(undefined as never);
    const role: P.RolePreset = {
      id: "coder", label: "开发者", whenToUse: "编码", prompt: "实现功能",
      enabled: true, readOnly: false, allowSubagents: true, thinkingLevel: "auto",
      externalClientId: "codex:local", external: { kind: "codex", envId: "local", verifiedAt: 1 },
    };
    const initial = makeSettings({
      globalRevision: 1,
      externalClients: { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, models: [], updatedAt: 1 } },
      blocks: { roles: { revision: 3, value: { coder: role } } },
    });
    const onDirty = vi.fn();
    const onUpdated = vi.fn();
    const renderWorkers = () => rh.renderWithHooks(() =>
      WorkersModule({ settings: initial, onSettingsUpdated: onUpdated, onDirtyChange: onDirty }));

    const tree0 = renderWorkers();
    expect(onDirty).toHaveBeenLastCalledWith(false);

    const fields = rh.findElements<ComponentProps<typeof AgentPresetFields>>(tree0, AgentPresetFields)[0]!;
    fields.props.onChange({ ...fields.props.value, label: "高级开发者" });
    const tree1 = renderWorkers();
    expect(onDirty).toHaveBeenLastCalledWith(true);

    const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockImplementation(async (_k, rev, val) => ({
      settings: makeSettings({ globalRevision: 2, blocks: { roles: { revision: rev + 1, value: val as Record<string, P.RolePreset> } } }),
      summary: "saved",
    }));
    const form = rh.findElements<ComponentProps<"form">>(tree1, "form").find((f) => f.props["aria-label"] === "智能体配置")!;
    form.props.onSubmit?.({ preventDefault() {} } as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    eq(save.mock.calls[0], ["roles", 3, { coder: { ...role, label: "高级开发者", allowSubagents: true } }]);
  });
});

describe("personality preferences, display name, and recent-work invalidation", () => {
  const hook = () => {
    rh.reactHarness.beginRender();
    return usePersonalityControls();
  };
  const pers = (revision = 1, enabled = true, intervalDays = 1, recentWorkEnabled = true): P.PersonalitySnapshot => ({
    revision, settings: { relationshipUpdate: { enabled, intervalDays }, recentWorkEnabled },
    relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" },
    identityProposal: null,
  });
  async function loadPers(value = pers()) {
    vi.spyOn(kuloRest, "getPersonality").mockResolvedValue(value);
    await hook().refresh();
    return hook();
  }
  const pres = (revision = 1, agentName = "Kulo", workbenchName = "Saved workspace") =>
    makeSettings({ globalRevision: revision, blocks: { presentation: { revision, value: { agentName, workbenchName } } } });

  function renderIdentity(value = pres(), onSettingsUpdated = vi.fn()) {
    rh.reactHarness.beginRender();
    const tree = IdentityModule({ settings: value, onSettingsUpdated });
    const one = <T,>(type: unknown) => rh.findElements<T>(tree, type)[0]!;
    return {
      field: one<ComponentProps<typeof TextField>>(TextField),
      input: one<ComponentProps<typeof Input>>(Input),
      tabs: one<ComponentProps<typeof Tabs.ListContainer> & { inert?: boolean }>(Tabs.ListContainer),
      retry: () => rh.pressButton(rh.findElements<ComponentProps<typeof StatusAlert>>(tree, StatusAlert)[0]!.props.action, "重试", Button),
    };
  }

  it("never reactivates legacy relationship writes and preserves recent-work retries", async () => {
    await loadPers(pers(1, true, 8));
    const pend = deferred<P.PersonalitySnapshot>();
    const save = vi.spyOn(kuloRest, "savePersonalitySettings").mockReturnValueOnce(pend.promise);
    const req = hook().setRecentEnabled(false);
    expect(hook().saving).toBe(true);
    expect(await hook().setRecentEnabled(false)).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    eq(save.mock.calls[0]?.[0], { expectedRevision: 1, relationshipUpdate: { enabled: false, intervalDays: 8 }, recentWorkEnabled: false });
    pend.resolve(pers(2, false, 8, false));
    await req;
    expect(hook().snapshot?.settings.recentWorkEnabled).toBe(false);

    vi.mocked(kuloRest.getPersonality).mockResolvedValue(pers(4, false, 3, false));
    save.mockRejectedValueOnce(new KuloApiError(409, "Changed")).mockResolvedValueOnce(pers(5, false, 3, true));
    await hook().setRecentEnabled(true);
    expect(hook().recentError).toContain("Changed");
    await hook().retryRecent();
    eq(save.mock.calls.at(-1)?.[0], { expectedRevision: 4, relationshipUpdate: { enabled: false, intervalDays: 3 }, recentWorkEnabled: true });
    eq([hook().snapshot?.settings.recentWorkEnabled, hook().recentError], [true, undefined]);

    save.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(pers(6, false, 3, false));
    await hook().setRecentEnabled(false);
    expect(hook().recentError).toBe("Offline");
    await hook().retryRecent();
    eq([hook().snapshot?.settings.recentWorkEnabled, hook().recentError], [false, undefined]);
  });

  it("saves display name on blur/Enter, ignores IME Enter, retries 409, invalidates recent-work", async () => {
    let updated: P.KuloSettingsView = pres();
    const onUpdated = vi.fn((next: P.KuloSettingsView) => { updated = next; });
    const id = () => renderIdentity(updated, onUpdated);
    const pending = deferred<{ settings: P.KuloSettingsView; summary: string }>();
    const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockReturnValue(pending.promise);
    id().field.props.onChange?.("Kulo New");
    id().input.props.onKeyDown?.(fakeKeyEvent({ isComposing: true }) as never);
    expect(save).not.toHaveBeenCalled();
    id().input.props.onBlur?.({} as never);
    const busy = id();
    eq([state.pending, busy.field.props.isReadOnly, busy.tabs.props.inert], [true, true, undefined]);
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo New", workbenchName: "Saved workspace", language: "zh-CN" });
    pending.resolve({ settings: pres(2, "Kulo New"), summary: "saved" });
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());

    save.mockRejectedValueOnce(new KuloApiError(409, "Conflict"))
      .mockResolvedValueOnce({ settings: pres(5, "新名称", "Latest"), summary: "saved" });
    vi.spyOn(kuloRest, "getSettings").mockResolvedValue(pres(4, "Other", "Latest"));
    id().field.props.onChange?.("新名称");
    id().input.props.onBlur?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    id().retry();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    eq(save.mock.calls[2], ["presentation", 4, { agentName: "新名称", workbenchName: "Latest", language: "zh-CN" }]);

    const source = {
      tickets: [makeTicket({ id: "a", title: "工作 a" }), makeTicket({ id: "b", title: "工作 b" })],
      topics: [makeTopic({ id: "root", title: "话题" })], projects: [{ id: "p1" }, { id: "p2" }],
    };
    const before = recentWorkUpdateKey(source), noisy = structuredClone(source);
    noisy.tickets.forEach((i) => Object.assign(i, { updatedAt: 999, latestReport: { state: "progress", summary: "步骤", at: 999 } }));
    noisy.tickets.reverse();
    noisy.topics[0]!.title = "111";
    noisy.topics.push(makeTopic({ id: "other", conversationId: 2 }));
    noisy.projects.push({ id: "unrelated" });
    expect(recentWorkUpdateKey(noisy)).toBe(before);

    Object.assign(source.tickets[0]!, { status: "waiting", waiting: { reason: "user", since: 2, detail: "确认范围" } });
    const waiting = recentWorkUpdateKey(source);
    expect(waiting).not.toBe(before);
    source.tickets[0]!.waiting!.since = 300;
    expect(recentWorkUpdateKey(source)).toBe(waiting);
    source.tickets[0]!.waiting!.detail = "确认交付物";
    expect(recentWorkUpdateKey(source)).not.toBe(waiting);

    source.tickets[0]!.status = "closed";
    const closed = recentWorkUpdateKey(source);
    source.tickets[0]!.title = "清理后";
    expect(recentWorkUpdateKey(source)).toBe(closed);
    Object.assign(source.topics[0]!, { projectId: "p1", archived: true });
    expect(recentWorkUpdateKey(source)).not.toBe(closed);
  });
});

describe("manual settings editor drafts", () => {
  const plan: P.SearchPlanView = {
    id: "first", name: "Search", adapter: "tavily", enabled: true,
    baseUrl: "https://mcp.tavily.com/mcp", hasCredential: true, revision: 3, status: "ready", createdAt: 1, updatedAt: 1,
  };
  const searchSnap: P.SearchSnapshot = { revision: 3, plans: [plan] };
  const skill: P.SkillRecord = {
    id: "one", name: "Skill", description: "", source: "local", sourceUrl: "/fixture",
    version: "one", enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
  };
  const skillSnap: P.SkillSnapshot = { revision: 3, skills: [skill] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const first = (tree: ReactNode, type: unknown) => rh.findElements<Record<string, any>>(tree, type)[0]!;
  const rSearch = () => rh.renderWithHooks(() => SearchModule({ snapshot: searchSnap, connected: true, onRefresh: vi.fn() }));
  const rSkills = () => rh.renderWithHooks(() => {
    const ws = SkillsModule({ snapshot: skillSnap, connected: true, onRefresh: vi.fn() });
    return (ws.type as (p: unknown) => ReactNode)(ws.props);
  });
  const modal = (tree: ReactNode) =>
    rh.findElementsWhere<Record<string, unknown>>(tree, (n) => n.type === AppModal && Boolean(n.props.confirmDiscardWhenDirty))[0]!;
  const submit = (tree: ReactNode) => first(tree, "form").props.onSubmit({ preventDefault() {} });

  it("detects dirty search/skill drafts, guards AppModal discard, preserves failed edits", async () => {
    eq([searchPlanDraftDirty(undefined), searchPlanDraftDirty(searchPlanDraft())], [false, false]);
    for (const p of [{ name: "Changed" }, { apiKey: "k" }, { enabled: false }, { baseUrl: "https://other.example" }]) {
      expect(searchPlanDraftDirty({ ...searchPlanDraft(plan), ...p })).toBe(true);
    }
    eq([
      skillDraftDirty({ ...skill, record: skill, audiences: ["worker", "chat"] }),
      skillDraftDirty({ ...skill, record: skill, audiences: ["worker"] }),
      skillDraftDirty({ ...skill, record: skill, enabled: false }),
    ], [false, true, true]);

    rh.pressButton(rSearch(), "添加搜索方案", Button);
    let tree = rSearch();
    mo(modal(tree).props, { open: true, isDirty: false, confirmDiscardWhenDirty: true });
    first(tree, SearchPlanFields).props.onChange({ ...first(tree, SearchPlanFields).props.draft, name: "New search" });
    tree = rSearch();
    expect(modal(tree).props.isDirty).toBe(true);
    (modal(tree).props.onClose as () => void)();
    expect(modal(rSearch()).props.open).toBe(false);

    rh.pressButton(rSearch(), `编辑${plan.name}`, Button);
    first(rSearch(), SearchPlanFields).props.onChange({ ...first(rSearch(), SearchPlanFields).props.draft, name: "Changed" });
    const pending = deferred<P.SearchSnapshot>(), save = vi.spyOn(kuloRest, "saveSearchPlan").mockReturnValue(pending.promise);
    submit(rSearch());
    mo(modal(rSearch()).props, { open: true, busy: true });
    expect(state.pending).toBe(true);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Changed", expectedRevision: 3 }));
    pending.resolve({ ...searchSnap, revision: 4 });
    await vi.waitFor(() => expect(modal(rSearch()).props.open).toBe(false));

    rh.pressButton(rSearch(), `编辑${plan.name}`, Button);
    first(rSearch(), SearchPlanFields).props.onChange({ ...first(rSearch(), SearchPlanFields).props.draft, name: "Unsaved", apiKey: "unsaved-key" });
    save.mockResolvedValueOnce({ ...searchSnap, revision: 4 });
    rh.findElementsWhere<Record<string, any>>(rSearch(), (n) =>
      n.type === Switch && n.props.className === "kulo-search-plan-switch justify-self-center")[0]!.props.onChange(false);
    expect(save).toHaveBeenLastCalledWith({
      id: plan.id, expectedRevision: plan.revision, name: plan.name, adapter: plan.adapter, baseUrl: plan.baseUrl, enabled: false,
    });
    expect(first(rSearch(), SearchPlanFields).props.draft.name).toBe("Unsaved");

    rh.resetReactHarness();
    rh.pressButton(rSkills(), `编辑${skill.name}`, Button);
    first(rSkills(), SkillSettingsFields).props.onChange({ enabled: false, audiences: ["worker"] });
    const saveSkill = vi.spyOn(kuloRest, "updateSkill")
      .mockResolvedValueOnce({ ...skillSnap, revision: 4 }).mockRejectedValueOnce(new Error("Offline"));
    rh.findElementsWhere<Record<string, any>>(rSkills(), (n) => n.type === Switch && n.props.size === "sm")[0]!.props.onChange(false);
    expect(saveSkill).toHaveBeenCalledWith(skill.id, { enabled: false, expectedRevision: 3, commandId: expect.any(String) });
    await vi.waitFor(() => expect(modal(rSkills()).props.busy).toBe(false));

    submit(rSkills());
    await vi.waitFor(() => expect(modal(rSkills()).props.busy).toBe(false));
    eq(first(rSkills(), SkillSettingsFields).props.value.audiences, ["worker"]);
    mo(modal(rSkills()).props, { open: true, isDirty: true, confirmDiscardWhenDirty: true });

    const skillPend = deferred<P.SkillSnapshot>();
    saveSkill.mockReturnValueOnce(skillPend.promise);
    submit(rSkills());
    mo(modal(rSkills()).props, { open: true, busy: true });
    skillPend.resolve({ revision: 5, skills: [{ ...skill, enabled: false, audiences: ["worker"] }] });
    await vi.waitFor(() => expect(modal(rSkills()).props.open).toBe(false));
  });
});
