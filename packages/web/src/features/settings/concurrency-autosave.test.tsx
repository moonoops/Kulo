import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutorSlotsConfig, KuloSettingsView } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { deferred, reactHarness } from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SelectField, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { ConcurrencyModule } from "./concurrency-module";
import { ExecutorSettingConflict, ExecutorSettingWriter, executorSettingValue } from "./executor-setting-writer";
import { SettingsNumberField } from "./settings-layout";

const state = vi.hoisted(() => ({ pending: false }));
vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));
vi.mock("../../kulo-i18n", () => ({ useI18n: () => ({ t: (zh: string) => zh }) }));
vi.mock("./settings-save-activity", () => ({ useSettingsPending: (p: boolean) => { state.pending = p; } }));

const baseVal: ExecutorSlotsConfig = { maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5, completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7 };
const makeExec = (rev = 1, value = baseVal) => makeSettings({ globalRevision: rev, blocks: { executor: { revision: rev, value } } });

function collect<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  if (Array.isArray(tree)) return tree.flatMap((n) => collect<P>(n, type));
  if (!isValidElement<Record<string, unknown>>(tree)) return [];
  return [...(tree.type === type ? [tree as ReactElement<P>] : []), ...collect<P>(tree.props.children as ReactNode, type), ...collect<P>(tree.props.action as ReactNode, type)];
}

function page() {
  let current = makeExec();
  const onUpdated = vi.fn((next: KuloSettingsView) => { current = next; });
  const onDirty = vi.fn();
  const render = () => {
    const tree = reactHarness.render(() => ConcurrencyModule({ settings: current, onSettingsUpdated: onUpdated, onDirtyChange: onDirty }));
    const selects = collect<ComponentProps<typeof SelectField>>(tree, SelectField);
    return {
      numbers: collect<ComponentProps<typeof SettingsNumberField>>(tree, SettingsNumberField),
      switches: collect<ComponentProps<typeof SwitchRow>>(tree, SwitchRow),
      trustSelect: selects[0]!, select: selects[1]!, selectCount: selects.length,
      confirmDialog: collect<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!,
      button: (label: string) => collect<ComponentProps<typeof Button>>(tree, Button).find((b) => b.props.children === label)!,
    };
  };
  return { render, onUpdated, onDirty };
}

const mockSaves = () => vi.spyOn(kuloRest, "saveSettingsBlock").mockImplementation(async (_k, rev, val) => ({ settings: makeExec(rev + 1, val as ExecutorSlotsConfig), summary: "saved" }));

beforeEach(() => {
  reactHarness.reset();
  state.pending = false;
  vi.restoreAllMocks();
});

describe("ExecutorSettingWriter", () => {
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
    const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
    const w1 = new ExecutorSettingWriter(makeExec(), save);
    const p1 = w1.commit("paused", true);
    const p2 = w1.commit("autoArchiveEnabled", false);
    await expect(p1).rejects.toThrow("offline");
    await p2;
    expect(w1.snapshot.blocks.executor.value).toMatchObject({ paused: false, autoArchiveEnabled: false });

    const save409 = vi.fn().mockRejectedValueOnce(new KuloApiError(409, "changed")).mockImplementation(async (rev, val) => ({ settings: makeExec(rev + 1, val) }));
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
    for (const [key, val] of [["maxSubagentsPerTicket", 4], ["watchdogMinutes", 5], ["completedTaskDisplayHours", 3], ["autoArchiveEnabled", true], ["autoArchiveDays", 7]] as const) {
      expect(executorSettingValue(legacy, key)).toBe(val);
    }
    expect(executorSettingValue({ ...baseVal, completedTaskDisplayHours: null }, "completedTaskDisplayHours")).toBeNull();
  });
});

describe("ConcurrencyModule autosave", () => {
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
    const save = vi.spyOn(kuloRest, "saveSettingsBlock").mockRejectedValueOnce(new Error("Offline"))
      .mockImplementation(async (_k, rev, val) => ({ settings: makeExec(rev + 1, val as ExecutorSlotsConfig), summary: "saved" }));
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
    const get = vi.spyOn(kuloRest, "getSettings").mockResolvedValue(makeExec(4, { ...baseVal, maxConcurrentWorkers: 8, autoArchiveDays: 30 }));
    view.render().numbers[0]!.props.onChange(5);
    await view.render().numbers[0]!.props.onCommit(5);
    ui = view.render();
    expect(ui.switches[0]!.props.isDisabled).toBe(true);
    ui.button("加载最新版本").props.onPress?.({} as never);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    view.render().button("重试").props.onPress?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith("executor", 4, { ...baseVal, maxConcurrentWorkers: 5, autoArchiveDays: 30 }));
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
