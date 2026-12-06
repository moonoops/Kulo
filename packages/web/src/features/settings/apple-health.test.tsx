import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { Alert, Button, Chip, Disclosure, Label, Modal, Select, Switch, Table, Tabs, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { makeConnection } from "../../../test/helpers/fixtures";
import { findElements, renderWithHooks, resetReactHarness, unmountReactHarness, visibleText } from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SecretField, SelectField, SettingsTable, StatusAlert, SwitchRow, FoldSection, FormField } from "../../components/ui-primitives";
import { AppleHealthConfigModal } from "./apple-health-modal";
import { AppleHealthProfileSection, AppleHealthTrainingSection } from "./apple-health-profile-section";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import { CredentialConfigModal } from "./connection-followup";
import { fetchAppleHealthCoverage, uploadTrainingImportFile, type AppleHealthCoverageResponse, type AppleHealthOwnerStatusView } from "./health-api";
import { AddAppModal } from "./mcp-add-modal";
import { SettingsList } from "./settings-layout";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("../../kulo-i18n", () => {
  const t = (_zh: string, en: string) => en;
  return { translate: t, useI18n: () => ({ t, locale: "en" }) };
});

const WRAPPERS = new Set<unknown>([
  StatusAlert, SwitchRow, SelectField, SecretField, SettingsTable, FormField, FoldSection,
]);
function expandUi(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expandUi);
  if (!isValidElement<Record<string, unknown>>(node)) return node;
  if (node.type === AppModal) {
    const { headerAction, children, footer } = node.props;
    return { ...node, props: { ...node.props, children: [headerAction, children, footer].map((x) => expandUi(x as ReactNode)) } };
  }
  const fn = typeof node.type === "function" ? node.type : null;
  if (fn && (WRAPPERS.has(fn) || fn.name === "HealthRow" || fn.name === "EntryCard")) {
    return expandUi((fn as (p: unknown) => ReactNode)(node.props));
  }
  return { ...node, props: { ...node.props, children: expandUi(node.props.children as ReactNode) } };
}

class Control { isConnected = true; focus = vi.fn(); click = vi.fn(); }
const press = (b: ComponentProps<typeof Button>, target = new Control()) => {
  b.onPress?.({ target } as never);
  return target;
};
function viewOf(render: () => ReactNode) {
  const tree = expandUi(renderWithHooks(render));
  const labeled = <T,>(type: unknown, label: string) =>
    findElements<T>(tree, type).find((n) => findElements(n, Label).some((e) => visibleText(e) === label))!.props;
  return {
    tree, text: visibleText(tree),
    sw: (l: string) => findElements<ComponentProps<typeof Switch>>(tree, Switch).find((i) => i.props["aria-label"] === l)!.props,
    btn: (l: string) => findElements<ComponentProps<typeof Button>>(tree, Button)
      .find((i) => i.props["aria-label"] === l || visibleText(i.props.children as ReactNode) === l)!.props,
    field: (l: string) => labeled<ComponentProps<typeof TextField>>(TextField, l),
    sel: (l?: string) => l ? labeled<ComponentProps<typeof Select>>(Select, l) : findElements<ComponentProps<typeof Select>>(tree, Select)[0]!.props,
    get file() { return findElements<ComponentProps<"input">>(tree, "input")[0]!.props; },
    get chip() { return findElements<ComponentProps<typeof Chip>>(tree, Chip)[0]?.props; },
    get toggle() { return findElements<ComponentProps<typeof Switch>>(tree, Switch)[0]!.props; },
    get confirm() { return findElements<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)[0]!.props; },
    get close() { return findElements<ComponentProps<typeof Modal.CloseTrigger>>(tree, Modal.CloseTrigger)[0]!.props; },
  };
}

const base = "/api/assistant/health", json = Response.json;
type StatusWire = Omit<AppleHealthOwnerStatusView, "ext"> & { ext?: Partial<NonNullable<AppleHealthOwnerStatusView["ext"]>> };
type Route = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;

function mockHub(overrides: Partial<StatusWire> = {}, ext?: Route) {
  const date = "2026-11-28";
  let job = overrides.importJob, rejectClear = false;
  let st: StatusWire = {
    config: { enabled: false, aiAccessEnabled: false, retentionDays: 90, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES] },
    clearEpoch: 2, clearedAt: 1, totalDays: 1, totalWorkouts: 0, totalSleepNights: 0, earliestDate: date, latestDate: date,
    sources: [{ sourceDeviceId: "paired/device", sourceKind: "ios", deviceName: "Test iPhone", sampleDays: 1, enabledCategories: ["activity"] }],
    ...overrides,
  };
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const p = new URL(url, "http://localhost").pathname.slice(base.length);
    const hit = ext?.(p, init);
    if (hit) return hit;
    if (["/config/ext", "/coverage", "/profile", "/checkins", "/training-sources/xunji"].includes(p)) {
      return json({ error: "not_found" }, { status: 404 });
    }
    if (p === "/status") return json({ ...st, importJob: job });
    if (p === "/summary") {
      return json({ dailyMetrics: [{ localDate: date, metric: "steps", sum: 42 }], sleepNights: [], workouts: [] });
    }
    if (p === "/config" && init.method === "PUT") {
      st = { ...st, config: { ...st.config, ...P.AppleHealthOwnerConfigUpdateSchema.parse(JSON.parse(String(init.body))) } };
      return json(st.config);
    }
    if (p === "/import" && init.method === "POST") {
      job = { jobId: "export-job", startedAt: 1, updatedAt: 1, status: "queued" };
      return json(job, { status: 202 });
    }
    if (p === "/import/export-job" && job) {
      job = { ...job, status: job.status === "queued" ? "running" : "succeeded", progressRecords: 24 };
      return json(job);
    }
    if (p === "/clear" && init.method === "POST") {
      if (rejectClear) {
        st.clearEpoch++;
        return json({ error: "clear_epoch_mismatch" }, { status: 409 });
      }
      st = { config: st.config, clearEpoch: st.clearEpoch + 1, clearedAt: 2, totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [] };
      return json({ ok: true, clearEpoch: st.clearEpoch, clearedAt: st.clearedAt });
    }
    if (p === "/sources/paired%2Fdevice" && init.method === "DELETE") {
      st.sources = [];
      return json({ ok: true });
    }
    throw new Error(`Unexpected: ${p}`);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, config: () => st.config, conflictOnClear: () => { rejectClear = true; } };
}

function mockV2(o: {
  status?: Partial<AppleHealthOwnerStatusView>;
  coverage?: P.AppleHealthMetricCoverageItem[] | AppleHealthCoverageResponse;
  checkins?: P.MainCheckin[];
} = {}) {
  let extCfg = o.status?.ext ?? P.AppleHealthExtConfigSchema.parse({});
  let checkins = o.checkins ?? [];
  return mockHub(o.status, (path, init) => {
    if (path === "/config/ext") {
      if (init.method === "PUT") extCfg = { ...extCfg, ...P.AppleHealthExtConfigUpdateSchema.parse(JSON.parse(String(init.body))) };
      return json(extCfg);
    }
    if (path === "/coverage") return json(o.coverage ?? []);
    if (path === "/checkins") return json({ checkins });
    const rec = checkins.find((e) => path === "/checkins/" + encodeURIComponent(e.id));
    if (rec && init.method === "PATCH") {
      const next = { ...rec, ...P.MainCheckinUpdateInputSchema.parse(JSON.parse(String(init.body))) };
      if (!next.enabled) next.pausedReason = "owner_paused"; else delete next.pausedReason;
      checkins = checkins.map((e) => e.id === next.id ? next : e);
      return json(next);
    }
    if (rec && init.method === "DELETE") {
      checkins = checkins.filter((e) => e.id !== rec.id);
      return json({ ok: true });
    }
  });
}

const bodies = (hub: ReturnType<typeof mockHub>, method: string, path: string) =>
  hub.fetch.mock.calls.filter(([u, i]) => u === base + path && i?.method === method).map(([, i]) => JSON.parse(String(i?.body)));
const modalView = () => viewOf(() => AppleHealthConfigModal({ open: true, connected: true, onClose: vi.fn() }));
async function loadedModal() {
  modalView();
  await vi.waitFor(() => expect(modalView().sw("Enable Apple Health").isDisabled).toBe(false));
  return modalView();
}

beforeEach(() => {
  resetReactHarness();
  vi.stubGlobal("HTMLElement", Control);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("window", { location: { search: "" }, sessionStorage: { getItem: () => "test-session" } });
});
afterEach(() => {
  unmountReactHarness();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Apple Health tabbed modal, consent, imports, coverage, and check-ins", () => {
  it("renders content-sized HeroUI Tabs, force-mounted panels, and persistent import banner", async () => {
    const hub = mockHub({ importJob: { jobId: "j1", status: "running", progressRecords: 12, startedAt: 1, updatedAt: 1 } });
    const view = await loadedModal();
    expect(findElements<ComponentProps<typeof AppModal>>(view.tree, AppModal)[0]?.props.confirmDiscardWhenDirty).toBeFalsy();
    const tabs = findElements<ComponentProps<typeof Tabs>>(view.tree, Tabs)[0]!;
    expect(findElements<ComponentProps<typeof Tabs.ListContainer>>(view.tree, Tabs.ListContainer)[0]?.props.className)
      .toBe("w-fit max-w-full min-w-0 shrink-0");
    expect(findElements<ComponentProps<typeof Tabs.List>>(view.tree, Tabs.List)[0]?.props.className).toBe("w-max");
    const tabEls = findElements<ComponentProps<typeof Tabs.Tab>>(view.tree, Tabs.Tab);
    expect(tabEls.map((e) => visibleText(e.props.children as ReactNode)))
      .toEqual(["Overview & Sync", "Profile", "Training & Check-ins"]);
    expect(tabEls.every((e) => e.props.className === "w-auto shrink-0 whitespace-nowrap")).toBe(true);
    const panels = findElements<ComponentProps<typeof Tabs.Panel>>(view.tree, Tabs.Panel);
    expect(panels.map((e) => [e.props.id, e.props.shouldForceMount, e.props.className])).toEqual([
      ["overview", true, "data-[inert=true]:hidden"],
      ["profile", true, "data-[inert=true]:hidden"],
      ["training", true, "data-[inert=true]:hidden"],
    ]);
    expect(findElements<ComponentProps<typeof Disclosure.Heading>>(panels[0], Disclosure.Heading)[0]?.props.level).toBe(3);
    expect(findElements<ComponentProps<typeof AppleHealthProfileSection>>(panels[1], AppleHealthProfileSection)[0]?.props)
      .toMatchObject({ connected: true, reloadKey: 0 });
    expect(findElements<ComponentProps<typeof AppleHealthTrainingSection>>(panels[2], AppleHealthTrainingSection)[0]?.props)
      .toMatchObject({ connected: true, healthEnabled: false, reloadKey: 0, fallbackFocusRef: view.close.ref });
    expect(visibleText(tabs)).not.toContain("12 records read");
    expect(view.text).toContain("12 records read");
    tabs.props.onSelectionChange?.("profile");
    expect(modalView().text).toContain("12 records read");
    for (const p of ["/config/ext", "/coverage", "/checkins"]) {
      expect(hub.fetch.mock.calls.some(([u]) => u === base + p)).toBe(true);
    }
  });

  it("persists consent, categories, retention, ZIP polling, clear conflict, and source removal", async () => {
    const hub = mockHub();
    const view = await loadedModal();
    expect(view.text).toContain("configured AI model provider");
    expect(view.text).toContain("health.sqlite is replicated over an encrypted connection");
    expect(findElements(view.tree, Switch)).toHaveLength(8);
    view.sw("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => expect(modalView().sw("Enable Apple Health").isSelected).toBe(true));
    expect(hub.config().aiAccessEnabled).toBe(false);
    modalView().sw("Allow Kulo chat to read health data").onChange?.(true);
    await vi.waitFor(() => expect(modalView().sw("Allow Kulo chat to read health data").isSelected).toBe(true));
    modalView().sw("Heart").onChange?.(false);
    await vi.waitFor(() => expect(modalView().sw("Heart").isSelected).toBe(false));
    modalView().sel().onChange?.("365");
    await vi.waitFor(() => expect(modalView().sel().value).toBe("365"));
    expect(bodies(hub, "PUT", "/config")).toEqual([
      { enabled: true }, { aiAccessEnabled: true },
      { allowedCategories: ["activity", "vitals", "sleep", "workouts", "body"] }, { retentionDays: 365 },
    ]);

    vi.useFakeTimers();
    const picker = new Control();
    (modalView().file.ref as { current: unknown }).current = picker;
    press(modalView().btn("Import health export (ZIP / XML)"));
    expect(picker.click).toHaveBeenCalledOnce();
    const file = new File(["zip"], "export.zip"), input = { files: [file], value: file.name };
    modalView().file.onChange?.({ currentTarget: input } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.value).toBe("");
    expect(modalView().text).toContain("Queued");
    await vi.advanceTimersByTimeAsync(1000);
    expect(modalView().text).toContain("Importing");
    await vi.advanceTimersByTimeAsync(1000);
    expect(modalView().text).toContain("Import complete");
    vi.useRealTimers();

    hub.conflictOnClear();
    press(modalView().btn("Clear all health data"));
    modalView().confirm.onConfirm();
    await vi.waitFor(() => expect(modalView().text).toContain("Health data was cleared elsewhere"));
    const rm = press(modalView().btn("Remove Test iPhone"));
    modalView().confirm.onConfirm();
    await vi.waitFor(() => expect(modalView().text).not.toContain("Test iPhone"));
    rm.isConnected = false;
    const close = new Control();
    (modalView().close.ref as { current: unknown }).current = close;
    modalView().confirm.onCloseComplete?.();
    expect(close.focus).toHaveBeenCalledOnce();
  });

  it.each([
    ["Unpaired", "default", { sources: [] }],
    ["Paused", "warning", {}],
    ["Paused", "warning", { sources: [], ext: P.AppleHealthExtConfigSchema.parse({ sourceState: "owner_paused" }) }],
    ["Syncing", "accent", { syncing: true }],
    ["Syncing", "accent", { importJob: { jobId: "j", status: "queued", startedAt: 1, updatedAt: 1 } }],
    ["Synced", "success", { sources: [], lastSyncedAt: 0, config: { enabled: true, aiAccessEnabled: false, allowedCategories: [], retentionDays: 90 } }],
    ["Degraded", "danger", { degraded: true, syncing: true, degradedReason: "Sync failed, token=hidden-381" }],
  ] as [string, string, Partial<AppleHealthOwnerStatusView>][])("shows %s sync badge", async (label, color, status) => {
    mockV2({ status });
    const view = await loadedModal();
    const access = findElements<ComponentProps<typeof SettingsList>>(view.tree, SettingsList).find((l) => l.props.label === "Sync and chat access");
    expect(findElements<ComponentProps<typeof Chip>>(access, Chip)[0]?.props).toMatchObject({ color, children: label });
    if (label === "Degraded") {
      expect(view.text).toContain("Sync failed");
      expect(view.text).not.toContain("hidden-381");
    }
  });

  it("renders coverage states, v2 ext consent, and scheduled check-ins", async () => {
    const items: P.AppleHealthMetricCoverageItem[] = [
      { metric: "steps", category: "activity", status: "ok", recent30dDays: 17, lastSampleDate: "2026-11-27" },
      { metric: "resting_heart_rate_bpm", category: "heart", status: "no_data", recent30dDays: 0 },
      { metric: "hrv_sdnn_ms", category: "heart", status: "locked" },
      { metric: "exercise_minutes", category: "activity", status: "backfilling" },
      { metric: "mindful_minutes", category: "lifestyle", status: "category_disabled" },
      { metric: "future_metric", category: "lifestyle", status: "os_unsupported" },
    ];
    const daily: P.MainCheckin = {
      id: "health/daily", domain: "health", title: "Sleep review", enabled: true, version: 1,
      schedule: { kind: "daily", hour: 7, minute: 5, timezone: "Asia/Shanghai" },
      topicId: "health", boundConversationId: 1, instruction: "Review", createdAt: 10, updatedAt: 10,
    };
    const checkins: P.MainCheckin[] = [
      daily,
      { ...daily, id: "w", title: "Weekly", schedule: { kind: "weekly", hour: 18, minute: 20, daysOfWeek: [1, 5], timezone: "UTC" } },
      { ...daily, id: "i", title: "Walk", schedule: { kind: "interval", everySeconds: 5400 } },
    ];
    const hub = mockV2({ coverage: { items, sourceDeviceId: "watch", updatedAt: 10 }, checkins });
    const view = await loadedModal();
    expect(findElements<ComponentProps<typeof Table.ScrollContainer>>(view.tree, Table.ScrollContainer)[0]!.props.className).toContain("scrollbar");
    const rows = findElements(view.tree, Table.Row);
    expect(rows.map((r) => findElements(r, Chip).map(visibleText)[0]))
      .toEqual(["Available", "No data", "Locked", "Backfilling", "Category disabled", "Unsupported on this OS"]);
    expect(findElements(rows[0], Table.Cell).map(visibleText)).toEqual(["Steps", "Available", "17 d", "2026-11-27"]);
    for (const s of ["Daily 07:05", "Weekly Mon, Fri 18:20", "Every 90 min"]) expect(view.text).toContain(s);
    view.sw("Lifestyle").onChange?.(false);
    await vi.waitFor(() => expect(modalView().sw("Lifestyle").isSelected).toBe(false));
    modalView().sw("Enable Apple Health").onChange?.(true);
    await vi.waitFor(() => expect(modalView().sw("Enable Apple Health").isSelected).toBe(true));
    expect(bodies(hub, "PUT", "/config/ext")).toEqual([{ extAllowedCategories: [] }, { sourceState: "receiving" }]);
    press(modalView().btn("Pause Sleep review"));
    await vi.waitFor(() => expect(modalView().btn("Resume Sleep review").isDisabled).toBe(false));
    press(modalView().btn("Delete Sleep review"));
    modalView().confirm.onConfirm();
    await vi.waitFor(() => expect(modalView().text).not.toContain("Sleep review"));
    await expect(fetchAppleHealthCoverage()).resolves.toMatchObject({ items, sourceDeviceId: "watch" });
    mockV2({ coverage: items });
    await expect(fetchAppleHealthCoverage()).resolves.toEqual({ items });
  });
});

const profileFixture = (): P.AppleHealthProfile => ({
  subjectiveVersion: 3, objectiveVersion: 2, updatedBy: "owner_ios", updatedAt: 100,
  subjective: {
    goals: [
      { id: "g1", category: "endurance", summary: "Run", targetMetric: "exercise_minutes", targetValue: 90, status: "active", updatedAt: 100 },
      { id: "g2", category: "endurance", summary: "Old", status: "active", updatedAt: 100 },
    ],
    injuries: [{ id: "i1", bodyPart: "Ankle", status: "recovering", description: "Avoid", contraindications: ["jumps"], notedAt: "2026-11-20" }],
    trainingSplit: "Three days", preferredActivities: ["Running"], dietNotes: "Pack lunch",
    sleepPreference: { targetBedtime: "22:30", targetWakeTime: "06:30", targetDurationMin: 480 },
    customNotes: [{ id: "n1", text: "Private", updatedAt: 1 }],
  },
  objective: {
    birthYear: 1990, biologicalSex: "female", latestHeightCm: 172, latestWeightKg: 65.5,
    latestBodyFatPct: 23, latestBmi: 22.1, estimatedMaxHrBpm: 183, rhrBaseline30d: 58,
    hrvBaseline30d: 43, sleepMidpointBaseline30d: "02:15", weeklyCardioMinutesAvg4w: 147, recomputedAt: 100,
  },
  revisions: [
    { version: 3, changedBy: "owner_ios", changeSummary: "cur", createdAt: 100 },
    { version: 1, changedBy: "agent", changeSummary: "added_goals_1", createdAt: 20 },
  ],
});

describe("Apple Health profile, Xunji training, imports, and M10 modals", () => {
  it("handles profile v1 hint, baselines, validation, diff save, 409 overwrite, and rollback", async () => {
    const pv = () => viewOf(() => AppleHealthProfileSection({ connected: true, reloadKey: 0 }));
    mockHub();
    pv();
    await vi.waitFor(() => expect(pv().text).toContain("Upgrade the Hub"));

    resetReactHarness();
    const init = profileFixture();
    const rem: P.AppleHealthProfile = { ...init, subjectiveVersion: 4, subjective: { ...init.subjective, trainingSplit: "Agent" } };
    let writes = 0;
    const hub = mockHub({}, (p, i) => {
      if (p === "/profile" && i.method === "GET") return json(writes ? rem : init);
      if (p === "/profile" && i.method === "PUT") {
        if (++writes === 1) return json({ error: "profile_version_conflict", currentSubjectiveVersion: 4, profile: rem }, { status: 409 });
        return json({ ...rem, subjectiveVersion: 5, subjective: { ...rem.subjective, trainingSplit: "Four days" } });
      }
      if (p === "/profile/rollback" && i.method === "POST") return json({ ...rem, subjectiveVersion: 6, subjective: { ...rem.subjective, trainingSplit: "Restored" } });
    });
    pv();
    await vi.waitFor(() => expect(pv().text).toContain("Objective baselines"));
    for (const v of ["1990", "Female", "172 cm", "65.5 kg", "23%", "22.1", "58 bpm", "43 ms", "183 bpm", "02:15", "147 min/wk"]) {
      expect(pv().text).toContain(v);
    }
    pv().field("Target wake time").onChange?.("25:00");
    press(pv().btn("Save profile"));
    await vi.waitFor(() => expect(pv().text).toContain("HH:MM"));
    expect(bodies(hub, "PUT", "/profile")).toHaveLength(0);

    pv().field("Target wake time").onChange?.("06:30");
    pv().field("Training split").onChange?.("Four days");
    press(pv().btn("Remove goal 2"));
    press(pv().btn("Save profile"));
    await vi.waitFor(() => expect(pv().text).toContain("Overwrite"));
    press(pv().btn("Overwrite"));
    await vi.waitFor(() => {
      expect(pv().text).not.toContain("Overwrite");
      expect(pv().btn("Save profile").isPending).toBe(false);
    });
    const [p1, p2] = bodies(hub, "PUT", "/profile").map((b) => P.AppleHealthProfilePatchRequestSchema.parse(b));
    expect(p1).toMatchObject({ expectedSubjectiveVersion: 3, trainingSplit: "Four days", goals: { removeIds: ["g2"] } });
    expect(p2).toMatchObject({ expectedSubjectiveVersion: 4, trainingSplit: "Four days" });

    pv().sel("Previous revision").onChange?.("1");
    press(pv().btn("Rollback to version"));
    await vi.waitFor(() => expect(pv().field("Training split").value).toBe("Restored"));
    expect(bodies(hub, "POST", "/profile/rollback")).toEqual([{ targetVersion: 1, expectedSubjectiveVersion: 5 }]);
  });

  it("saves write-only Xunji key, redacts xjllm_, polls backfill, restores focus, and streams imports", async () => {
    const xUnconf: P.XunjiSyncStatus = {
      source: "xunji", configured: false, enabled: false, authStatus: "unconfigured",
      consecutiveAuthFails: 0, backfillInProgress: false, schemaDriftCount: 0, schemaDriftKeys: [],
    };
    const xConf: P.XunjiSyncStatus = { ...xUnconf, configured: true, enabled: true, authStatus: "ok", maskedKeyHint: "••••" };
    const impOk: P.TrainingFileImportResponse = {
      ok: true, importId: "f1", format: "csv", source: "csv_import",
      importedSessions: 1, updatedSessions: 0, skippedSessions: 0, fusedWorkouts: 1, sessionIds: ["s1"], errors: [],
    };
    const tv = (props: Partial<ComponentProps<typeof AppleHealthTrainingSection>> = {}) =>
      viewOf(() => AppleHealthTrainingSection({ connected: true, healthEnabled: true, ...props }));
    let reads = 0;
    const hub = mockHub({}, (p, i) => {
      if (p === "/training-sources/xunji") {
        if (i.method === "PUT") return json({ ...xConf, boundOrigin: "https://training.example", backfillInProgress: true, backfillProgressDays: 1, backfillTotalDays: 2, lastError: "Rejected xjllm_secret_99" });
        if (i.method === "DELETE") return json(xUnconf);
        return json(++reads === 1 ? xUnconf : { ...xConf, boundOrigin: "https://training.example", backfillInProgress: false });
      }
      if (p === "/training/import") return json({ ...impOk, errors: [{ row: 3, field: "date", code: "invalid_date", message: "Bad date" }] });
    });
    tv();
    await vi.waitFor(() => expect(tv().chip?.children).toBe("Not connected"));
    vi.useFakeTimers();
    tv().toggle.onChange?.(true);
    tv().field("Base URL").onChange?.("https://training.example/proxy");
    tv().field("API key").onChange?.("xjllm_secret_99");
    press(tv().btn("Connect"));
    await vi.advanceTimersByTimeAsync(0);
    expect(tv().chip?.children).toBe("Backfilling · 1/2");
    expect(tv().field("API key").value).toBe("");
    expect(tv().text).not.toContain("xjllm_");
    await vi.advanceTimersByTimeAsync(2500);
    tv();
    await vi.advanceTimersByTimeAsync(0);
    expect(tv().chip?.children).toBe("Connected");
    vi.useRealTimers();

    const close = new Control(), fRef = { fallbackFocusRef: { current: close as unknown as HTMLElement } };
    const trig = press(tv(fRef).btn("Disconnect"));
    tv().confirm.onConfirm();
    await vi.waitFor(() => expect(tv().chip?.children).toBe("Not connected"));
    trig.isConnected = false;
    tv(fRef).confirm.onCloseComplete?.();
    expect(close.focus).toHaveBeenCalledOnce();

    const csv = new File(["Date\n2026-12-01"], "t.csv", { type: "text/csv" });
    tv().file.onChange?.({ currentTarget: { files: [csv], value: "t.csv" } } as never);
    await vi.waitFor(() => expect(tv().text).toContain("Row 3 Bad date"));
    expect(hub.fetch.mock.calls.some(([u]) => u === base + "/training/import?v=2&format=csv")).toBe(true);

    mockHub({}, (p) => p === "/training/import" ? json({ ...impOk, format: "json", source: "json_import" }) : undefined);
    await expect(uploadTrainingImportFile(new File(["[]"], "训练 01.json"))).resolves.toMatchObject({ format: "json", importedSessions: 1 });
  });

  it("enforces M10 AppModal dirty-discard policy and removes redundant third-party Alerts", () => {
    const noop = () => {};
    const conn = makeConnection({ kind: "mcp", category: "app", mcpTransport: "http", mcpAuthMode: "oauth", url: "https://mcp.linear.app/mcp" });
    const renderOne = (el: () => ReactNode) => {
      resetReactHarness();
      return expandUi(renderWithHooks(el));
    };
    const dirty = [
      renderOne(() => CredentialConfigModal({ open: true, mode: "create", initialKind: "ssh", connected: true, available: true, onSaved: noop, onClose: noop })),
      renderOne(() => HomeAssistantConfigModal({ open: true, snapshot: { enabled: true, connected: false, hasToken: false, curatedEntities: 0 }, connected: true, localHost: true, onClose: noop })),
      renderOne(() => AddAppModal({ open: true, applications: [], presets: [], existingConnections: [], connected: true, vaultAvailable: true, localHost: true, onSelectApplication: noop, onSavedMcp: noop, onStartOAuth: noop, onClose: noop })),
      renderOne(() => ComposioConfigModal({ open: true, connected: true, vaultAvailable: true, onSaved: noop, onClose: noop })),
    ];
    for (const t of dirty) expect(findElements<ComponentProps<typeof AppModal>>(t, AppModal)[0]?.props.confirmDiscardWhenDirty).toBe(true);
    expect(findElements(dirty[3], Alert)).toHaveLength(0);

    for (const t of [
      renderOne(() => McpOAuthModal({ open: true, connection: conn, onCompleted: noop, onClose: noop })),
      renderOne(() => ComposioAppsModal({ open: true, connection: conn, connected: true, onClose: noop })),
    ]) {
      expect(findElements<ComponentProps<typeof AppModal>>(t, AppModal)[0]?.props.confirmDiscardWhenDirty).toBeFalsy();
      expect(findElements(t, Alert)).toHaveLength(0);
    }
  });
});
