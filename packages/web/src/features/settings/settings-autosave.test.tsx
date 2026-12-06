import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button, Input, Switch, Tabs, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExecutorSlotsConfig, KuloSettingsView, PersonalitySnapshot, SearchPlanView, SearchSnapshot, SkillRecord, SkillSnapshot,
} from "@kulo/protocol";
import { makeSettings, makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { deferred, findElementsWhere, reactHarness } from "../../../test/helpers/react-harness";
import { AppModal, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { ConcurrencyModule, ExecutorSettingConflict, ExecutorSettingWriter, executorSettingValue} from "./concurrency-module";
import { IdentityModule } from "./identity-module";
import { usePersonalityControls } from "./personality-controls";
import { recentWorkUpdateKey } from "./recent-work-updates";
import { SearchModule, SearchPlanFields, searchPlanDraft, searchPlanDraftDirty } from "./search-module";
import { SettingsNumberField } from "./settings-layout";
import { SkillSettingsFields, SkillsModule, skillDraftDirty } from "./skills-module";

void isValidElement;
const state = vi.hoisted(() => ({ pending: false }));
vi.mock("react", async (orig) =>
  (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()),);
vi.mock("../../kulo-i18n", async (orig) => ({ ...(await orig<typeof import("../../kulo-i18n")>()),
  useI18n: () => ({ t: (zh: string) => zh }), translate: (zh: string) => zh, }));
vi.mock("./settings-save-activity", () => ({ useSettingsPending: (pending: boolean) => {
    state.pending = pending;
  }, }));
vi.mock("react-aria-components", async (orig) => ({ ...(await orig<typeof import("react-aria-components")>()),
  useDragAndDrop: () => ({ dragAndDropHooks: {} }), }));

beforeEach(() => {
  reactHarness.reset();
  state.pending = false;
  vi.restoreAllMocks();
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

afterEach(() => vi.unstubAllGlobals());

describe("ExecutorSettingWriter and ConcurrencyModule autosave", () => {
  const baseVal: ExecutorSlotsConfig = {
    maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
    completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7,
  };
  const makeExec = (rev = 1, value = baseVal) => makeSettings({ globalRevision: rev, blocks: { executor: { revision: rev, value } } });

  function collect<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
    if (Array.isArray(tree)) return tree.flatMap((n) => collect<P>(n, type));
    if (!isValidElement<Record<string, unknown>>(tree)) return [];
    return [...(tree.type === type ? [tree as ReactElement<P>] : []),
      ...collect<P>(tree.props.children as ReactNode, type), ...collect<P>(tree.props.action as ReactNode, type),];
  }

  function page() {
    let current = makeExec();
    const onUpdated = vi.fn((next: KuloSettingsView) => {
      current = next;
    });
    const onDirty = vi.fn();
    const render = () => {
      const tree = reactHarness.render(() =>
        ConcurrencyModule({ settings: current, onSettingsUpdated: onUpdated, onDirtyChange: onDirty }),);
      const selects = collect<ComponentProps<typeof SelectField>>(tree, SelectField);
      return { numbers: collect<ComponentProps<typeof SettingsNumberField>>(tree, SettingsNumberField),
        switches: collect<ComponentProps<typeof SwitchRow>>(tree, SwitchRow), trustSelect: selects[0]!,
        select: selects[1]!, selectCount: selects.length,
        confirmDialog: collect<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!,
        button: (label: string) => collect<ComponentProps<typeof Button>>(tree, Button).find((b) => b.props.children === label)!,
      };
    };
    return { render, onUpdated, onDirty };
  }

  const mockSaves = () => vi.spyOn(kuloRest, "saveSettingsBlock").mockImplementation(async (_k, rev, val) => ({
      settings: makeExec(rev + 1, val as ExecutorSlotsConfig), summary: "saved", }));

  it("serializes queued changes, preserves unrelated external updates, and detects conflicts", async () => {
    const reqs: Array<{ rev: number; val: ExecutorSlotsConfig }> = [];
    const save = vi.fn(async (rev: number, val: ExecutorSlotsConfig) => {
      reqs.push({ rev, val });
      return { settings: makeExec(rev + 1, val) };
    });
    const writer = new ExecutorSettingWriter(makeExec(), save);
    await Promise.all([writer.commit("paused", true), writer.commit("autoArchiveEnabled", false)]);
    expect(reqs.map((r) => r.rev)).toEqual([1, 2]);
    expect(reqs[1]!.val).toEqual({ ...baseVal, paused: true, autoArchiveEnabled: false });

    const baseline = writer.snapshot.blocks.executor.value.maxConcurrentWorkers;
    writer.accept(makeExec(4, { ...baseVal, autoArchiveDays: 30 }));
    await writer.commit("maxConcurrentWorkers", 6, baseline);
    expect(save).toHaveBeenLastCalledWith(4, { ...baseVal, autoArchiveDays: 30, maxConcurrentWorkers: 6 });

    writer.accept(makeExec(6, { ...baseVal, maxConcurrentWorkers: 8 }));
    await expect(writer.commit("maxConcurrentWorkers", 5, 6)).rejects.toBeInstanceOf(ExecutorSettingConflict);
    await expect(writer.commit("paused", true)).rejects.toBeInstanceOf(ExecutorSettingConflict);
    writer.reload(writer.snapshot);
    await writer.commit("maxConcurrentWorkers", 5, 8);
    expect(writer.blocked).toBe(false);
  });

  it("recovers from network failures, blocks queued writes on 409, and guards against older responses", async () => {
    const save = vi.fn() .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
    const w1 = new ExecutorSettingWriter(makeExec(), save);
    const p1 = w1.commit("paused", true);
    const p2 = w1.commit("autoArchiveEnabled", false);
    await expect(p1).rejects.toThrow("offline");
    await p2;
    expect(w1.snapshot.blocks.executor.value).toMatchObject({ paused: false, autoArchiveEnabled: false });

    const save409 = vi.fn() .mockRejectedValueOnce(new KuloApiError(409, "changed"))
      .mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
    const w2 = new ExecutorSettingWriter(makeExec(), save409);
    const a = w2.commit("paused", true);
    const b = w2.commit("autoArchiveEnabled", false);
    await expect(a).rejects.toBeInstanceOf(KuloApiError);
    await expect(b).rejects.toBeInstanceOf(ExecutorSettingConflict);
    w2.reload(makeExec(3, { ...baseVal, watchdogMinutes: 10 }));
    await w2.commit("paused", true);
    expect(save409.mock.calls[1]).toEqual([3, { ...baseVal, watchdogMinutes: 10, paused: true }]);

    const gate = deferred<{ settings: KuloSettingsView }>();
    const w3 = new ExecutorSettingWriter(makeExec(), vi.fn(() => gate.promise));
    const pending = w3.commit("maxConcurrentWorkers", 6, 3);
    await Promise.resolve();
    w3.accept(makeExec(3, { ...baseVal, maxConcurrentWorkers: 8 }));
    gate.resolve({ settings: makeExec(2, { ...baseVal, maxConcurrentWorkers: 6 }) });
    await expect(pending).rejects.toBeInstanceOf(ExecutorSettingConflict);
    expect(w3.snapshot.blocks.executor.value.maxConcurrentWorkers).toBe(8);

    const legacy = { maxConcurrentWorkers: 3, paused: false } as ExecutorSlotsConfig;
    for (const [key, val] of [["maxSubagentsPerTicket", 4], ["watchdogMinutes", 5], ["completedTaskDisplayHours", 3],
      ["autoArchiveEnabled", true], ["autoArchiveDays", 7],] as const) expect(executorSettingValue(legacy, key)).toBe(val);
    expect(executorSettingValue({ ...baseVal, completedTaskDisplayHours: null }, "completedTaskDisplayHours")) .toBeNull();
  });

  it("isolates numeric drafts across switch saves and commits discrete selects immediately", async () => {
    const save = mockSaves();
    const view = page();
    let ui = view.render();
    ui.numbers[0]!.props.onChange(6);
    ui.numbers[2]!.props.onChange(12);
    ui = view.render();
    expect(save).not.toHaveBeenCalled();
    expect(view.onDirty).toHaveBeenLastCalledWith(true);

    ui.switches[0]!.props.onChange(false);
    await vi.waitFor(() => expect(view.onUpdated).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]).toEqual(["executor", 1, { ...baseVal, paused: true }]);
    ui = view.render();
    await ui.numbers[0]!.props.onCommit(6);
    await ui.numbers[2]!.props.onCommit(12);
    view.render();
    expect(view.onDirty).toHaveBeenLastCalledWith(false);

    const req = deferred<Awaited<ReturnType<typeof kuloRest.saveSettingsBlock>>>();
    save.mockReturnValueOnce(req.promise);
    view.render().select.props.onChange("6");
    const mid = view.render();
    expect([state.pending, mid.select.props.value, mid.select.props.isDisabled]).toEqual([true, "6", true]);
    req.resolve({ settings: makeExec(5, { ...baseVal, completedTaskDisplayHours: 6 }), summary: "saved" });
    await vi.waitFor(() => expect(view.onUpdated).toHaveBeenCalledTimes(4));
    expect([view.render().select.props.value, state.pending]).toEqual(["6", false]);
  });

  it("queues rapid switches, handles failed numbers/switches, validates input, and reloads 409 conflicts", async () => {
    const save = vi.spyOn(kuloRest, "saveSettingsBlock") .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementation(async (_k, rev, val) => ({ settings: makeExec(rev + 1, val as ExecutorSlotsConfig), summary: "saved"}));
    const view = page();
    view.render().numbers[0]!.props.onChange(6);
    let ui = view.render();
    await Promise.all([ui.numbers[0]!.props.onCommit(6), ui.numbers[0]!.props.onCommit(6)]);
    expect(save).toHaveBeenCalledOnce();
    ui = view.render();
    await ui.numbers[0]!.props.onCommit(6);
    expect(save).toHaveBeenCalledOnce();
    ui.button("重试").props.onPress?.({} as never);
    await vi.waitFor(() => expect(view.onUpdated).toHaveBeenCalledOnce());

    view.render().numbers[0]!.props.onChange(NaN);
    ui = view.render();
    await ui.numbers[0]!.props.onCommit(NaN);
    expect(ui.numbers[0]!.props.isInvalid).toBe(true);
    ui.numbers[0]!.props.onChange(6);
    view.render();

    save.mockRejectedValueOnce(new KuloApiError(409, "Changed"));
    const get = vi.spyOn(kuloRest, "getSettings")
      .mockResolvedValue(makeExec(4, { ...baseVal, maxConcurrentWorkers: 8, autoArchiveDays: 30 }));
    view.render().numbers[0]!.props.onChange(5);
    await view.render().numbers[0]!.props.onCommit(5);
    ui = view.render();
    expect(ui.switches[0]!.props.isDisabled).toBe(true);
    ui.button("加载最新版本").props.onPress?.({} as never);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    view.render().button("重试").props.onPress?.({} as never);
    await vi.waitFor(() =>
      expect(save).toHaveBeenLastCalledWith("executor", 4, { ...baseVal, maxConcurrentWorkers: 5, autoArchiveDays: 30 }),);
  });

  it("confirms sandboxed -> trusted escalation via ConfirmDialog and saves trusted -> sandboxed immediately", async () => {
    const save = mockSaves();
    const view = page();
    let ui = view.render();
    expect([ui.selectCount, ui.trustSelect.props.value]).toEqual([2, "sandboxed"]);
    ui.trustSelect.props.onChange("trusted");
    ui = view.render();
    expect(save).not.toHaveBeenCalled();
    expect(ui.confirmDialog.props.open).toBe(true);

    ui.confirmDialog.props.onCancel();
    expect(view.render().confirmDialog.props.open).toBe(false);
    expect(save).not.toHaveBeenCalled();

    ui.trustSelect.props.onChange("trusted");
    view.render().confirmDialog.props.onConfirm();
    await vi.waitFor(() => expect(view.onUpdated).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]).toEqual(["executor", 1, { ...baseVal, executionTrustMode: "trusted" }]);

    view.render().trustSelect.props.onChange("sandboxed");
    await vi.waitFor(() => expect(view.onUpdated).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]).toEqual(["executor", 2, { ...baseVal, executionTrustMode: "sandboxed" }]);
  });
});

import { ConfirmDialog } from "../../components/confirm-dialog";
type ConfirmDialogType = typeof ConfirmDialog;

describe("personality preferences, display name, and recent-work invalidation", () => {
  const renderHook = () => {
    reactHarness.beginRender();
    return usePersonalityControls();
  };
  const personality = (revision = 1, enabled = true, intervalDays = 1, recentWorkEnabled = true): PersonalitySnapshot => ({
    revision, settings: { relationshipUpdate: { enabled, intervalDays }, recentWorkEnabled },
    relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" },
    identityProposal: null,
  });
  async function loadPersonality(value = personality()) {
    vi.spyOn(kuloRest, "getPersonality").mockResolvedValue(value);
    await renderHook().refresh();
    return renderHook();
  }
  const presSettings = (revision = 1, agentName = "Kulo", workbenchName = "Saved workspace") =>
    makeSettings({ globalRevision: revision, blocks: { presentation: { revision, value: { agentName, workbenchName } } } });

  function renderIdentity(value = presSettings(), onSettingsUpdated = vi.fn()) {
    reactHarness.beginRender();
    const tree = IdentityModule({ settings: value, onSettingsUpdated });
    const findOne = <P,>(type: unknown) => findElementsWhere<P>(tree, (el) => el.type === type)[0]!;
    return { field: findOne<ComponentProps<typeof TextField>>(TextField),
      input: findOne<ComponentProps<typeof Input>>(Input),
      tabs: findOne<ComponentProps<typeof Tabs.ListContainer> & { inert?: boolean }>(Tabs.ListContainer), retry: () =>
        findElementsWhere<ComponentProps<typeof StatusAlert>>(tree, (el) => el.type === StatusAlert) .flatMap((a) =>
            findElementsWhere<ComponentProps<typeof Button>>(a.props.action, (el) => el.type === Button && el.props.children === "重试"),
          )[0]!,
    };
  }

  it("isolates interval draft from recent-work write and uses shared revision", async () => {
    let controls = await loadPersonality();
    controls.setSchedule({ enabled: true, intervalDays: 8 });
    controls = renderHook();
    const save = vi.spyOn(kuloRest, "savePersonalitySettings") .mockResolvedValueOnce(personality(2, true, 1, false))
      .mockResolvedValueOnce(personality(3, true, 8, false));
    await controls.setRecentEnabled(false);
    controls = renderHook();
    expect(save.mock.calls[0]?.[0]).toEqual({
      expectedRevision: 1, relationshipUpdate: { enabled: true, intervalDays: 1 }, recentWorkEnabled: false, });
    expect([controls.schedule.intervalDays, controls.dirty]).toEqual([8, true]);
    await controls.saveSchedule();
    expect(save.mock.calls[1]?.[0]).toEqual({
      expectedRevision: 2, relationshipUpdate: { enabled: true, intervalDays: 8 }, recentWorkEnabled: false, });
    expect(renderHook().dirty).toBe(false);
  });

  it("blocks concurrent writes, preserves failed inputs, validates range, and handles 409 conflicts", async () => {
    let controls = await loadPersonality();
    const pending = deferred<PersonalitySnapshot>();
    const save = vi.spyOn(kuloRest, "savePersonalitySettings").mockReturnValue(pending.promise);
    const req = controls.setRecentEnabled(false);
    controls = renderHook();
    expect([controls.saving, controls.savingField]).toEqual([true, "recentWorkEnabled"]);
    expect(await controls.setRelationshipEnabled(false)).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    pending.resolve(personality(2, true, 1, false));
    await req;
    expect(renderHook().snapshot?.settings.recentWorkEnabled).toBe(false);

    renderHook().setSchedule({ enabled: true, intervalDays: NaN });
    expect(await renderHook().saveSchedule()).toBe(false);
    expect(renderHook().error).toContain("1至365");

    renderHook().setSchedule({ enabled: true, intervalDays: 9 });
    vi.mocked(kuloRest.getPersonality).mockResolvedValue(personality(4, true, 3, false));
    save.mockRejectedValueOnce(new KuloApiError(409, "Changed")).mockResolvedValueOnce(personality(5, true, 12, false));
    await renderHook().saveSchedule();
    controls = renderHook();
    expect([controls.conflict, controls.schedule.intervalDays]).toEqual([true, 9]);
    expect(await controls.saveSchedule()).toBe(false);
    controls.setSchedule({ enabled: true, intervalDays: 12 });
    await renderHook().retryRelationship();
    expect([renderHook().schedule.intervalDays, renderHook().dirty]).toEqual([12, false]);
  });

  it("retains failed recent-work toggle for explicit retry", async () => {
    const controls = await loadPersonality();
    vi.spyOn(kuloRest, "savePersonalitySettings") .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(personality(2, true, 1, false));
    await controls.setRecentEnabled(false);
    expect(renderHook().recentError).toBe("Offline");
    await renderHook().retryRecent();
    expect([renderHook().snapshot?.settings.recentWorkEnabled, renderHook().recentError]).toEqual([false, undefined]);
  });

  it("saves display name on blur/Enter, ignores IME Enter, and retries 409 conflicts", async () => {
    let updated: KuloSettingsView = presSettings();
    const onUpdated = vi.fn((next: KuloSettingsView) => {
      updated = next;
    });
    let page = renderIdentity(updated, onUpdated);
    const pending = deferred<{ settings: KuloSettingsView; summary: string }>();
    const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockReturnValue(pending.promise);
    page.field.props.onChange?.("Kulo New");
    page = renderIdentity(updated, onUpdated);
    page.input.props.onKeyDown?.({ key: "Enter", nativeEvent: { isComposing: true }, preventDefault: vi.fn() } as never);
    expect(save).not.toHaveBeenCalled();
    page.input.props.onBlur?.({} as never);
    page = renderIdentity(updated, onUpdated);
    expect([state.pending, page.field.props.isReadOnly, page.tabs.props.inert]).toEqual([true, true, undefined]);
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo New", workbenchName: "Saved workspace", language: "zh-CN"});
    pending.resolve({ settings: presSettings(2, "Kulo New"), summary: "saved" });
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());

    save .mockRejectedValueOnce(new KuloApiError(409, "Conflict"))
      .mockResolvedValueOnce({ settings: presSettings(5, "新名称", "Latest"), summary: "saved" });
    vi.spyOn(kuloRest, "getSettings").mockResolvedValue(presSettings(4, "Other", "Latest"));
    renderIdentity(updated, onUpdated).field.props.onChange?.("新名称");
    renderIdentity(updated, onUpdated).input.props.onBlur?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    renderIdentity(updated, onUpdated).retry().props.onPress?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save.mock.calls[2]).toEqual(["presentation", 4, { agentName: "新名称", workbenchName: "Latest", language: "zh-CN" }]);
  });

  it("invalidates recent-work keys only for relevant ticket/topic/project mutations", () => {
    const source = { tickets: [makeTicket({ id: "a", title: "工作 a" }), makeTicket({ id: "b", title: "工作 b" })],
      topics: [makeTopic({ id: "root", title: "话题" })], projects: [{ id: "p1" }, { id: "p2" }], };
    const before = recentWorkUpdateKey(source);
    const noisy = structuredClone(source);
    noisy.tickets.forEach((item) => Object.assign(item, { updatedAt: 999, latestReport: { state: "progress", summary: "步骤", at: 999 } }));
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
  const plan: SearchPlanView = { id: "first", name: "Search", adapter: "tavily", enabled: true,
    baseUrl: "https://mcp.tavily.com/mcp", hasCredential: true, revision: 3, status: "ready", createdAt: 1, updatedAt: 1,
  };
  const searchSnap: SearchSnapshot = { revision: 3, plans: [plan] };
  const skill: SkillRecord = { id: "one", name: "Skill", description: "", source: "local", sourceUrl: "/fixture",
    version: "one", enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
  };
  const skillSnap: SkillSnapshot = { revision: 3, skills: [skill] };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Node = ReactElement<Record<string, any>>;
  function find(tree: ReactNode, pred: (node: Node) => boolean): Node {
    const walk = (v: ReactNode): Node | undefined => {
      if (Array.isArray(v)) return v.map(walk).find(Boolean);
      if (!isValidElement<Record<string, unknown>>(v)) return;
      if (pred(v)) return v;
      const kids = typeof v.props.children === "function" && v.props.items
        ? [...(v.props.items as Iterable<unknown>)].map(v.props.children as (x: unknown) => ReactNode)
        : (v.props.children as ReactNode);
      return walk(kids) ?? walk(v.props.footer as ReactNode) ?? walk(v.props.action as ReactNode);
    };
    const found = walk(tree);
    if (!found) throw new Error("Control not found");
    return found;
  }

  const renderSearch = () => reactHarness.render(() => SearchModule({ snapshot: searchSnap, connected: true, onRefresh: vi.fn() }));
  const renderSkills = () => reactHarness.render(() => {
      const ws = SkillsModule({ snapshot: skillSnap, connected: true, onRefresh: vi.fn() });
      return (ws.type as (p: unknown) => ReactNode)(ws.props);
    });
  const editorModal = (tree: ReactNode) => find(tree, (n) => n.type === AppModal && Boolean(n.props.confirmDiscardWhenDirty));
  const edit = (tree: ReactNode, name: string) =>
    find(tree, (n) => n.type === Button && n.props["aria-label"] === `编辑${name}`).props.onPress();
  const submit = (tree: ReactNode) => find(tree, (n) => n.type === "form").props.onSubmit({ preventDefault() {} });

  it("detects dirty search and skill drafts without treating audience order as a change", () => {
    expect([searchPlanDraftDirty(undefined), searchPlanDraftDirty(searchPlanDraft())]).toEqual([false, false]);
    for (const patch of [{ name: "Changed" }, { apiKey: "k" }, { enabled: false }, { baseUrl: "https://other.example" }]) {
      expect(searchPlanDraftDirty({ ...searchPlanDraft(plan), ...patch })).toBe(true);
    }
    expect([skillDraftDirty({ ...skill, record: skill, audiences: ["worker", "chat"] }),
      skillDraftDirty({ ...skill, record: skill, audiences: ["worker"] }),
      skillDraftDirty({ ...skill, record: skill, enabled: false }),]).toEqual([false, true, true]);
  });

  it("guards dirty search editors with AppModal discard confirmation and blocks dismissal while saving", async () => {
    let tree = renderSearch();
    find(tree, (n) => n.type === Button && n.props.children === "添加搜索方案").props.onPress();
    tree = renderSearch();
    expect(editorModal(tree).props).toMatchObject({ open: true, isDirty: false, confirmDiscardWhenDirty: true });
    const fields = find(tree, (n) => n.type === SearchPlanFields);
    fields.props.onChange({ ...fields.props.draft, name: "New search" });
    tree = renderSearch();
    expect(editorModal(tree).props.isDirty).toBe(true);
    editorModal(tree).props.onClose();
    expect(editorModal(renderSearch()).props.open).toBe(false);

    edit(renderSearch(), plan.name);
    const editFields = find(renderSearch(), (n) => n.type === SearchPlanFields);
    editFields.props.onChange({ ...editFields.props.draft, name: "Changed" });
    const pending = deferred<SearchSnapshot>();
    const save = vi.spyOn(kuloRest, "saveSearchPlan").mockReturnValue(pending.promise);
    submit(renderSearch());
    expect(editorModal(renderSearch()).props).toMatchObject({ open: true, busy: true });
    expect(state.pending).toBe(true);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Changed", expectedRevision: 3 }));
    pending.resolve({ ...searchSnap, revision: 4 });
    await vi.waitFor(() => expect(editorModal(renderSearch()).props.open).toBe(false));
  });

  it("isolates unsaved search and skill editor fields from row toggles and preserves failed skill edits", async () => {
    edit(renderSearch(), plan.name);
    const fields = find(renderSearch(), (n) => n.type === SearchPlanFields);
    fields.props.onChange({ ...fields.props.draft, name: "Unsaved", apiKey: "unsaved-key" });
    const saveSearch = vi.spyOn(kuloRest, "saveSearchPlan").mockResolvedValue({ ...searchSnap, revision: 4 });
    find(renderSearch(), (n) => n.type === Switch && n.props.className === "kulo-search-plan-switch justify-self-center")
      .props.onChange(false);
    expect(saveSearch).toHaveBeenCalledWith({ id: plan.id, expectedRevision: plan.revision, name: plan.name,
      adapter: plan.adapter, baseUrl: plan.baseUrl, enabled: false,
    });
    expect(find(renderSearch(), (n) => n.type === SearchPlanFields).props.draft.name).toBe("Unsaved");

    reactHarness.reset();
    edit(renderSkills(), skill.name);
    find(renderSkills(), (n) => n.type === SkillSettingsFields).props.onChange({ enabled: false, audiences: ["worker"] });
    const saveSkill = vi.spyOn(kuloRest, "updateSkill") .mockResolvedValueOnce({ ...skillSnap, revision: 4 })
      .mockRejectedValueOnce(new Error("Offline"));
    find(renderSkills(), (n) => n.type === Switch && n.props.size === "sm").props.onChange(false);
    expect(saveSkill).toHaveBeenCalledWith(skill.id, { enabled: false, expectedRevision: 3, commandId: expect.any(String) });
    await vi.waitFor(() => expect(editorModal(renderSkills()).props.busy).toBe(false));

    submit(renderSkills());
    await vi.waitFor(() => expect(editorModal(renderSkills()).props.busy).toBe(false));
    expect(find(renderSkills(), (n) => n.type === SkillSettingsFields).props.value.audiences).toEqual(["worker"]);
    expect(editorModal(renderSkills()).props).toMatchObject({ open: true, isDirty: true, confirmDiscardWhenDirty: true });

    const pending = deferred<SkillSnapshot>();
    saveSkill.mockReturnValueOnce(pending.promise);
    submit(renderSkills());
    expect(editorModal(renderSkills()).props).toMatchObject({ open: true, busy: true });
    pending.resolve({ revision: 5, skills: [{ ...skill, enabled: false, audiences: ["worker"] }] });
    await vi.waitFor(() => expect(editorModal(renderSkills()).props.open).toBe(false));
  });
});
