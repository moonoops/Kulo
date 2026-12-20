import { isValidElement, type ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { is } from "../../../test/helpers/fixtures";
import { findElements, reactHarness } from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { CapabilitiesModule } from "./capabilities-module";
import { SkillsModule } from "./skills-module";

void isValidElement;
const nav = vi.hoisted(() => ({ dirty: false, confirmation: false, navigate: vi.fn(), cancel: vi.fn(), discard: vi.fn() }));
vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));
vi.mock("../../kulo-i18n", async (orig) => (await import("../../../test/helpers/fixtures")).mockI18nModule(await orig()));
vi.mock("./use-settings-navigation", () => ({
  useSettingsNavigation: (dirty: boolean) => ({ ...nav, needsConfirmation: (nav.dirty = dirty, nav.confirmation) }),
}));

type Props = ComponentProps<typeof CapabilitiesModule>;
const changed = vi.fn(), viewChanged = vi.fn();
const base: Props = {
  snapshot: null, loading: false, error: null, connected: true, envs: [],
  view: "skills", onRequest: vi.fn(), onRefresh: vi.fn(), onDirtyChange: changed, onViewChange: viewChanged,
};
const render = (patch: Partial<Props> = {}) => reactHarness.render(() => CapabilitiesModule({ ...base, ...patch }));
const confirmOpen = (patch?: Partial<Props>) => findElements<ComponentProps<typeof ConfirmDialog>>(render(patch), ConfirmDialog)[0]!.props.open;

beforeEach(() => {
  reactHarness.reset();
  vi.clearAllMocks();
  nav.dirty = false;
  nav.confirmation = false;
  nav.navigate.mockImplementation(() => { nav.confirmation = nav.dirty; });
});

describe("capability target navigation", () => {
  it("guards cross-view dirty targets without interrupting same-view targets", () => {
    findElements<ComponentProps<typeof SkillsModule>>(render(), SkillsModule)[0]!.props.onDirtyChange?.(true);
    render();
    expect(changed).toHaveBeenLastCalledWith(true);
    is(confirmOpen({ target: { kind: "skill", id: "another-skill" } }), false);
    expect(nav.navigate).not.toHaveBeenCalled();

    const imageSnap = {
      revision: 1, connections: [], skills: [], skillRevision: 1, jobs: [], inputs: [],
      capabilities: [{
        id: "cap-image", name: "GPT Image", connectionId: "c1", kind: "image" as const, modelId: "gpt-image-1",
        formats: ["png" as const], supportsEdit: true, enabled: true, isDefault: true,
        allowTaskGeneration: true, maxOutputs: 1, revision: 1, status: "ready" as const, createdAt: 1, updatedAt: 1,
      }],
    };
    const imageTarget = { kind: "capability" as const, id: "cap-image" };
    render({ snapshot: imageSnap, target: imageTarget });
    expect(nav.navigate).toHaveBeenCalledOnce();
    expect(viewChanged).not.toHaveBeenCalled();
    is(confirmOpen({ snapshot: imageSnap, target: imageTarget }), true);
    nav.navigate.mock.calls[0]![0]();
    expect(viewChanged).toHaveBeenCalledWith("image");

    nav.navigate.mockClear();
    render({ snapshot: imageSnap, target: imageTarget, view: "voice" });
    expect(nav.navigate).not.toHaveBeenCalled();
  });
});
