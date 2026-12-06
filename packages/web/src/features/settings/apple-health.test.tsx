import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { Alert, Button, Chip, Disclosure, Label, Modal, Select, Switch, Table, Tabs, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { has } from "../../../test/helpers/ssr-harness";
import { eq, makeConnection, mo, noop } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SecretField, SelectField, SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { AppleHealthConfigModal } from "./apple-health-modal";
import { AppleHealthProfileSection, AppleHealthTrainingSection } from "./apple-health-profile-section";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import { CredentialConfigModal } from "./connection-followup";
import * as hapi from "./health-api";
import { AddAppModal } from "./mcp-add-modal";
import { SettingsList } from "./settings-layout";

vi.mock("react", async (o) => (await import("../../../test/helpers/react-harness")).mockReactModule(await o<typeof import("react")>()));
vi.mock("../../kulo-i18n", () => ({
  translate: (_zh: string, en: string) => en,
  useI18n: () => ({ t: (_zh: string, en: string) => en, locale: "en" }),
}));

void isValidElement;
const WRAPPERS = new Set<unknown>([StatusAlert, SwitchRow, SelectField, SecretField, SettingsTable, FormField, FoldSection]);
const expandUi = (node: ReactNode): ReactNode =>
  rh.expandElements(node, (fn) => WRAPPERS.has(fn) || fn.name === "HealthRow" || fn.name === "EntryCard", (el, r) =>
    el.type !== AppModal ? undefined
      : { ...el, props: { ...el.props, children: [el.props.headerAction, el.props.children, el.props.footer].map((x) => r(x as ReactNode)) } });

class Control { isConnected = true; focus = vi.fn(); click = vi.fn(); }
const press = (b: ComponentProps<typeof Button>, target = new Control()) => (b.onPress?.({ target } as never), target);
const firstP = <T,>(t: ReactNode, type: unknown) => rh.findElements<T>(t, type)[0]?.props;

function viewOf(render: () => ReactNode) {
  const tree = expandUi(rh.renderWithHooks(render));
  const labeled = <T,>(type: unknown, label: string) =>
    rh.findElements<T>(tree, type).find((n) => rh.findElements(n, Label).some((e) => rh.visibleText(e) === label))!.props;
  return {
    tree, text: rh.visibleText(tree),
    sw: (l: string) => rh.findElements<ComponentProps<typeof Switch>>(tree, Switch).find((i) => i.props["aria-label"] === l)!.props,
    btn: (l: string) => rh.requireButtonByLabel(tree, l, Button).props as ComponentProps<typeof Button>,
    field: (l: string) => labeled<ComponentProps<typeof TextField>>(TextField, l),
    sel: (l?: string) => l ? labeled<ComponentProps<typeof Select>>(Select, l) : firstP<ComponentProps<typeof Select>>(tree, Select)!,
    file: firstP<ComponentProps<"input">>(tree, "input")!,
    chip: firstP<ComponentProps<typeof Chip>>(tree, Chip),
    toggle: firstP<ComponentProps<typeof Switch>>(tree, Switch)!,
    confirm: firstP<ComponentProps<typeof ConfirmDialog>>(tree, ConfirmDialog)!,
    close: firstP<ComponentProps<typeof Modal.CloseTrigger>>(tree, Modal.CloseTrigger)!,
  };
}

const base = "/api/assistant/health", json = Response.json, date = "2026-11-28";
type StatusWire = Omit<hapi.AppleHealthOwnerStatusView, "ext"> & { ext?: Partial<NonNullable<hapi.AppleHealthOwnerStatusView["ext"]>> };
type Route = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;

function mockHub(overrides: Partial<StatusWire> = {}, ext?: Route) {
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
    if (p === "/summary") return json({ dailyMetrics: [{ localDate: date, metric: "steps", sum: 42 }], sleepNights: [], workouts: [] });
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
  status?: Partial<hapi.AppleHealthOwnerStatusView>;
  coverage?: P.AppleHealthMetricCoverageItem[] | hapi.AppleHealthCoverageResponse;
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
      if (!next.enabled) next.pausedReason = "owner_paused";
      else delete next.pausedReason;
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
const mv = () => viewOf(() => AppleHealthConfigModal({ open: true, connected: true, onClose: vi.fn() }));
const waitSw = (l: string, v: boolean) => vi.waitFor(() => expect(mv().sw(l).isSelected).toBe(v));
const waitTxt = (s: string, g = mv) => vi.waitFor(() => expect(g().text).toContain(s));
async function loadedModal() {
  mv();
  await vi.waitFor(() => expect(mv().sw("Enable Apple Health").isDisabled).toBe(false));
  return mv();
}

beforeEach(() => {
  rh.resetReactHarness();
  vi.stubGlobal("HTMLElement", Control);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (cb(0), 1));
  vi.stubGlobal("window", { location: { search: "" }, sessionStorage: { getItem: () => "test-session" } });
});
afterEach(() => {
  rh.unmountReactHarness();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Apple Health tabbed modal, consent, imports, coverage, and check-ins", () => {
  it("HeroUI Tabs, force-mounted panels, persistent import banner", async () => {
    const hub = mockHub({ importJob: { jobId: "j1", status: "running", progressRecords: 12, startedAt: 1, updatedAt: 1 } });
    const view = await loadedModal();
    expect(firstP<ComponentProps<typeof AppModal>>(view.tree, AppModal)?.confirmDiscardWhenDirty).toBeFalsy();
    const tabs = firstP<ComponentProps<typeof Tabs>>(view.tree, Tabs)!;
    expect(firstP<ComponentProps<typeof Tabs.ListContainer>>(view.tree, Tabs.ListContainer)?.className)
      .toBe("w-fit max-w-full min-w-0 shrink-0");
    expect(firstP<ComponentProps<typeof Tabs.List>>(view.tree, Tabs.List)?.className).toBe("w-max");
    const tabEls = rh.findElements<ComponentProps<typeof Tabs.Tab>>(view.tree, Tabs.Tab);
    eq(tabEls.map((e) => rh.visibleText(e.props.children as ReactNode)), ["Overview & Sync", "Profile", "Training & Check-ins"]);
    expect(tabEls.every((e) => e.props.className === "w-auto shrink-0 whitespace-nowrap")).toBe(true);
    const panels = rh.findElements<ComponentProps<typeof Tabs.Panel>>(view.tree, Tabs.Panel);
    eq(panels.map((e) => [e.props.id, e.props.shouldForceMount, e.props.className]), [
      ["overview", true, "data-[inert=true]:hidden"],
      ["profile", true, "data-[inert=true]:hidden"],
      ["training", true, "data-[inert=true]:hidden"],
    ]);
    expect(firstP<ComponentProps<typeof Disclosure.Heading>>(panels[0], Disclosure.Heading)?.level).toBe(3);
    mo(firstP<ComponentProps<typeof AppleHealthProfileSection>>(panels[1], AppleHealthProfileSection)!, { connected: true, reloadKey: 0 });
    mo(firstP<ComponentProps<typeof AppleHealthTrainingSection>>(panels[2], AppleHealthTrainingSection)!, {
      connected: true, healthEnabled: false, reloadKey: 0, fallbackFocusRef: view.close.ref,
    });
    expect(rh.visibleText(rh.findElements(view.tree, Tabs)[0])).not.toContain("12 records read");
    expect(view.text).toContain("12 records read");
    tabs.onSelectionChange?.("profile");
    expect(mv().text).toContain("12 records read");
    for (const p of ["/config/ext", "/coverage", "/checkins"]) expect(hub.fetch.mock.calls.some(([u]) => u === base + p)).toBe(true);
  });

  it("consent, categories, retention, ZIP polling, clear conflict, removal", async () => {
    const hub = mockHub(), view = await loadedModal();
    has(view.text, ["configured AI model provider", "health.sqlite is replicated over an encrypted connection"]);
    expect(rh.findElements(view.tree, Switch)).toHaveLength(8);
    const tog = async (l: string, v: boolean) => {
      mv().sw(l).onChange?.(v);
      await waitSw(l, v);
    };
    await tog("Enable Apple Health", true);
    expect(hub.config().aiAccessEnabled).toBe(false);
    await tog("Allow Kulo chat to read health data", true);
    await tog("Heart", false);
    mv().sel().onChange?.("365");
    await vi.waitFor(() => expect(mv().sel().value).toBe("365"));
    eq(bodies(hub, "PUT", "/config"), [
      { enabled: true }, { aiAccessEnabled: true },
      { allowedCategories: ["activity", "vitals", "sleep", "workouts", "body"] }, { retentionDays: 365 },
    ]);

    vi.useFakeTimers();
    const picker = new Control();
    (mv().file.ref as { current: unknown }).current = picker;
    press(mv().btn("Import health export (ZIP / XML)"));
    expect(picker.click).toHaveBeenCalledOnce();
    const file = new File(["zip"], "export.zip"), input = { files: [file], value: file.name };
    mv().file.onChange?.({ currentTarget: input } as never);
    for (const [ms, want] of [[0, "Queued"], [1000, "Importing"], [1000, "Import complete"]] as const) {
      await vi.advanceTimersByTimeAsync(ms);
      expect(mv().text).toContain(want);
    }
    expect(input.value).toBe("");
    vi.useRealTimers();

    hub.conflictOnClear();
    press(mv().btn("Clear all health data"));
    mv().confirm.onConfirm();
    await waitTxt("Health data was cleared elsewhere");
    const rm = press(mv().btn("Remove Test iPhone"));
    mv().confirm.onConfirm();
    await vi.waitFor(() => expect(mv().text).not.toContain("Test iPhone"));
    rm.isConnected = false;
    const close = new Control();
    (mv().close.ref as { current: unknown }).current = close;
    mv().confirm.onCloseComplete?.();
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
  ] as [string, string, Partial<hapi.AppleHealthOwnerStatusView>][])("shows %s sync badge", async (label, color, status) => {
    mockV2({ status });
    const view = await loadedModal();
    const access = rh.findElements<ComponentProps<typeof SettingsList>>(view.tree, SettingsList)
      .find((l) => l.props.label === "Sync and chat access");
    mo(firstP<ComponentProps<typeof Chip>>(access, Chip)!, { color, children: label });
    if (label === "Degraded") has(view.text, ["Sync failed"], ["hidden-381"]);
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
    expect(firstP<ComponentProps<typeof Table.ScrollContainer>>(view.tree, Table.ScrollContainer)!.className).toContain("scrollbar");
    const rows = rh.findElements(view.tree, Table.Row);
    eq(
      rows.map((r) => rh.findElements(r, Chip).map(rh.visibleText)[0]),
      ["Available", "No data", "Locked", "Backfilling", "Category disabled", "Unsupported on this OS"],
    );
    eq(rh.findElements(rows[0], Table.Cell).map(rh.visibleText), ["Steps", "Available", "17 d", "2026-11-27"]);
    for (const s of ["Daily 07:05", "Weekly Mon, Fri 18:20", "Every 90 min"]) expect(view.text).toContain(s);
    const tog2 = async (l: string, v: boolean) => {
      mv().sw(l).onChange?.(v);
      await waitSw(l, v);
    };
    await tog2("Lifestyle", false);
    await tog2("Enable Apple Health", true);
    eq(bodies(hub, "PUT", "/config/ext"), [{ extAllowedCategories: [] }, { sourceState: "receiving" }]);
    press(mv().btn("Pause Sleep review"));
    await vi.waitFor(() => expect(mv().btn("Resume Sleep review").isDisabled).toBe(false));
    press(mv().btn("Delete Sleep review"));
    mv().confirm.onConfirm();
    await vi.waitFor(() => expect(mv().text).not.toContain("Sleep review"));
    await expect(hapi.fetchAppleHealthCoverage()).resolves.toMatchObject({ items, sourceDeviceId: "watch" });
    mockV2({ coverage: items });
    await expect(hapi.fetchAppleHealthCoverage()).resolves.toEqual({ items });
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
    birthYear: 1990, biologicalSex: "female", latestHeightCm: 172, latestWeightKg: 65.5, latestBodyFatPct: 23,
    latestBmi: 22.1, estimatedMaxHrBpm: 183, rhrBaseline30d: 58, hrvBaseline30d: 43,
    sleepMidpointBaseline30d: "02:15", weeklyCardioMinutesAvg4w: 147, recomputedAt: 100,
  },
  revisions: [
    { version: 3, changedBy: "owner_ios", changeSummary: "cur", createdAt: 100 },
    { version: 1, changedBy: "agent", changeSummary: "added_goals_1", createdAt: 20 },
  ],
});

describe("Apple Health profile, Xunji training, imports, and M10 modals", () => {
  it("profile v1 hint, baselines, validation, diff save, 409 overwrite, rollback", async () => {
    const pv = () => viewOf(() => AppleHealthProfileSection({ connected: true, reloadKey: 0 }));
    mockHub();
    pv();
    await waitTxt("Upgrade the Hub", pv);

    rh.resetReactHarness();
    const init = profileFixture();
    const rem: P.AppleHealthProfile = { ...init, subjectiveVersion: 4, subjective: { ...init.subjective, trainingSplit: "Agent" } };
    const [p, q] = ["/profile", "/profile/rollback"];
    let writes = 0;
    const hub = mockHub({}, (path, i) => {
      if (path === p && i.method === "GET") return json(writes ? rem : init);
      if (path === p && i.method === "PUT") {
        if (++writes === 1) return json({ error: "profile_version_conflict", currentSubjectiveVersion: 4, profile: rem }, { status: 409 });
        return json({ ...rem, subjectiveVersion: 5, subjective: { ...rem.subjective, trainingSplit: "Four days" } });
      }
      if (path === q && i.method === "POST") return json({ ...rem, subjectiveVersion: 6, subjective: { ...rem.subjective, trainingSplit: "Restored" } });
    });
    pv();
    await waitTxt("Objective baselines", pv);
    has(pv().text, ["1990", "Female", "172 cm", "65.5 kg", "23%", "22.1", "58 bpm", "43 ms", "183 bpm", "02:15", "147 min/wk"]);
    pv().field("Target wake time").onChange?.("25:00");
    press(pv().btn("Save profile"));
    await waitTxt("HH:MM", pv);
    expect(bodies(hub, "PUT", "/profile")).toHaveLength(0);

    pv().field("Target wake time").onChange?.("06:30");
    pv().field("Training split").onChange?.("Four days");
    press(pv().btn("Remove goal 2"));
    press(pv().btn("Save profile"));
    await waitTxt("Overwrite", pv);
    press(pv().btn("Overwrite"));
    await vi.waitFor(() => expect(pv().text).not.toContain("Overwrite"));
    expect(pv().btn("Save profile").isPending).toBe(false);
    const [p1, p2] = bodies(hub, "PUT", "/profile").map((b) => P.AppleHealthProfilePatchRequestSchema.parse(b));
    mo(p1, { expectedSubjectiveVersion: 3, trainingSplit: "Four days", goals: { removeIds: ["g2"] } });
    mo(p2, { expectedSubjectiveVersion: 4, trainingSplit: "Four days" });

    pv().sel("Previous revision").onChange?.("1");
    press(pv().btn("Rollback to version"));
    await vi.waitFor(() => expect(pv().field("Training split").value).toBe("Restored"));
    eq(bodies(hub, "POST", "/profile/rollback"), [{ targetVersion: 1, expectedSubjectiveVersion: 5 }]);
  });

  it("Xunji key write-only, redacts xjllm_, polls backfill, focus & imports", async () => {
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
        if (i.method === "PUT") {
          return json({ ...xConf, boundOrigin: "https://training.example", backfillInProgress: true, backfillProgressDays: 1, backfillTotalDays: 2, lastError: "Rejected xjllm_secret_99" });
        }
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
    eq([tv().chip?.children, tv().field("API key").value, tv().text.includes("xjllm_")], ["Backfilling · 1/2", "", false]);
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
    await waitTxt("Row 3 Bad date", tv);
    expect(hub.fetch.mock.calls.some(([u]) => u === base + "/training/import?v=2&format=csv")).toBe(true);

    mockHub({}, (p) => p === "/training/import" ? json({ ...impOk, format: "json", source: "json_import" }) : undefined);
    await expect(hapi.uploadTrainingImportFile(new File(["[]"], "训练 01.json"))).resolves.toMatchObject({
      format: "json", importedSessions: 1,
    });
  });

  it("enforces M10 AppModal dirty-discard policy and removes redundant third-party Alerts", () => {
    const conn = makeConnection({
      kind: "mcp", category: "app", mcpTransport: "http", mcpAuthMode: "oauth", url: "https://mcp.linear.app/mcp",
    });
    const renderOne = (el: () => ReactNode) => (rh.resetReactHarness(), expandUi(rh.renderWithHooks(el)));
    const dirty: Array<() => ReactNode> = [
      () => CredentialConfigModal({ open: true, mode: "create", initialKind: "ssh", connected: true, available: true, onSaved: noop, onClose: noop }),
      () => HomeAssistantConfigModal({ open: true, snapshot: { enabled: true, connected: false, hasToken: false, curatedEntities: 0 }, connected: true, localHost: true, onClose: noop }),
      () => AddAppModal({ open: true, applications: [], presets: [], existingConnections: [], connected: true, vaultAvailable: true, localHost: true, onSelectApplication: noop, onSavedMcp: noop, onStartOAuth: noop, onClose: noop }),
      () => ComposioConfigModal({ open: true, connected: true, vaultAvailable: true, onSaved: noop, onClose: noop }),
    ];
    const trees = dirty.map(renderOne);
    for (const t of trees) expect(firstP<ComponentProps<typeof AppModal>>(t, AppModal)?.confirmDiscardWhenDirty).toBe(true);
    expect(rh.findElements(trees[3], Alert)).toHaveLength(0);
    for (const t of [
      renderOne(() => McpOAuthModal({ open: true, connection: conn, onCompleted: noop, onClose: noop })),
      renderOne(() => ComposioAppsModal({ open: true, connection: conn, connected: true, onClose: noop })),
    ]) {
      expect(firstP<ComponentProps<typeof AppModal>>(t, AppModal)?.confirmDiscardWhenDirty).toBeFalsy();
      expect(rh.findElements(t, Alert)).toHaveLength(0);
    }
  });
});
