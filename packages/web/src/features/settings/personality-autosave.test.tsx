import { isValidElement, type ComponentProps } from "react";
import { Button, Input, Tabs, TextField } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KuloSettingsView, PersonalitySnapshot } from "@kulo/protocol";
import { makeSettings, makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { deferred, findElementsWhere, reactHarness } from "../../../test/helpers/react-harness";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { IdentityModule } from "./identity-module";
import { usePersonalityControls } from "./personality-controls";
import { recentWorkUpdateKey } from "./recent-work-updates";

void isValidElement;

const state = vi.hoisted(() => ({ pending: false }));
vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));
vi.mock("../../kulo-i18n", async (orig) => ({ ...await orig<typeof import("../../kulo-i18n")>(), useI18n: () => ({ t: (zh: string) => zh }), translate: (zh: string) => zh }));
vi.mock("./settings-save-activity", () => ({ useSettingsPending: (pending: boolean) => { state.pending = pending; } }));

const renderHook = () => {
  reactHarness.beginRender();
  return usePersonalityControls();
};
const personality = (revision = 1, enabled = true, intervalDays = 1, recentWorkEnabled = true): PersonalitySnapshot => ({
  revision, settings: { relationshipUpdate: { enabled, intervalDays }, recentWorkEnabled },
  relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" }, identityProposal: null,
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
  return {
    field: findOne<ComponentProps<typeof TextField>>(TextField),
    input: findOne<ComponentProps<typeof Input>>(Input),
    tabs: findOne<ComponentProps<typeof Tabs.ListContainer> & { inert?: boolean }>(Tabs.ListContainer),
    retry: () => findElementsWhere<ComponentProps<typeof StatusAlert>>(tree, (el) => el.type === StatusAlert)
      .flatMap((a) => findElementsWhere<ComponentProps<typeof Button>>(a.props.action, (el) => el.type === Button && el.props.children === "重试"))[0]!,
  };
}

beforeEach(() => {
  reactHarness.reset();
  state.pending = false;
  vi.restoreAllMocks();
});

describe("independent personality preferences", () => {
  it("isolates interval draft from recent-work write and uses shared revision", async () => {
    let controls = await loadPersonality();
    controls.setSchedule({ enabled: true, intervalDays: 8 });
    controls = renderHook();
    const save = vi.spyOn(kuloRest, "savePersonalitySettings").mockResolvedValueOnce(personality(2, true, 1, false)).mockResolvedValueOnce(personality(3, true, 8, false));
    await controls.setRecentEnabled(false);
    controls = renderHook();
    expect(save.mock.calls[0]?.[0]).toEqual({ expectedRevision: 1, relationshipUpdate: { enabled: true, intervalDays: 1 }, recentWorkEnabled: false });
    expect([controls.schedule.intervalDays, controls.dirty]).toEqual([8, true]);
    await controls.saveSchedule();
    expect(save.mock.calls[1]?.[0]).toEqual({ expectedRevision: 2, relationshipUpdate: { enabled: true, intervalDays: 8 }, recentWorkEnabled: false });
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
    vi.spyOn(kuloRest, "savePersonalitySettings").mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(personality(2, true, 1, false));
    await controls.setRecentEnabled(false);
    expect(renderHook().recentError).toBe("Offline");
    await renderHook().retryRecent();
    expect([renderHook().snapshot?.settings.recentWorkEnabled, renderHook().recentError]).toEqual([false, undefined]);
  });
});

describe("display-name preference & recent-work invalidation", () => {
  it("saves on blur/Enter, ignores IME Enter, and retries 409 conflicts", async () => {
    let updated: KuloSettingsView = presSettings();
    const onUpdated = vi.fn((next: KuloSettingsView) => { updated = next; });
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
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo New", workbenchName: "Saved workspace", language: "zh-CN" });
    pending.resolve({ settings: presSettings(2, "Kulo New"), summary: "saved" });
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());

    save.mockRejectedValueOnce(new KuloApiError(409, "Conflict")).mockResolvedValueOnce({ settings: presSettings(5, "新名称", "Latest"), summary: "saved" });
    vi.spyOn(kuloRest, "getSettings").mockResolvedValue(presSettings(4, "Other", "Latest"));
    renderIdentity(updated, onUpdated).field.props.onChange?.("新名称");
    renderIdentity(updated, onUpdated).input.props.onBlur?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    renderIdentity(updated, onUpdated).retry().props.onPress?.({} as never);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save.mock.calls[2]).toEqual(["presentation", 4, { agentName: "新名称", workbenchName: "Latest", language: "zh-CN" }]);
  });

  it("invalidates recent-work keys only for relevant ticket/topic/project mutations", () => {
    const source = {
      tickets: [makeTicket({ id: "a", title: "工作 a" }), makeTicket({ id: "b", title: "工作 b" })],
      topics: [makeTopic({ id: "root", title: "话题" })],
      projects: [{ id: "p1" }, { id: "p2" }],
    };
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
