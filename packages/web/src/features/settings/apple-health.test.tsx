import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button, Modal, Select, Switch } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_CATEGORIES, AppleHealthOwnerConfigUpdateSchema, type AppleHealthImportJobStatus,
  type AppleHealthOwnerStatus,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppleHealthConfigModal } from "./apple-health-modal";

const hooks = vi.hoisted(() => ({
  cells: [] as unknown[], index: 0, effects: [] as (() => void)[],
}));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useState(initial: unknown) {
      const index = hooks.index++;
      if (!(index in hooks.cells)) hooks.cells[index] = initial;
      return [hooks.cells[index], (value: unknown) => {
        hooks.cells[index] = typeof value === "function" ? value(hooks.cells[index]) : value;
      }];
    },
    useRef(initial: unknown) {
      const index = hooks.index++;
      if (!(index in hooks.cells)) hooks.cells[index] = { current: initial };
      return hooks.cells[index];
    },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const index = hooks.index++;
      const previous = hooks.cells[index] as { deps: readonly unknown[]; cleanup?: () => void } | undefined;
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      hooks.effects.push(() => {
        previous?.cleanup?.();
        hooks.cells[index] = { deps, cleanup: effect() };
      });
    },
  };
});
vi.mock("../../kulo-i18n", () => {
  const t = (_zh: string, en: string) => en;
  return { translate: t, useI18n: () => ({ t, locale: "en" }) };
});

function elements<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  if (Array.isArray(tree)) return tree.flatMap((node) => elements<P>(node, type));
  if (!isValidElement<{ children?: ReactNode }>(tree)) return [];
  return [...(tree.type === type ? [tree as ReactElement<P>] : []), ...elements<P>(tree.props.children, type)];
}

function visibleText(tree: ReactNode): string {
  if (typeof tree === "string") return tree;
  if (Array.isArray(tree)) return tree.map(visibleText).join(" ");
  return isValidElement<{ children?: ReactNode }>(tree) ? visibleText(tree.props.children) : "";
}

class Control {
  isConnected = true;
  focus = vi.fn();
  click = vi.fn();
}

function render(connected = true) {
  hooks.index = 0;
  const tree = AppleHealthConfigModal({ open: true, connected, onClose: vi.fn() });
  hooks.effects.splice(0).forEach((effect) => effect());
  return {
    tree,
    text: visibleText(tree),
    switch(label: string) {
      const control = elements<ComponentProps<typeof Switch>>(tree, Switch).find((item) => item.props["aria-label"] === label);
      if (!control) throw new Error(`Switch missing: ${label}`);
      return control.props;
    },
    button(label: string) {
      const control = elements<ComponentProps<typeof Button>>(tree, Button).find((item) =>
        item.props["aria-label"] === label || item.props.children === label);
      if (!control) throw new Error(`Button missing: ${label}`);
      return control.props;
    },
    get select() { return elements<ComponentProps<typeof Select>>(tree, Select)[0]!.props; },
    get file() { return elements<ComponentProps<"input">>(tree, "input")[0]!.props; },
    get confirm() { return elements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!.props; },
    get close() { return elements<ComponentProps<typeof Modal.CloseTrigger>>(tree, Modal.CloseTrigger)[0]!.props; },
  };
}

function mockHub() {
  const base = "/api/assistant/health";
  const date = "2026-11-28";
  let job: AppleHealthImportJobStatus | undefined;
  let rejectClear = false;
  let status: AppleHealthOwnerStatus = {
    config: { enabled: false, aiAccessEnabled: false, retentionDays: 90, allowedCategories: [...APPLE_HEALTH_CATEGORIES] },
    clearEpoch: 2, clearedAt: 1, totalDays: 1, totalWorkouts: 0, totalSleepNights: 0, earliestDate: date, latestDate: date,
    sources: [{ sourceDeviceId: "paired/device", sourceKind: "ios", deviceName: "Test iPhone", sampleDays: 1, enabledCategories: ["activity"] }],
  };
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const target = new URL(url, "http://localhost");
    const resource = target.pathname;
    if (resource === base + "/status") return Response.json({ ...status, importJob: job });
    if (resource === base + "/summary") {
      expect(target.searchParams.get("days")).toBe("1");
      expect(target.searchParams.get("date")).toBe(status.latestDate);
      return Response.json({ dailyMetrics: [{ localDate: date, metric: "steps", sum: 42 }], sleepNights: [], workouts: [] });
    }
    if (resource === base + "/config" && init.method === "PUT") {
      const patch = AppleHealthOwnerConfigUpdateSchema.parse(JSON.parse(String(init.body)));
      status = { ...status, config: { ...status.config, ...patch } };
      return Response.json(status.config);
    }
    if (resource === base + "/import" && init.method === "POST") {
      job = { jobId: "export-job", startedAt: 1, updatedAt: 1, status: "queued" };
      return Response.json(job, { status: 202 });
    }
    if (resource === base + "/import/export-job" && job) {
      job = { ...job, status: job.status === "queued" ? "running" : "succeeded", progressRecords: 24 };
      return Response.json(job);
    }
    if (resource === base + "/clear" && init.method === "POST") {
      if (rejectClear) { status.clearEpoch++; return Response.json({ error: "clear_epoch_mismatch" }, { status: 409 }); }
      status = { config: status.config, clearEpoch: status.clearEpoch + 1, clearedAt: 2, totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [] };
      return Response.json({ ok: true, clearEpoch: status.clearEpoch, clearedAt: status.clearedAt });
    }
    if (resource === base + "/sources/paired%2Fdevice" && init.method === "DELETE") {
      status.sources = [];
      return Response.json({ ok: true });
    }
    throw new Error("Unexpected health request");
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, config: () => status.config, conflictOnClear: () => { rejectClear = true; } };
}

async function loaded() {
  render();
  await vi.waitFor(() => expect(render().switch("Enable Apple Health").isDisabled).toBe(false));
  return render();
}

function press(button: ComponentProps<typeof Button>, target = new Control()) {
  button.onPress?.({ target } as never);
  return target;
}

beforeEach(() => {
  hooks.cells = [];
  hooks.effects = [];
  vi.stubGlobal("HTMLElement", Control);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("window", {
    location: { search: "" }, sessionStorage: { getItem: () => "test-session" },
  });
});
afterEach(() => {
  render(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Apple Health owner settings", () => {
  it("renders the privacy disclosures and persists independent consent, category and retention changes", async () => {
    const hub = mockHub();
    const view = await loaded();
    expect(view.text).toContain("configured AI model provider");
    expect(view.text).toContain("health.sqlite is replicated over an encrypted connection to paired standby Hubs");
    expect(view.text).toContain("Test iPhone");
    expect(elements(view.tree, Switch)).toHaveLength(8);
    expect(view.switch("Enable Apple Health").isSelected).toBe(false);
    expect(view.switch("Allow Kulo chat to read health data").isSelected).toBe(false);

    view.switch("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => expect(render().switch("Enable Apple Health").isSelected).toBe(true));
    expect(hub.config().aiAccessEnabled).toBe(false);
    render().switch("Allow Kulo chat to read health data").onChange?.(true);
    await vi.waitFor(() => expect(render().switch("Allow Kulo chat to read health data").isSelected).toBe(true));
    render().switch("Heart").onChange?.(false);
    await vi.waitFor(() => expect(render().switch("Heart").isSelected).toBe(false));
    render().select.onChange?.("365");
    await vi.waitFor(() => expect(render().select.value).toBe("365"));
    const writes = hub.fetch.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(String(init?.body)));
    expect(writes).toEqual([{ enabled: true }, { aiAccessEnabled: true },
      { allowedCategories: ["activity", "vitals", "sleep", "workouts", "body"] }, { retentionDays: 365 }]);
    expect(hub.fetch.mock.calls.every(([url]) => url.startsWith("/api/assistant/health/"))).toBe(true);
  });

  it("uses the file picker, uploads the original File with bearer auth and polls through completion", async () => {
    const hub = mockHub();
    (await loaded()).switch("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => expect(render().button("Import health export (ZIP / XML)").isDisabled).toBe(false));
    const view = render();
    expect(view.file).toMatchObject({ type: "file", accept: ".zip,.xml", className: "hidden" });
    const filePicker = new Control();
    (view.file.ref as { current: unknown }).current = filePicker;
    press(view.button("Import health export (ZIP / XML)"));
    expect(filePicker.click).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    const file = new File(["streamed fixture"], "export.zip");
    const input = { files: [file], value: file.name };
    view.file.onChange?.({ currentTarget: input } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.value).toBe("");
    const request = hub.fetch.mock.calls.find(([url]) => url.endsWith("/health/import"));
    expect(request?.[1]).toMatchObject({
      method: "POST", credentials: "same-origin", headers: {
        "content-type": "application/octet-stream", "x-health-import-filename": "export.zip", Authorization: "Bearer test-session",
      },
    });
    expect(request?.[1]?.body).toBe(file);
    expect(render().text).toContain("Queued");
    await vi.advanceTimersByTimeAsync(1000);
    expect(render().text).toContain("Importing");
    await vi.advanceTimersByTimeAsync(1000);
    expect(render().text).toContain("Import complete");
    await vi.advanceTimersByTimeAsync(3000);
    expect(hub.fetch.mock.calls.filter(([url]) => url.endsWith("/import/export-job"))).toHaveLength(2);
  });

  it("clears only after confirmation, sends the displayed epoch and returns focus to the trigger", async () => {
    const hub = mockHub();
    const trigger = press((await loaded()).button("Clear all health data"));
    expect(render().confirm.open).toBe(true);
    render().confirm.onCancel();
    expect(render().confirm.open).toBe(false);
    expect(hub.fetch.mock.calls.some(([url]) => url.endsWith("/clear"))).toBe(false);
    render().confirm.onCloseComplete?.();
    expect(trigger.focus).toHaveBeenCalledOnce();

    press(render().button("Clear all health data"), trigger);
    render().confirm.onConfirm();
    await vi.waitFor(() => expect(render().confirm.open).toBe(false));
    const clear = hub.fetch.mock.calls.find(([url]) => url.endsWith("/clear"));
    expect(JSON.parse(String(clear?.[1]?.body))).toEqual({ confirm: true, expectedClearEpoch: 2 });
    expect(render().text).toContain("0 days");
    expect(render().text).not.toContain("Test iPhone");
    render().confirm.onCloseComplete?.();
    expect(trigger.focus).toHaveBeenCalledTimes(2);
  });

  it("requires a new confirmation after a stale clear and removes only the selected source", async () => {
    const hub = mockHub();
    hub.conflictOnClear();
    press((await loaded()).button("Clear all health data"));
    render().confirm.onConfirm();
    await vi.waitFor(() => expect(render().confirm.open).toBe(false));
    expect(render().text).toContain("Health data was cleared elsewhere");
    expect(hub.fetch.mock.calls.filter(([url]) => url.endsWith("/clear"))).toHaveLength(1);

    const trigger = press(render().button("Remove Test iPhone"));
    expect(render().confirm.title).toBe("Remove this source?");
    render().confirm.onConfirm();
    await vi.waitFor(() => expect(render().text).not.toContain("Test iPhone"));
    expect(hub.fetch.mock.calls.find(([url]) => url.includes("/sources/"))).toMatchObject([
      "/api/assistant/health/sources/paired%2Fdevice", { method: "DELETE" },
    ]);
    trigger.isConnected = false;
    const close = new Control();
    (render().close.ref as { current: unknown }).current = close;
    render().confirm.onCloseComplete?.();
    expect(close.focus).toHaveBeenCalledOnce();
  });
});
