import { isValidElement, type ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findElements, reactHarness } from "../../../test/helpers/react-harness";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { CapabilitiesModule } from "./capabilities-module";
import { SkillsModule } from "./skills-module";

void isValidElement;
const nav = vi.hoisted(() => ({ dirty: false, confirmation: false, navigate: vi.fn(), cancel: vi.fn(), discard: vi.fn() }));
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("../../kulo-i18n", () => ({ useI18n: () => ({ t: (zh: string) => zh }), translate: (zh: string) => zh }));
vi.mock("./use-settings-navigation", () => ({ useSettingsNavigation: (dirty: boolean) => {
    nav.dirty = dirty;
    return { ...nav, needsConfirmation: nav.confirmation };
  }, }));

type Props = ComponentProps<typeof CapabilitiesModule>;
const changed = vi.fn();
const viewChanged = vi.fn();
const base: Props = { snapshot: null, loading: false, error: null, connected: true, envs: [], view: "skills", onRequest: vi.fn(), onRefresh: vi.fn(), onDirtyChange: changed, onViewChange: viewChanged };
const render = (patch: Partial<Props> = {}) => reactHarness.render(() => CapabilitiesModule({ ...base, ...patch }));

beforeEach(() => {
  reactHarness.reset();
  vi.clearAllMocks();
  nav.dirty = false;
  nav.confirmation = false;
  nav.navigate.mockImplementation(() => {
    nav.confirmation = nav.dirty;
  });
});

describe("capability target navigation", () => {
  it("guards cross-view targets when dirty without interrupting same-view targets or replaying unchanged targets", () => {
    findElements<ComponentProps<typeof SkillsModule>>(render(), SkillsModule)[0]!.props.onDirtyChange?.(true);
    render();
    expect(changed).toHaveBeenLastCalledWith(true);
    const sameTarget = { kind: "skill" as const, id: "another-skill" };
    expect(findElements<ComponentProps<typeof ConfirmDialog>>(render({ target: sameTarget }), ConfirmDialog)[0]!.props.open).toBe(false);
    expect(nav.navigate).not.toHaveBeenCalled();

    const otherTarget = { kind: "extension" as const, id: "ext-1" };
    render({ target: otherTarget });
    expect(nav.navigate).toHaveBeenCalledOnce();
    expect(viewChanged).not.toHaveBeenCalled();
    expect(findElements<ComponentProps<typeof ConfirmDialog>>(render({ target: otherTarget }), ConfirmDialog)[0]!.props.open).toBe(true);
    nav.navigate.mock.calls[0]![0]();
    expect(viewChanged).toHaveBeenCalledWith("other");

    nav.navigate.mockClear();
    render({ target: otherTarget, view: "voice" });
    expect(nav.navigate).not.toHaveBeenCalled();
  });
});
