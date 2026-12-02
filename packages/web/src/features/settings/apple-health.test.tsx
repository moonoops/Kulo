import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Alert, Button, Chip, Disclosure, Input, Label, Modal, Select, Switch, Table, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_CATEGORIES, AppleHealthExtConfigSchema, AppleHealthExtConfigUpdateSchema, AppleHealthOwnerConfigUpdateSchema,
  AppleHealthProfilePatchRequestSchema, MainCheckinUpdateInputSchema, type AppleHealthImportJobStatus,
  type AppleHealthMetricCoverageItem, type AppleHealthProfile, type HealthTrainingSession, type MainCheckin,
  type ProfileGoalItem, type ProfileInjuryItem, type TrainingFileImportResponse, type XunjiSyncStatus,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppleHealthConfigModal } from "./apple-health-modal";
import { AppleHealthProfileSection } from "./apple-health-profile-section";
import { AppleHealthTrainingSection } from "./apple-health-training-section";
import {
  createHealthTrainingSession, deleteHealthTrainingSession, fetchAppleHealthCoverage, fetchHealthTrainingSessions,
  fuseHealthWorkout, updateHealthTrainingSession, uploadTrainingImportFile, type AppleHealthCoverageResponse, type AppleHealthOwnerStatusView,
} from "./health-api";
import { SettingsList } from "./settings-layout";

const hooks = vi.hoisted(() => ({
  cells: [] as unknown[], index: 0, effects: [] as (() => void)[],
}));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useState(initial: unknown) {
      const index = hooks.index++;
      if (!(index in hooks.cells)) hooks.cells[index] = typeof initial === "function" ? initial() : initial;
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
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(visibleText).join(" ");
  return isValidElement<{ children?: ReactNode }>(tree) ? visibleText(tree.props.children) : "";
}

class Control {
  isConnected = true;
  focus = vi.fn();
  click = vi.fn();
}

function renderWithHooks(component: () => ReactNode) {
  hooks.index = 0;
  const tree = component();
  hooks.effects.splice(0).forEach((effect) => effect());
  return tree;
}

function buttonNamed(tree: ReactNode, label: string) {
  const control = elements<ComponentProps<typeof Button>>(tree, Button).find((item) =>
    item.props["aria-label"] === label || item.props.children === label);
  if (!control) throw new Error(`Button missing: ${label}`);
  return control.props;
}

function render(connected = true) {
  const tree = renderWithHooks(() => AppleHealthConfigModal({ open: true, connected, onClose: vi.fn() }));
  return {
    tree,
    text: visibleText(tree),
    switch(label: string) {
      const control = elements<ComponentProps<typeof Switch>>(tree, Switch).find((item) => item.props["aria-label"] === label);
      if (!control) throw new Error(`Switch missing: ${label}`);
      return control.props;
    },
    button: (label: string) => buttonNamed(tree, label),
    get select() { return elements<ComponentProps<typeof Select>>(tree, Select)[0]!.props; },
    get file() { return elements<ComponentProps<"input">>(tree, "input")[0]!.props; },
    get confirm() { return elements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!.props; },
    get close() { return elements<ComponentProps<typeof Modal.CloseTrigger>>(tree, Modal.CloseTrigger)[0]!.props; },
  };
}

const base = "/api/assistant/health";
type StatusWire = Omit<AppleHealthOwnerStatusView, "ext"> & { ext?: Partial<NonNullable<AppleHealthOwnerStatusView["ext"]>> };
type HealthRoute = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;

function mockHub(overrides: Partial<StatusWire> = {}, extension?: HealthRoute) {
  const date = "2026-11-28";
  let job: AppleHealthImportJobStatus | undefined = overrides.importJob;
  let rejectClear = false;
  let status: StatusWire = {
    config: { enabled: false, aiAccessEnabled: false, retentionDays: 90, allowedCategories: [...APPLE_HEALTH_CATEGORIES] },
    clearEpoch: 2, clearedAt: 1, totalDays: 1, totalWorkouts: 0, totalSleepNights: 0, earliestDate: date, latestDate: date,
    sources: [{ sourceDeviceId: "paired/device", sourceKind: "ios", deviceName: "Test iPhone", sampleDays: 1, enabledCategories: ["activity"] }],
    ...overrides,
  };
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const target = new URL(url, "http://localhost");
    const resource = target.pathname;
    const extra = extension?.(resource.slice(base.length), init);
    if (extra) return extra;
    if (["/config/ext", "/coverage", "/profile", "/checkins", "/training-sources/xunji"].some((path) => resource === base + path)) {
      return new Response(JSON.stringify({ error: "health_route_not_found" }), { status: 404 });
    }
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
  for (const cell of hooks.cells) {
    if (cell && typeof cell === "object" && "cleanup" in cell && typeof cell.cleanup === "function") cell.cleanup();
  }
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

function mockV2({
  status = {}, coverage = [], checkins = [],
}: {
  status?: Partial<AppleHealthOwnerStatusView>;
  coverage?: AppleHealthMetricCoverageItem[] | AppleHealthCoverageResponse;
  checkins?: MainCheckin[];
} = {}) {
  let ext = status.ext ?? AppleHealthExtConfigSchema.parse({});
  return mockHub(status, (path, init) => {
    if (path === "/config/ext") {
      if (init.method === "PUT") ext = { ...ext, ...AppleHealthExtConfigUpdateSchema.parse(JSON.parse(String(init.body))) };
      return Response.json(ext);
    }
    if (path === "/coverage") return Response.json(coverage);
    if (path === "/checkins") return Response.json({ checkins });
    const record = checkins.find((entry) => path === "/checkins/" + encodeURIComponent(entry.id));
    if (record && init.method === "PATCH") {
      const next = { ...record, ...MainCheckinUpdateInputSchema.parse(JSON.parse(String(init.body))) };
      if (!next.enabled) next.pausedReason = "owner_paused";
      else delete next.pausedReason;
      checkins = checkins.map((entry) => entry.id === next.id ? next : entry);
      return Response.json(next);
    }
    if (record && init.method === "DELETE") {
      checkins = checkins.filter((entry) => entry.id !== record.id);
      return Response.json({ ok: true });
    }
  });
}

function requestBodies(hub: ReturnType<typeof mockHub>, method: string, path: string) {
  return hub.fetch.mock.calls.filter(([url, init]) => url === base + path && init?.method === method)
    .map(([, init]) => JSON.parse(String(init?.body)));
}

describe("Apple Health v2 settings", () => {
  it("groups coverage, the profile editor and advanced controls in three level-three disclosures on a v1 Hub", async () => {
    const hub = mockHub();
    const view = await loaded();
    const panels = elements(view.tree, Disclosure);
    expect(panels).toHaveLength(3);
    const headings = panels.map((panel) => elements<ComponentProps<typeof Disclosure.Heading>>(panel, Disclosure.Heading)[0]!);
    expect(headings.map((heading) => heading.props.level)).toEqual([3, 3, 3]);
    expect(headings.map((heading) => visibleText(heading).trim())).toEqual(["Metrics coverage", "My health profile", "Scheduled check-ins & advanced"]);
    expect(elements<ComponentProps<typeof AppleHealthProfileSection>>(panels[1], AppleHealthProfileSection)[0]?.props)
      .toMatchObject({ connected: true, reloadKey: 0 });
    const section = elements<ComponentProps<typeof AppleHealthTrainingSection>>(panels[2], AppleHealthTrainingSection)[0]!;
    expect(section.props).toMatchObject({ connected: true, healthEnabled: false, reloadKey: 0 });
    expect(section.props.fallbackFocusRef).toBe(view.close.ref);
    expect(section.key).toBe("2");
    expect(elements(panels[2], Select)).toHaveLength(1);
    expect(elements(view.tree, Alert)).toHaveLength(0);
    for (const path of ["/config/ext", "/coverage", "/checkins"]) {
      expect(hub.fetch.mock.calls.some(([url]) => url === base + path)).toBe(true);
    }
  });

  it.each([
    { label: "Unpaired", color: "default", status: { sources: [] } },
    { label: "Paused", color: "warning", status: {} },
    { label: "Paused", color: "warning", status: { sources: [], ext: AppleHealthExtConfigSchema.parse({ sourceState: "owner_paused" }) } },
    { label: "Syncing", color: "accent", status: { syncing: true } },
    { label: "Syncing", color: "accent", status: { importJob: { jobId: "export-job", status: "queued", startedAt: 1, updatedAt: 1 } } },
    { label: "Synced", color: "success", status: { sources: [], lastSyncedAt: 0, config: {
      enabled: true, aiAccessEnabled: false, allowedCategories: [], retentionDays: 90,
    } } },
    { label: "Degraded", color: "danger", status: { degraded: true, syncing: true, degradedReason: "Sync failed, token=hidden-fixture-381" } },
  ] satisfies { label: string; color: string; status: Partial<AppleHealthOwnerStatusView> }[])(
    "shows the $label sync badge in the access group", async ({ label, color, status }) => {
      mockV2({ status });
      const view = await loaded();
      const access = elements<ComponentProps<typeof SettingsList>>(view.tree, SettingsList)
        .find((list) => list.props.label === "Sync and chat access");
      const badge = elements<ComponentProps<typeof Chip>>(access, Chip)[0]!;
      expect(badge.props).toMatchObject({ color, size: "sm", variant: "soft", children: label });
      if (label === "Degraded") {
        const alert = elements<ComponentProps<typeof Alert>>(view.tree, Alert).find((node) => node.props.status === "warning");
        expect(alert?.props.role).toBe("alert");
        expect(visibleText(alert)).toContain("Sync failed");
        expect(view.text).not.toContain("hidden-fixture-381");
      }
    },
  );

  it("renders six coverage states, days and dates under named columns inside the scroll container", async () => {
    const items: AppleHealthMetricCoverageItem[] = [
      { metric: "steps", category: "activity", status: "ok", recent30dDays: 17, lastSampleDate: "2026-11-27" },
      { metric: "resting_heart_rate_bpm", category: "heart", status: "no_data", recent30dDays: 0 },
      { metric: "hrv_sdnn_ms", category: "heart", status: "locked" },
      { metric: "exercise_minutes", category: "activity", status: "backfilling" },
      { metric: "mindful_minutes", category: "lifestyle", status: "category_disabled" },
      { metric: "future_metric", category: "lifestyle", status: "os_unsupported" },
    ];
    mockV2({ coverage: { items, sourceDeviceId: "watch", updatedAt: 10 } });
    const view = await loaded();
    const scroll = elements<ComponentProps<typeof Table.ScrollContainer>>(view.tree, Table.ScrollContainer)[0]!;
    expect(scroll.props.className).toContain("scrollbar");
    expect(scroll.props.className).toContain("overflow-x-auto");
    const table = elements<ComponentProps<typeof Table.Content>>(scroll, Table.Content)[0]!;
    expect(table.props).toMatchObject({ "aria-label": "Metrics coverage", selectionMode: "none", keyboardNavigationBehavior: "tab" });
    const columns = elements<ComponentProps<typeof Table.Column>>(table, Table.Column);
    expect(columns.map(visibleText)).toEqual(["Metric", "Status", "30-day coverage", "Latest date"]);
    expect(columns[0]?.props.isRowHeader).toBe(true);
    const body = elements<{ items: AppleHealthMetricCoverageItem[]; children: (item: AppleHealthMetricCoverageItem) => ReactNode }>(table, Table.Body)[0]!;
    expect(body.props.items).toEqual(items);
    const rows = body.props.items.map((item) => body.props.children(item));
    expect(rows.map((row) => elements(row, Chip).map(visibleText)[0]))
      .toEqual(["Available", "No data", "Locked", "Backfilling", "Category disabled", "Unsupported on this OS"]);
    const cells = rows.map((row) => elements(row, Table.Cell).map(visibleText));
    expect(cells[0]).toEqual(["Steps", "Available", "17 d", "2026-11-27"]);
    expect(cells[1]?.slice(2)).toEqual(["0 d", "—"]);
    expect(cells[5]).toEqual(["future_metric", "Unsupported on this OS", "—", "—"]);
    await expect(fetchAppleHealthCoverage()).resolves.toMatchObject({ items, sourceDeviceId: "watch", updatedAt: 10 });
    mockV2({ coverage: items });
    await expect(fetchAppleHealthCoverage()).resolves.toEqual({ items });
  });

  it("keeps v1 status visible on an optional owner-only error and reloads on Retry", async () => {
    let denied = true;
    const hub = mockHub({}, (path) => {
      if (path === "/coverage" && denied) return Response.json({ error: "owner_only" }, { status: 403 });
    });
    render();
    await vi.waitFor(() => expect(render().text).toContain("trusted desktop"));
    expect(render().text).toContain("Test iPhone");
    denied = false;
    press(render().button("Retry"));
    await vi.waitFor(() => {
      const view = render();
      expect(hub.fetch.mock.calls.filter(([url]) => url === base + "/coverage")).toHaveLength(2);
      expect(view.text).not.toContain("trusted desktop");
    });
  });

  it("applies lifestyle through extended consent and writes both receive switches in v2 mode", async () => {
    const hub = mockV2();
    const view = await loaded();
    expect(view.switch("Lifestyle").isSelected).toBe(true);
    view.switch("Lifestyle").onChange?.(false);
    await vi.waitFor(() => expect(render().switch("Lifestyle").isSelected).toBe(false));
    render().switch("Lifestyle").onChange?.(true);
    await vi.waitFor(() => expect(render().switch("Lifestyle").isSelected).toBe(true));
    render().switch("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => {
      expect(render().switch("Enable Apple Health").isSelected).toBe(true);
      expect(render().switch("Enable Apple Health").isDisabled).toBe(false);
    });
    render().switch("Enable Apple Health").onChange?.(false);
    await vi.waitFor(() => expect(render().switch("Enable Apple Health").isSelected).toBe(false));
    expect(requestBodies(hub, "PUT", "/config")).toEqual([{ enabled: true }, { enabled: false }]);
    expect(requestBodies(hub, "PUT", "/config/ext")).toEqual([
      { extAllowedCategories: [] }, { extAllowedCategories: ["lifestyle"] }, { sourceState: "receiving" }, { sourceState: "owner_paused" },
    ]);
  });

  it("uses extended config from status without requesting it again", async () => {
    const hub = mockV2({ status: { ext: AppleHealthExtConfigSchema.parse({ extAllowedCategories: [] }) } });
    const view = await loaded();
    expect(view.switch("Lifestyle").isSelected).toBe(false);
    expect(view.text).toContain("No scheduled health check-ins.");
    expect(hub.fetch.mock.calls.some(([url]) => url === base + "/config/ext")).toBe(false);
  });

  it("applies protocol defaults to inline ext and resumes receiving without an extra config read", async () => {
    const hub = mockHub({ ext: { sourceState: "owner_paused" } }, (path, init) => {
      if (path === "/config/ext" && init.method === "PUT") return Response.json({ sourceState: "receiving" });
    });
    const view = await loaded();
    expect(view.switch("Lifestyle").isSelected).toBe(true);
    expect(view.switch("Enable Apple Health").isSelected).toBe(false);
    view.switch("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => expect(render().switch("Enable Apple Health").isSelected).toBe(true));
    expect(requestBodies(hub, "PUT", "/config")).toEqual([{ enabled: true }]);
    expect(requestBodies(hub, "PUT", "/config/ext")).toEqual([{ sourceState: "receiving" }]);
    expect(hub.fetch.mock.calls.some(([url, init]) => url === base + "/config/ext" && init?.method === "GET")).toBe(false);
  });

  it("keeps the saved lifestyle consent when an earlier background read finishes late", async () => {
    let finishOldRead!: (response: Response) => void;
    const oldRead = new Promise<Response>((resolve) => { finishOldRead = resolve; });
    let reads = 0;
    let ext = AppleHealthExtConfigSchema.parse({});
    const hub = mockHub({}, (path, init) => {
      if (path !== "/config/ext") return;
      if (init.method === "GET" && ++reads === 2) return oldRead;
      if (init.method === "PUT") ext = { ...ext, ...AppleHealthExtConfigUpdateSchema.parse(JSON.parse(String(init.body))) };
      return Response.json(ext);
    });
    const view = await loaded();
    const oldResponse = Response.json(ext);
    view.select.onChange?.("365");
    await vi.waitFor(() => {
      expect(render().switch("Lifestyle").isDisabled).toBe(false);
      expect(reads).toBe(2);
    });
    render().switch("Lifestyle").onChange?.(false);
    await vi.waitFor(() => expect(render().switch("Lifestyle").isSelected).toBe(false));
    finishOldRead(oldResponse);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(render().switch("Lifestyle").isSelected).toBe(false);
    expect(requestBodies(hub, "PUT", "/config/ext")).toEqual([{ extAllowedCategories: [] }]);
  });

  it("keeps the saved v1 setting if extended consent becomes unavailable during a write", async () => {
    const hub = mockHub({}, (path, init) => {
      if (path === "/config/ext" && init.method === "GET") return Response.json(AppleHealthExtConfigSchema.parse({}));
    });
    const view = await loaded();
    expect(view.switch("Lifestyle").isSelected).toBe(true);
    view.switch("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => {
      const refreshed = render();
      expect(refreshed.switch("Enable Apple Health").isSelected).toBe(true);
      expect(elements(refreshed.tree, Switch)).toHaveLength(8);
      expect(elements(refreshed.tree, Alert)).toHaveLength(0);
    });
    render().switch("Enable Apple Health").onChange?.(false);
    await vi.waitFor(() => expect(render().switch("Enable Apple Health").isSelected).toBe(false));
    expect(requestBodies(hub, "PUT", "/config")).toEqual([{ enabled: true }, { enabled: false }]);
    expect(requestBodies(hub, "PUT", "/config/ext")).toEqual([{ sourceState: "receiving" }]);
  });

  it("pauses and resumes a check-in, then deletes the chosen record after confirmation and restores focus", async () => {
    const daily: MainCheckin = {
      id: "health/daily", domain: "health", title: "Sleep review", enabled: true, version: 1,
      schedule: { kind: "daily", hour: 7, minute: 5, timezone: "Asia/Shanghai" },
      topicId: "health", boundConversationId: 1, instruction: "Review sleep", createdAt: 10, updatedAt: 10,
    };
    const weekly: MainCheckin = { ...daily, id: "weekly", title: "Weekly cardio",
      schedule: { kind: "weekly", hour: 18, minute: 20, daysOfWeek: [1, 5], timezone: "UTC" } };
    const interval: MainCheckin = { ...daily, id: "interval", title: "Walk break", schedule: { kind: "interval", everySeconds: 5400 } };
    const general: MainCheckin = { ...daily, domain: "general", id: "inbox", title: "Inbox review" };
    const hub = mockV2({ checkins: [daily, weekly, interval, general] });
    const view = await loaded();
    expect(view.text).not.toContain("Inbox review");
    expect(view.text).toContain("Daily 07:05");
    expect(view.text).toContain("Weekly Mon, Fri 18:20");
    expect(view.text).toContain("Every 90 min");
    expect(view.text).toContain("Active");
    press(view.button("Pause Sleep review"));
    await vi.waitFor(() => expect(render().button("Resume Sleep review").isDisabled).toBe(false));
    const list = elements<ComponentProps<typeof SettingsList>>(render().tree, SettingsList)
      .find((group) => group.props.label === "Scheduled health check-ins");
    expect(elements(list, Chip).map(visibleText)).toEqual(["Paused", "Active", "Active"]);
    press(render().button("Resume Sleep review"));
    await vi.waitFor(() => expect(render().button("Pause Sleep review").isDisabled).toBe(false));
    const path = "/checkins/health%2Fdaily";
    expect(requestBodies(hub, "PATCH", path)).toEqual([{ enabled: false }, { enabled: true }]);
    const trigger = press(render().button("Delete Sleep review"));
    expect(render().confirm.open).toBe(true);
    expect(hub.fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    render().confirm.onCancel();
    render().confirm.onCloseComplete?.();
    expect(trigger.focus).toHaveBeenCalledOnce();
    press(render().button("Delete Sleep review"), trigger);
    render().confirm.onConfirm();
    await vi.waitFor(() => expect(render().text).not.toContain("Sleep review"));
    expect(render().text).toContain("Weekly cardio");
    expect(render().text).toContain("Walk break");
    expect(hub.fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toMatchObject([[base + path, { method: "DELETE" }]]);
    trigger.isConnected = false;
    const close = new Control();
    (render().close.ref as { current: unknown }).current = close;
    render().confirm.onCloseComplete?.();
    expect(close.focus).toHaveBeenCalledOnce();
  });
});

function profileFixture(): AppleHealthProfile {
  const goal: ProfileGoalItem = { id: "goal-keep", category: "endurance", summary: "Weekly run",
    targetMetric: "exercise_minutes", targetValue: 90, status: "active", updatedAt: 100 };
  const injury: ProfileInjuryItem = { id: "injury-keep", bodyPart: "Ankle", status: "recovering",
    description: "Avoid impact", contraindications: ["jumps"], notedAt: "2026-11-20" };
  return {
    subjectiveVersion: 3, objectiveVersion: 2, updatedBy: "owner_ios", updatedAt: 100,
    subjective: {
      goals: [goal, { ...goal, id: "goal-remove", summary: "Earlier goal" }],
      injuries: [injury, { ...injury, id: "injury-remove", bodyPart: "Shoulder" }],
      trainingSplit: "Three days", preferredActivities: ["Running"], dietNotes: "Pack lunch",
      sleepPreference: { targetBedtime: "22:30", targetWakeTime: "06:30", targetDurationMin: 480 },
      customNotes: [{ id: "note-keep", text: "Private note", updatedAt: 1 }],
    },
    objective: {
      birthYear: 1990, biologicalSex: "female", latestHeightCm: 172, latestWeightKg: 65.5,
      latestBodyFatPct: 23, latestBmi: 22.1, estimatedMaxHrBpm: 183, rhrBaseline30d: 58,
      hrvBaseline30d: 43, sleepMidpointBaseline30d: "02:15", weeklyCardioMinutesAvg4w: 147, recomputedAt: 100,
    },
    revisions: [
      { version: 3, changedBy: "owner_ios", changeSummary: "current", createdAt: 100 },
      { version: 1, changedBy: "agent", changeSummary: "added_goals_1", createdAt: 20 },
    ],
  };
}

function mockProfileHub(read: () => AppleHealthProfile | Response, write?: HealthRoute) {
  return mockHub({}, (path, init) => {
    if (path === "/profile" && init.method === "GET") {
      const data = read();
      return data instanceof Response ? data : Response.json(data);
    }
    return write?.(path, init);
  });
}

function labeledField<P>(tree: ReactNode, type: unknown, label: string, index: number): P {
  const match = elements<P>(tree, type).filter((node) =>
    elements(node, Label).some((element) => visibleText(element) === label))[index];
  if (!match) throw new Error("Field missing: " + label + " #" + (index + 1));
  return match.props;
}

function renderProfile(connected = true, reloadKey = 0) {
  const tree = renderWithHooks(() => AppleHealthProfileSection({ connected, reloadKey }));
  return {
    tree, text: visibleText(tree),
    button: (label: string) => buttonNamed(tree, label),
    field: (label: string, index = 0) => labeledField<ComponentProps<typeof TextField>>(tree, TextField, label, index),
    select: (label: string, index = 0) => labeledField<ComponentProps<typeof Select>>(tree, Select, label, index),
  };
}

async function loadedProfile() {
  renderProfile();
  await vi.waitFor(() => expect(renderProfile().text).toContain("Objective baselines"));
  return renderProfile();
}

function editText(label: string, value: string, index = 0) {
  renderProfile().field(label, index).onChange?.(value);
}

function choose(label: string, value: string, index = 0) {
  renderProfile().select(label, index).onChange?.(value);
}

function conflictResponse(profile: AppleHealthProfile) {
  return Response.json({ error: "profile_version_conflict", currentSubjectiveVersion: profile.subjectiveVersion, profile }, { status: 409 });
}

describe("Apple Health profile editor", () => {
  it("waits for a connection, shows the v1 fallback and fetches again on reload", async () => {
    const hub = mockHub();
    renderProfile(false);
    expect(hub.fetch).not.toHaveBeenCalled();
    renderProfile();
    await vi.waitFor(() => expect(renderProfile().text).toContain("Upgrade the Hub to view and edit your health profile."));
    expect(elements(renderProfile().tree, Alert)).toHaveLength(0);
    renderProfile(true, 1);
    await vi.waitFor(() => expect(hub.fetch.mock.calls.filter(([url]) => url === base + "/profile")).toHaveLength(2));
  });

  it("offers Retry after a failed profile read and shows an empty baseline row on recovery", async () => {
    const empty = { ...profileFixture(), objective: { recomputedAt: 2 } };
    let ready = false;
    mockProfileHub(() => ready ? empty : Response.json({ error: "profile_read_failed" }, { status: 503 }));
    renderProfile();
    await vi.waitFor(() => expect(elements<ComponentProps<typeof Alert>>(renderProfile().tree, Alert)[0]?.props)
      .toMatchObject({ status: "warning", role: "alert" }));
    ready = true;
    press(renderProfile().button("Retry"));
    await vi.waitFor(() => expect(renderProfile().text).toContain("No baselines yet"));
    expect(elements(renderProfile().tree, Alert)).toHaveLength(0);
  });

  it("shows all available objective baselines as read-only values", async () => {
    mockProfileHub(profileFixture);
    const view = await loadedProfile();
    const baselines = elements<ComponentProps<typeof SettingsList>>(view.tree, SettingsList)
      .find((list) => list.props.label === "Objective baselines");
    expect(baselines).toBeDefined();
    const rows = elements<{ className?: string }>(baselines, "div")
      .filter((node) => node.props.className?.includes("kulo-settings-list-row"));
    expect(rows).toHaveLength(11);
    const values = rows.map((row) => visibleText(row).replace(/\s+/g, " "));
    for (const value of ["1990", "Female", "172 cm", "65.5 kg", "23%", "22.1", "58 bpm", "43 ms", "183 bpm", "02:15", "147 min/wk"]) {
      expect(values.some((row) => row.replace(/ (\%)/g, "$1").includes(value))).toBe(true);
    }
    expect(elements(baselines, TextField)).toHaveLength(0);
    expect(elements(baselines, Select)).toHaveLength(0);
    expect(view.button("Save profile").isDisabled).toBe(true);
  });

  it("adds, updates and removes goals and injuries by ID and saves only changed preferences", async () => {
    const initial = profileFixture();
    const accepted = { ...initial, subjectiveVersion: 4, subjective: { ...initial.subjective, trainingSplit: "Four days" } };
    const hub = mockProfileHub(() => initial, () => Response.json(accepted));
    await loadedProfile();
    choose("Goal status", "achieved");
    editText("Summary", "Run 10 km");
    press(renderProfile().button("Remove goal 2"));
    press(renderProfile().button("Add goal"));
    choose("Category", "muscle_gain", 1);
    editText("Summary", "Train twice", 1);
    editText("Body part", "Left ankle");
    choose("Injury status", "resolved");
    editText("Description", "Now pain free");
    press(renderProfile().button("Remove injury 2"));
    press(renderProfile().button("Add injury"));
    editText("Body part", "Wrist", 1);
    editText("Contraindications", "push-ups, dips", 1);
    editText("Training split", "Four days");
    editText("Preferred activities", "Cycling, Walking");
    editText("Target bedtime", "23:15");
    editText("Diet notes", "");
    expect(renderProfile().button("Save profile").isDisabled).toBe(false);
    press(renderProfile().button("Save profile"));
    await vi.waitFor(() => expect(renderProfile().button("Save profile").isDisabled).toBe(true));
    const bodies = requestBodies(hub, "PUT", "/profile");
    expect(bodies).toHaveLength(1);
    const patch = AppleHealthProfilePatchRequestSchema.parse(bodies[0]);
    expect(patch).toMatchObject({
      expectedSubjectiveVersion: 3,
      goals: {
        add: [{ category: "muscle_gain", status: "active", summary: "Train twice", updatedAt: expect.any(Number) }],
        update: [{ id: "goal-keep", patch: { summary: "Run 10 km", status: "achieved" } }], removeIds: ["goal-remove"],
      },
      injuries: {
        add: [{ bodyPart: "Wrist", notedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), contraindications: ["push-ups", "dips"] }],
        update: [{ id: "injury-keep", patch: { bodyPart: "Left ankle", description: "Now pain free", status: "resolved" } }],
        removeIds: ["injury-remove"],
      },
      trainingSplit: "Four days", preferredActivities: ["Cycling", "Walking"], dietNotes: null,
      sleepPreference: { targetBedtime: "23:15", targetWakeTime: "06:30", targetDurationMin: 480 },
    });
    const ids = [...initial.subjective.goals, ...initial.subjective.injuries, ...patch.goals!.add!, ...patch.injuries!.add!].map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(patch).not.toHaveProperty("customNotes");
    const write = hub.fetch.mock.calls.find(([url, init]) => url === base + "/profile" && init?.method === "PUT");
    const headers = new Headers(write?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-session");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("accept")).toBe("application/json");
    expect(renderProfile().field("Training split").value).toBe("Four days");
  });

  it("keeps invalid injuries and sleep times editable and sends no profile write", async () => {
    const hub = mockProfileHub(profileFixture);
    const view = await loadedProfile();
    press(view.button("Add injury"));
    press(renderProfile().button("Save profile"));
    await vi.waitFor(() => expect(elements(renderProfile().tree, Alert)).toHaveLength(1));
    expect(requestBodies(hub, "PUT", "/profile")).toHaveLength(0);
    editText("Body part", "Knee", 2);
    editText("Target wake time", "25:00");
    press(renderProfile().button("Save profile"));
    await vi.waitFor(() => expect(renderProfile().text).toContain("HH:MM"));
    expect(requestBodies(hub, "PUT", "/profile")).toHaveLength(0);
    expect(renderProfile().field("Body part", 2).value).toBe("Knee");
  });

  it("keeps a dirty draft across background reloads and detects a new subjective revision", async () => {
    let current = profileFixture();
    const hub = mockProfileHub(() => current);
    await loadedProfile();
    editText("Training split", "Pending edit");
    current = { ...current, objectiveVersion: 3, objective: { ...current.objective, latestWeightKg: 64 } };
    renderProfile(true, 1);
    await vi.waitFor(() => {
      const view = renderProfile(true, 1);
      expect(view.text).toMatch(/\b64\s+kg\b/);
      expect(view.text).not.toContain("Overwrite");
      expect(view.field("Training split").value).toBe("Pending edit");
    });
    current = { ...current, subjectiveVersion: 4, subjective: { ...current.subjective, trainingSplit: "External edit" } };
    renderProfile(true, 2);
    await vi.waitFor(() => {
      const view = renderProfile(true, 2);
      expect(view.text).toContain("Refresh latest");
      expect(view.field("Training split").value).toBe("Pending edit");
    });
    expect(requestBodies(hub, "PUT", "/profile")).toHaveLength(0);
  });

  it.each(["included", "missing"])("rebuilds Overwrite against the current version with the conflict snapshot %s", async (snapshot) => {
    const initial = profileFixture();
    const remote: AppleHealthProfile = { ...initial, subjectiveVersion: 4, subjective: {
      ...initial.subjective, trainingSplit: "Agent edit",
      goals: [...initial.subjective.goals, { ...initial.subjective.goals[0]!, id: "remote-goal" }],
    } };
    let writes = 0;
    const hub = mockProfileHub(() => writes ? remote : initial, () => {
      if (++writes === 1) return snapshot === "included" ? conflictResponse(remote)
        : Response.json({ error: "profile_version_conflict" }, { status: 409 });
      return Response.json({ ...initial, subjectiveVersion: 5, subjective: { ...initial.subjective, trainingSplit: "My draft" } });
    });
    await loadedProfile();
    editText("Training split", "My draft");
    press(renderProfile().button("Save profile"));
    await vi.waitFor(() => expect(renderProfile().text).toContain("Refresh latest"));
    expect(renderProfile().field("Training split").value).toBe("My draft");
    expect(elements<ComponentProps<typeof Alert>>(renderProfile().tree, Alert)[0]?.props).toMatchObject({ status: "warning", role: "alert" });
    press(renderProfile().button("Overwrite"));
    await vi.waitFor(() => expect(renderProfile().text).not.toContain("Overwrite"));
    const [original, retry] = requestBodies(hub, "PUT", "/profile");
    expect(original).toMatchObject({ expectedSubjectiveVersion: 3, trainingSplit: "My draft" });
    expect(original).not.toHaveProperty("goals");
    expect(retry).toMatchObject({ expectedSubjectiveVersion: 4, trainingSplit: "My draft", goals: { removeIds: ["remote-goal"] } });
    expect(hub.fetch.mock.calls.filter(([url, init]) => url === base + "/profile" && init?.method === "GET"))
      .toHaveLength(snapshot === "included" ? 1 : 2);
    expect(renderProfile().field("Training split").value).toBe("My draft");
  });

  it("fetches the latest profile on Refresh and replaces the draft only after that choice", async () => {
    const initial = profileFixture();
    let remote = initial;
    const hub = mockProfileHub(() => remote, () => {
      remote = { ...initial, subjectiveVersion: 4, subjective: { ...initial.subjective, trainingSplit: "Remote at conflict" } };
      return conflictResponse(remote);
    });
    await loadedProfile();
    editText("Training split", "Local typing");
    press(renderProfile().button("Save profile"));
    await vi.waitFor(() => expect(renderProfile().text).toContain("Overwrite"));
    expect(renderProfile().field("Training split").value).toBe("Local typing");
    remote = { ...remote, subjectiveVersion: 5, subjective: { ...remote.subjective, trainingSplit: "Newest remote edit" } };
    press(renderProfile().button("Refresh latest"));
    await vi.waitFor(() => expect(renderProfile().field("Training split").value).toBe("Newest remote edit"));
    expect(renderProfile().text).not.toContain("Overwrite");
    expect(renderProfile().button("Save profile").isDisabled).toBe(true);
    expect(hub.fetch.mock.calls.filter(([url, init]) => url === base + "/profile" && init?.method === "GET")).toHaveLength(2);
    expect(requestBodies(hub, "PUT", "/profile")).toHaveLength(1);
  });

  it("rolls back the selected previous version and displays the server's returned state", async () => {
    const initial = profileFixture();
    const hub = mockProfileHub(() => initial, () => Response.json({
      ...initial, subjectiveVersion: 4, subjective: { ...initial.subjective, trainingSplit: "Restored split" },
    }));
    const view = await loadedProfile();
    expect(view.text).toContain("added_goals_1");
    expect(view.text).not.toContain("v3 ·");
    choose("Previous revision", "1");
    press(renderProfile().button("Rollback to version"));
    await vi.waitFor(() => expect(renderProfile().field("Training split").value).toBe("Restored split"));
    expect(requestBodies(hub, "POST", "/profile/rollback")).toEqual([{ targetVersion: 1, expectedSubjectiveVersion: 3 }]);
    expect(renderProfile().button("Save profile").isDisabled).toBe(true);
  });

  it("keeps typed edits visible if a rollback also meets a version conflict", async () => {
    const initial = profileFixture();
    const hub = mockProfileHub(() => initial, () => conflictResponse({ ...initial, subjectiveVersion: 4 }));
    await loadedProfile();
    editText("Diet notes", "Still editing");
    choose("Previous revision", "1");
    press(renderProfile().button("Rollback to version"));
    await vi.waitFor(() => expect(renderProfile().text).toContain("Overwrite"));
    expect(renderProfile().text).toContain("Refresh latest");
    expect(renderProfile().field("Diet notes").value).toBe("Still editing");
    expect(requestBodies(hub, "POST", "/profile/rollback")).toEqual([{ targetVersion: 1, expectedSubjectiveVersion: 3 }]);
  });
});

const xunjiRoute = "/training-sources/xunji";
const unconfigured: XunjiSyncStatus = {
  source: "xunji", configured: false, enabled: false, authStatus: "unconfigured", consecutiveAuthFails: 0,
  backfillInProgress: false, schemaDriftCount: 0, schemaDriftKeys: [],
};
const configured: XunjiSyncStatus = { ...unconfigured, configured: true, enabled: true, authStatus: "ok", maskedKeyHint: "••••" };

function renderTraining(props: Partial<ComponentProps<typeof AppleHealthTrainingSection>> = {}) {
  const tree = renderWithHooks(() => AppleHealthTrainingSection({ connected: true, healthEnabled: true, ...props }));
  return {
    tree, text: visibleText(tree), button: (label: string) => buttonNamed(tree, label),
    field: (label: string) => labeledField<ComponentProps<typeof TextField>>(tree, TextField, label, 0),
    get file() { return elements<ComponentProps<"input">>(tree, "input")[0]!.props; },
    get chip() { return elements<ComponentProps<typeof Chip>>(tree, Chip)[0]?.props; },
    get toggle() { return elements<ComponentProps<typeof Switch>>(tree, Switch)[0]!.props; },
    get confirm() { return elements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!.props; },
  };
}

async function loadedTraining() {
  renderTraining();
  await vi.waitFor(() => expect(renderTraining().chip).toBeDefined());
  return renderTraining();
}

describe("Xunji training source settings", () => {
  it("only fetches while connected and shows an upgrade hint for a v1 Hub", async () => {
    const hub = mockHub();
    expect(renderTraining({ connected: false }).text).toContain("Hub offline");
    expect(hub.fetch).not.toHaveBeenCalled();
    renderTraining();
    await vi.waitFor(() => expect(renderTraining().text).toContain("Upgrade the Hub to connect Xunji."));
    expect(elements(renderTraining().tree, Alert)).toHaveLength(0);
    expect(elements(renderTraining().tree, TextField)).toHaveLength(0);
    expect(hub.fetch.mock.calls[0]).toMatchObject([base + xunjiRoute + "?v=2", { method: "GET" }]);
  });

  it("saves a write-only key bound to the chosen origin and syncs the configured source", async () => {
    const apiKey = "xjllm_test_only_12345";
    const origin = "https://training.example";
    const endpoint = origin + "/training-proxy";
    const nextStatus = { ...configured, boundOrigin: origin };
    const hub = mockHub({}, (path, init) => {
      if (path === xunjiRoute) return Response.json(init.method === "PUT" ? nextStatus : unconfigured);
      if (path === xunjiRoute + "/sync") return Response.json({ ok: true, sessionCount: 1,
        status: { ...nextStatus, lastSyncedDate: "2026-12-01" } });
    });
    const view = await loadedTraining();
    expect(view.chip).toMatchObject({ children: "Not connected", color: "default" });
    expect(view.button("Connect").isDisabled).toBe(true);
    expect(view.field("API key").value).toBe("");
    expect(elements<ComponentProps<typeof Input>>(view.tree, Input)[0]!.props.type).toBe("password");
    expect(() => view.field("Base URL")).toThrow();
    view.toggle.onChange?.(true);
    expect(elements<ComponentProps<typeof Input>>(renderTraining().tree, Input).map((item) => item.props.type)).toEqual(["url", "password"]);
    renderTraining().field("Base URL").onChange?.(endpoint);
    renderTraining().field("API key").onChange?.(apiKey);
    press(renderTraining().button("Connect"));
    await vi.waitFor(() => expect(renderTraining().chip).toMatchObject({ children: "Connected", color: "success" }));
    const put = hub.fetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(put).toMatchObject([base + xunjiRoute + "?v=2", { method: "PUT", redirect: "error" }]);
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ apiKey, baseUrl: endpoint });
    expect(renderTraining().field("API key").value).toBe("");
    expect(renderTraining().field("Base URL").value).toBe(endpoint);
    expect(renderTraining().button("Save").isDisabled).toBe(true);
    expect(renderTraining().text).not.toContain("xjllm_");
    expect(renderTraining().text).toContain(origin);
    press(renderTraining().button("Sync Now"));
    await vi.waitFor(() => expect(renderTraining().text).toContain("2026-12-01"));
    expect(hub.fetch.mock.calls.find(([, init]) => init?.method === "POST")).toMatchObject([
      base + xunjiRoute + "/sync?v=2", { method: "POST" },
    ]);
    renderTraining().field("API key").onChange?.(apiKey);
    renderTraining().toggle.onChange?.(false);
    expect(renderTraining().field("API key").value).toBe("");
    renderTraining().field("API key").onChange?.("replacement-key-for-official-origin");
    press(renderTraining().button("Save"));
    await vi.waitFor(() => expect(hub.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(2));
    expect(JSON.parse(String(hub.fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ baseUrl: "https://trains.xunjiapp.cn" });
  });

  it("requires a new key when a reload reports a changed origin", async () => {
    let origin = "https://first.example";
    const hub = mockHub({}, (path) => path === xunjiRoute ? Response.json({ ...configured, boundOrigin: origin }) : undefined);
    const before = await loadedTraining();
    before.field("API key").onChange?.("a-new-key-for-the-first-origin");
    expect(renderTraining().button("Save").isDisabled).toBe(false);
    origin = "https://second.example";
    const after = () => renderTraining({ reloadKey: 1 });
    after();
    await vi.waitFor(() => {
      expect(after().field("Base URL").value).toBe(origin);
      expect(after().field("API key").value).toBe("");
      expect(after().button("Save").isDisabled).toBe(true);
    });
    expect(hub.fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it.each([
    { patch: { backfillInProgress: true, backfillProgressDays: 0, backfillTotalDays: 30 }, label: "Backfilling · 0/30", color: "accent" },
    { patch: { authStatus: "reauth_required" }, label: "Reauth required", color: "warning" },
    { patch: { authStatus: "error" }, label: "Error", color: "danger" },
  ] as const)("shows $label with safe synchronization diagnostics", async ({ patch, label, color }) => {
    const lastSyncAt = Date.UTC(2026, 11, 1, 9, 42);
    mockHub({}, (path) => path === xunjiRoute ? Response.json({ ...configured, ...patch,
      boundOrigin: "https://trains.xunjiapp.cn", lastSyncedDate: "2026-12-01", lastSyncAt, schemaDriftCount: 7,
      lastError: "Upstream rejected xjllm_fixture_long_12345", maskedKeyHint: "xjllm_••••",
    }) : undefined);
    const view = await loadedTraining();
    expect(view.chip).toMatchObject({ children: label, color, size: "sm", variant: "soft" });
    expect(view.text).toContain("2026-12-01");
    expect(view.text).toContain(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(lastSyncAt));
    expect(view.text).toContain("Schema drift count 7");
    expect(view.text).not.toContain("Bound origin");
    expect(view.text).not.toContain("xjllm_");
    expect(view.field("API key").value).toBe("");
    expect(visibleText(elements(view.tree, Alert)[0])).toContain("Upstream rejected");
  });

  it("tracks background backfill to completion without another manual sync", async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockHub({}, (path) => path === xunjiRoute ? Response.json({ ...configured, backfillInProgress: ++reads === 1,
      backfillProgressDays: reads, backfillTotalDays: 2 }) : undefined);
    expect((await loadedTraining()).chip?.children).toBe("Backfilling · 1/2");
    await vi.advanceTimersByTimeAsync(2500);
    renderTraining();
    await vi.waitFor(() => expect(renderTraining().chip?.children).toBe("Connected"));
    await vi.advanceTimersByTimeAsync(5000);
    renderTraining();
    expect(reads).toBe(2);
  });

  it("distinguishes rejected upstream credentials from Hub authentication", async () => {
    mockHub({}, (path, init) => path !== xunjiRoute ? undefined : init.method === "GET"
      ? Response.json(unconfigured) : Response.json({ error: "xunji_auth_failed" }, { status: 502 }));
    const view = await loadedTraining();
    view.field("API key").onChange?.("xjllm_test_only_bad_key");
    press(renderTraining().button("Connect"));
    await vi.waitFor(() => expect(renderTraining().text).toContain("Xunji rejected this API key."));
    expect(renderTraining().text).not.toMatch(/trusted desktop|xjllm_/);
    expect(renderTraining().field("API key").value).toBe("");
  });

  it("cancels back to Disconnect and restores fallback focus after removing the credential", async () => {
    const hub = mockHub({}, (path, init) => path === xunjiRoute ? Response.json(init.method === "DELETE" ? unconfigured : configured) : undefined);
    await loadedTraining();
    const close = new Control();
    const props = { fallbackFocusRef: { current: close as unknown as HTMLElement }, healthEnabled: false };
    const view = () => renderTraining(props);
    expect(view().button("Sync Now").isDisabled).toBe(true);
    const trigger = press(view().button("Disconnect"));
    expect(view().confirm).toMatchObject({ open: true, title: "Disconnect Xunji?" });
    view().confirm.onCancel();
    expect(view().confirm.open).toBe(false);
    view().confirm.onCloseComplete?.();
    expect(trigger.focus).toHaveBeenCalledOnce();
    expect(hub.fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    press(view().button("Disconnect"), trigger);
    view().confirm.onConfirm();
    await vi.waitFor(() => expect(view().chip?.children).toBe("Not connected"));
    expect(() => view().button("Disconnect")).toThrow();
    trigger.isConnected = false;
    view().confirm.onCloseComplete?.();
    expect(close.focus).toHaveBeenCalledOnce();
    expect(hub.fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toMatchObject([[base + xunjiRoute + "?v=2", { method: "DELETE" }]]);
  });
});

describe("Training record import settings", () => {
  const result: TrainingFileImportResponse = {
    ok: true, importId: "file-import", format: "csv", source: "csv_import", importedSessions: 1,
    updatedSessions: 0, skippedSessions: 0, fusedWorkouts: 1, sessionIds: ["session-1"], errors: [],
  };

  function pick(file: File, picker = renderTraining().file) {
    const input = { files: [file], value: file.name };
    picker.onChange?.({ currentTarget: input } as never);
    return input;
  }

  it.each([
    ["csv", "text/csv", "Date,Exercise\n2026-12-01,Squat"],
    ["json", "application/json", '[{"localDate":"2026-12-01","title":"Squat"}]'],
  ] as const)("uploads the original %s file, shows the result and accepts the same file again", async (format, type, content) => {
    let uploads = 0;
    const hub = mockHub({}, (path) => {
      if (path !== "/training/import") return;
      ++uploads;
      return Response.json({ ...result, format, source: format === "json" ? "json_import" : "csv_import",
        importedSessions: uploads === 1 ? 1 : 0, updatedSessions: uploads === 1 ? 0 : 1 });
    });
    const view = renderTraining();
    const button = view.button("Import CSV / JSON");
    expect(button).toMatchObject({ variant: "secondary", isDisabled: false });
    expect(view.file).toMatchObject({ type: "file", accept: ".csv,.json,text/csv,application/json", className: "hidden" });
    expect(view.text).not.toContain("Imported sessions");
    const picker = new Control();
    (view.file.ref as { current: unknown }).current = picker;
    press(button);
    expect(picker.click).toHaveBeenCalledOnce();

    const file = new File([content], "训练." + format, { type });
    expect(pick(file).value).toBe("");
    expect(renderTraining().button("Importing…")).toMatchObject({ isPending: true, isDisabled: true });
    expect(renderTraining().file.disabled).toBe(true);
    pick(file, view.file);
    await vi.waitFor(() => expect(renderTraining().text).toContain("Imported sessions 1"));
    expect(uploads).toBe(1);
    const request = hub.fetch.mock.calls.find(([url]) => url === base + "/training/import?v=2&format=" + format);
    expect(request?.[1]?.body).toBe(file);
    expect(new Headers(request?.[1]?.headers).get("content-type")).toBe(type);
    expect(renderTraining().text).toContain("Fused workouts 1");
    expect(renderTraining().text).toContain("Errors 0");
    expect(renderTraining().chip).toMatchObject({ children: "Import complete", color: "success" });
    expect(elements(renderTraining().tree, Alert)).toHaveLength(0);

    expect(pick(file).value).toBe("");
    await vi.waitFor(() => expect(renderTraining().text).toContain("Updated sessions 1"));
    expect(renderTraining().text).toContain("Imported sessions 0");
    expect(uploads).toBe(2);
  });

  it("keeps successful counts beside a row-level import error", async () => {
    mockHub({}, (path) => path === "/training/import" ? Response.json({ ...result, errors: [
      { row: 3, field: "date", code: "invalid_date", message: "Invalid training date." },
    ] }) : undefined);
    pick(new File(["fixture"], "partial.csv"));
    await vi.waitFor(() => expect(renderTraining().chip).toMatchObject({ children: "Completed with errors", color: "warning" }));
    const view = renderTraining();
    expect(view.text).toContain("Imported sessions 1");
    expect(view.text).toContain("Errors 1");
    const alert = elements<ComponentProps<typeof Alert>>(view.tree, Alert)[0]!;
    expect(alert.props).toMatchObject({ status: "warning", role: "alert" });
    expect(visibleText(alert)).toContain("Row 3 Invalid training date.");
  });

  it("reports an upload failure and clears it after a successful retry", async () => {
    let attempts = 0;
    mockHub({}, (path) => {
      if (path !== "/training/import") return;
      return ++attempts === 1 ? Response.json({ error: "training_import_file_too_large", message: "Training import exceeds 10 MiB." }, { status: 413 })
        : Response.json(result);
    });
    pick(new File(["oversized fixture"], "large.csv"));
    await vi.waitFor(() => expect(visibleText(elements(renderTraining().tree, Alert)[0])).toContain("Import failed Training import exceeds 10 MiB."));
    expect(renderTraining().text).not.toContain("Imported sessions");
    expect(renderTraining().button("Import CSV / JSON").isDisabled).toBe(false);
    pick(new File(["smaller fixture"], "small.csv"));
    await vi.waitFor(() => expect(renderTraining().text).toContain("Import complete"));
    expect(elements(renderTraining().tree, Alert)).toHaveLength(0);
  });

  it("ignores a late upload response after reconnecting", async () => {
    let finishFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => { finishFirst = resolve; });
    let uploads = 0;
    mockHub({}, (path) => path === "/training/import" ? (++uploads === 1 ? first : Response.json(result)) : undefined);
    pick(new File(["first"], "first.csv"));
    renderTraining({ connected: false });
    pick(new File(["second"], "second.csv"));
    await vi.waitFor(() => expect(renderTraining().text).toContain("Imported sessions 1"));
    finishFirst(Response.json({ ...result, importedSessions: 9 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(renderTraining().text).toContain("Imported sessions 1");
    expect(uploads).toBe(2);
  });

  it.each([{ healthEnabled: false }, { connected: false }])("disables uploads when %o", (props) => {
    const hub = mockHub();
    const view = renderTraining(props);
    expect(view.button("Import CSV / JSON").isDisabled).toBe(true);
    expect(view.file.disabled).toBe(true);
    pick(new File(["fixture"], "blocked.csv"), view.file);
    expect(hub.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
});

describe("Web training API", () => {
  it("encodes filters and session IDs and parses training writes, fusion and deletion", async () => {
    const id = "session/one";
    const session: HealthTrainingSession = {
      id, canonicalSessionId: id, contentRevision: 1, source: "manual", externalId: null, localDate: "2026-12-01",
      timezone: "UTC", category: "strength", title: null, notes: null, startMs: null, endMs: null, durationSec: null,
      rpe: null, totalVolumeKg: 0, totalHardSets: 0, fusedWorkoutHkUuid: null, fusionConfidence: null, fusionMethod: null,
      createdAt: 1, updatedAt: 1, rawMeta: null, exercises: [], workoutLinks: [],
    };
    const receipt = { ok: true, action: "log_training", sessionId: id, canonicalSessionId: id, contentRevision: 1, updatedAt: 1 };
    const write = { session, fusion: null, replayed: false, receipt };
    const hub = mockHub({}, (path, init) => {
      if (path === "/training/sessions" && init.method === "GET") return Response.json({
        fromDate: session.localDate, toDate: session.localDate, totalSessions: 1, sessions: [session], summary: {
          sessionCount: 1, totalVolumeKg: 0, totalHardSets: 0, weeklyHardSetsByMuscle: {}, weeklyBreakdown: [], e1rmProgression: [],
        },
      });
      if (path === "/training/sessions" && init.method === "POST") return Response.json({ ...write, created: true });
      if (path === "/training/sessions/session%2Fone" && init.method === "PATCH") return Response.json(write);
      if (path === "/training/sessions/session%2Fone" && init.method === "DELETE") {
        return Response.json({ ok: true, sessionId: id, deleted: true, replayed: false, receipt });
      }
      if (path === "/training/fuse" && init.method === "POST") return Response.json({
        ok: true, action: "link", workoutHkUuid: "w", sessionId: id, canonicalSessionId: id, fusedWorkoutHkUuid: "w",
        fusionConfidence: 1, fusionMethod: "manual", linkedWorkoutUuids: ["w"], replayed: false, receipt: { ...receipt, action: "workout_fusion" },
      });
    });
    await expect(fetchHealthTrainingSessions({ source: "manual", includeSets: false, exercise: "barbell & bench" }))
      .resolves.toMatchObject({ sessions: [session] });
    const filters = new URL(hub.fetch.mock.calls[0]![0], "http://localhost").searchParams;
    expect(Object.fromEntries(filters)).toMatchObject({ source: "manual", includeSets: "false", exercise: "barbell & bench", v: "2" });
    await expect(createHealthTrainingSession({ source: "manual", localDate: session.localDate, timezone: "UTC" }))
      .resolves.toMatchObject({ created: true, session });
    await expect(updateHealthTrainingSession(id, { title: "New title" })).resolves.toMatchObject({ session, receipt });
    await expect(fuseHealthWorkout({ sessionId: id, workoutHkUuid: "w", action: "link" })).resolves.toMatchObject({ linkedWorkoutUuids: ["w"] });
    await expect(deleteHealthTrainingSession(id, "delete/1")).resolves.toMatchObject({ sessionId: id, deleted: true });
    expect(new URL(hub.fetch.mock.calls.at(-1)![0], "http://localhost").searchParams.get("idempotencyKey")).toBe("delete/1");
    expect(hub.fetch.mock.calls.every(([url]) => new URL(url, "http://localhost").searchParams.get("v") === "2")).toBe(true);
  });

  it("streams a training import file and validates the Phase 3 response", async () => {
    const result = { ok: true, importId: "file-1", format: "json", source: "json_import", importedSessions: 1,
      updatedSessions: 0, skippedSessions: 0, fusedWorkouts: 0, sessionIds: ["s1"], errors: [] };
    const hub = mockHub({}, (path) => path === "/training/import" ? Response.json(result) : undefined);
    const file = new File(["[]"], "训练 01.json");
    await expect(uploadTrainingImportFile(file)).resolves.toEqual(result);
    const [path, options] = hub.fetch.mock.calls[0]!;
    expect(path).toBe(base + "/training/import?v=2&format=json");
    expect(options).toMatchObject({ method: "POST", body: file, redirect: "error", credentials: "same-origin" });
    const headers = new Headers(options?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-health-import-filename")).toBe(encodeURIComponent(file.name));
    expect(headers.has("Authorization")).toBe(true);
  });
});
