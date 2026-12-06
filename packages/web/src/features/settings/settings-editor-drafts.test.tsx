import { isValidElement, type ReactElement, type ReactNode } from "react";
import { Button, Switch } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchPlanView, SearchSnapshot, SkillRecord, SkillSnapshot } from "@kulo/protocol";
import { deferred, reactHarness } from "../../../test/helpers/react-harness";
import { AppModal } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { SearchModule, SearchPlanFields, searchPlanDraft, searchPlanDraftDirty } from "./search-module";
import { SkillsModule, SkillSettingsFields, skillDraftDirty } from "./skills-module";

void isValidElement;
const state = vi.hoisted(() => ({ pending: false }));
vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));
vi.mock("./settings-save-activity", () => ({ useSettingsPending: (p: boolean) => { state.pending = p; } }));
vi.mock("../../kulo-i18n", () => ({ useI18n: () => ({ t: (zh: string) => zh }), translate: (zh: string) => zh }));
vi.mock("react-aria-components", async (orig) => ({ ...await orig<typeof import("react-aria-components")>(), useDragAndDrop: () => ({ dragAndDropHooks: {} }) }));

const plan: SearchPlanView = { id: "first", name: "Search", adapter: "tavily", enabled: true, baseUrl: "https://mcp.tavily.com/mcp", hasCredential: true, revision: 3, status: "ready", createdAt: 1, updatedAt: 1 };
const searchSnap: SearchSnapshot = { revision: 3, plans: [plan] };
const skill: SkillRecord = { id: "one", name: "Skill", description: "", source: "local", sourceUrl: "/fixture", version: "one", enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1 };
const skillSnap: SkillSnapshot = { revision: 3, skills: [skill] };

type Node = ReactElement<Record<string, any>>;
function find(tree: ReactNode, pred: (node: Node) => boolean): Node {
  const walk = (v: ReactNode): Node | undefined => {
    if (Array.isArray(v)) return v.map(walk).find(Boolean);
    if (!isValidElement<Record<string, any>>(v)) return;
    if (pred(v)) return v;
    const kids = typeof v.props.children === "function" && v.props.items ? [...v.props.items].map(v.props.children) : v.props.children;
    return walk(kids) ?? walk(v.props.footer) ?? walk(v.props.action);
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
const edit = (tree: ReactNode, name: string) => find(tree, (n) => n.type === Button && n.props["aria-label"] === `编辑${name}`).props.onPress();
const submit = (tree: ReactNode) => find(tree, (n) => n.type === "form").props.onSubmit({ preventDefault() {} });

beforeEach(() => {
  reactHarness.reset();
  state.pending = false;
  vi.restoreAllMocks();
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => vi.unstubAllGlobals());

describe("manual settings editor drafts", () => {
  it("detects dirty search and skill drafts without treating audience order as a change", () => {
    expect([searchPlanDraftDirty(undefined), searchPlanDraftDirty(searchPlanDraft())]).toEqual([false, false]);
    for (const patch of [{ name: "Changed" }, { apiKey: "k" }, { enabled: false }, { baseUrl: "https://other.example" }]) {
      expect(searchPlanDraftDirty({ ...searchPlanDraft(plan), ...patch })).toBe(true);
    }
    expect([
      skillDraftDirty({ ...skill, record: skill, audiences: ["worker", "chat"] }),
      skillDraftDirty({ ...skill, record: skill, audiences: ["worker"] }),
      skillDraftDirty({ ...skill, record: skill, enabled: false }),
    ]).toEqual([false, true, true]);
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
    find(renderSearch(), (n) => n.type === Switch && n.props.className === "kulo-search-plan-switch justify-self-center").props.onChange(false);
    expect(saveSearch).toHaveBeenCalledWith({ id: plan.id, expectedRevision: plan.revision, name: plan.name, adapter: plan.adapter, baseUrl: plan.baseUrl, enabled: false });
    expect(find(renderSearch(), (n) => n.type === SearchPlanFields).props.draft.name).toBe("Unsaved");

    reactHarness.reset();
    edit(renderSkills(), skill.name);
    find(renderSkills(), (n) => n.type === SkillSettingsFields).props.onChange({ enabled: false, audiences: ["worker"] });
    const saveSkill = vi.spyOn(kuloRest, "updateSkill").mockResolvedValueOnce({ ...skillSnap, revision: 4 }).mockRejectedValueOnce(new Error("Offline"));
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
