import "react";
import type { ProjectDirectoryListing, ProjectView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReactHookHarness } from "../../../test/helpers/react-harness";
import { useCreateProjectDialog, type UseCreateProjectDialogOptions } from "./create-project-dialog";
import type { ProjectDevice } from "./project-model";

const harness = vi.hoisted(() => ({ current: null as ReturnType<typeof createReactHookHarness> | null }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { createReactHookHarness: create, mockReactModule } = await import("../../../test/helpers/react-harness");
  const h = create();
  harness.current = h;
  return { ...mockReactModule(actual, h),
    useSyncExternalStore: (_sub: () => () => void, getSnapshot: () => unknown) => getSnapshot(),
  };
});

const renderHook = (options: UseCreateProjectDialogOptions) => {
  const h = harness.current!;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  const result = useCreateProjectDialog(options);
  h.flushEffects();
  return result;
};

afterEach(() => {
  harness.current?.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const listing: ProjectDirectoryListing = { deviceId: "remote", path: "/projects", parentPath: "/",
  entries: [{ name: ".git", path: "/projects/.git" }, { name: "Kulo", path: "/projects/Kulo" }],
};
const devices: ProjectDevice[] = [{ id: "macbook", name: "MacBook", online: true, rootDir: "/Users/demo" },
  { id: "macmini", name: "Mac mini", online: true, rootDir: "/Users/mini" },];
const baseOpts = (patch: Partial<UseCreateProjectDialogOptions> = {}): UseCreateProjectDialogOptions => ({
  devices, currentDeviceId: "macbook", initialDeviceId: "macbook", onCreated: vi.fn(),
  listDirectories: vi.fn(async () => listing), createProject: vi.fn(), ...patch,
});

describe("useCreateProjectDialog", () => {
  it("never sends names or paths in device-only mode, including stale callbacks and in-flight browsing", async () => {
    let finish!: (v: ProjectDirectoryListing) => void;
    const list = vi.fn(() => new Promise<ProjectDirectoryListing>((resolve) => { finish = resolve; }));
    const opts = baseOpts({ listDirectories: list });
    let form = renderHook(opts);
    form.setNameValue("private");
    form.setDirectoryValue("/private");
    form = renderHook(opts);
    const old = form;
    const pending = form.browse();
    form.setDeviceOnly(true);
    expect(opts.listDirectories).toHaveBeenCalledTimes(1);
    finish(listing);
    await pending;
    form = renderHook(opts);
    expect(form).toMatchObject({ deviceOnly: true, name: "private", directory: "/private", browsing: false, listing: undefined });
    for (const attempt of [old, form]) {
      await attempt.browse("/private");
      await attempt.create();
    }
    expect(opts.listDirectories).toHaveBeenCalledTimes(1);
    expect(opts.createProject).not.toHaveBeenCalled();
    form.setDeviceOnly(false);
    expect(renderHook(opts)).toMatchObject({ deviceOnly: false, name: "private", directory: "/private" });
  });

  it("uses native Finder picker for current device, auto-fills safely, preserves manual edits, and skips auto-fill in new mode", async () => {
    const pickDirectory = vi.fn() .mockResolvedValueOnce("/Users/demo/Documents/FirstRepo")
      .mockResolvedValueOnce("/Users/demo/Documents/SecondRepo") .mockResolvedValueOnce("/Users/demo/Documents/ThirdRepo")
      .mockResolvedValueOnce(null);
    const onNativePickFinished = vi.fn();
    const opts = baseOpts({ desktop: { pickDirectory }, onNativePickFinished });

    let state = renderHook(opts);
    const initialCmd = state.commandId;
    await state.browse();
    state = renderHook(opts);
    expect(pickDirectory).toHaveBeenNthCalledWith(1, undefined);
    expect(opts.listDirectories).not.toHaveBeenCalled();
    expect(state).toMatchObject({ directory: "/Users/demo/Documents/FirstRepo", name: "FirstRepo", listing: undefined });
    expect(state.commandId).not.toBe(initialCmd);
    expect(onNativePickFinished).toHaveBeenCalledTimes(1);

    await state.browse(state.directory);
    state = renderHook(opts);
    expect(pickDirectory).toHaveBeenNthCalledWith(2, { defaultPath: "/Users/demo/Documents/FirstRepo" });
    expect(state.name).toBe("SecondRepo");

    state.setNameValue("Custom Project");
    state = renderHook(opts);
    await state.browse(state.directory);
    state = renderHook(opts);
    expect(state).toMatchObject({ directory: "/Users/demo/Documents/ThirdRepo", name: "Custom Project" });

    await state.browse(state.directory);
    state = renderHook(opts);
    expect(state).toMatchObject({ directory: "/Users/demo/Documents/ThirdRepo", name: "Custom Project", error: undefined });

    harness.current!.reset();
    const newOpts = baseOpts({ desktop: { pickDirectory: vi.fn(async () => "/Users/demo/Workspace") } });
    state = renderHook(newOpts);
    state.setModeValue("new");
    state = renderHook(newOpts);
    await state.browse();
    state = renderHook(newOpts);
    expect(state).toMatchObject({ directory: "/Users/demo/Workspace", name: "" });
  });

  it("uses remote listing for remote devices, pure browsers, cold-start identity failure, and role switches", async () => {
    const pickDirectory = vi.fn(async () => "/Users/demo/Nope");
    const remoteOpts = baseOpts({ initialDeviceId: "macmini", desktop: { pickDirectory } });
    let state = renderHook(remoteOpts);
    expect(state.canPickNativeDirectory).toBe(false);
    await state.browse();
    state = renderHook(remoteOpts);
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(remoteOpts.listDirectories).toHaveBeenCalledWith("macmini", undefined, expect.any(AbortSignal));
    expect(state).toMatchObject({ listing, directory: "/projects" });

    state.selectDevice("macbook");
    state = renderHook(remoteOpts);
    expect(state).toMatchObject({ listing: undefined, directory: "", canPickNativeDirectory: true });

    harness.current!.reset();
    const coldPick = vi.fn(async () => "/Users/demo/ColdStartRepo");
    const resolveCurrentDeviceId = vi.fn(async () => "macbook");
    const coldOpts = baseOpts({ currentDeviceId: undefined, desktop: { pickDirectory: coldPick }, resolveCurrentDeviceId });
    state = renderHook(coldOpts);
    await state.browse();
    state = renderHook(coldOpts);
    expect(resolveCurrentDeviceId).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ directory: "/Users/demo/ColdStartRepo", name: "ColdStartRepo", canPickNativeDirectory: true });

    harness.current!.reset();
    const failPick = vi.fn();
    const failOpts = baseOpts({ currentDeviceId: undefined, desktop: { pickDirectory: failPick },
      resolveCurrentDeviceId: vi.fn(async () => { throw new Error("network down"); }),
    });
    state = renderHook(failOpts);
    await state.browse();
    state = renderHook(failOpts);
    expect(failPick).not.toHaveBeenCalled();
    expect(failOpts.listDirectories).toHaveBeenCalledTimes(1);

    harness.current!.reset();
    const hubDevs: ProjectDevice[] = [{ id: "local", name: "Hub", online: true, rootDir: "/hub" }, devices[0]!];
    const reverify = vi.fn(async () => "macbook");
    const switchList = vi.fn(async () => ({ ...listing, deviceId: "local" }));
    renderHook(baseOpts({ devices: hubDevs, currentDeviceId: "local", initialDeviceId: "local", desktop: { pickDirectory }, resolveCurrentDeviceId: reverify, listDirectories: switchList }));
    const switched = baseOpts({ devices: hubDevs, currentDeviceId: undefined, initialDeviceId: "local", desktop: { pickDirectory }, resolveCurrentDeviceId: reverify, listDirectories: switchList });
    state = renderHook(switched);
    expect(state.canPickNativeDirectory).toBe(false);
    await state.browse();
    expect(reverify).toHaveBeenCalledTimes(1);
    expect(switchList).toHaveBeenCalledWith("local", undefined, expect.any(AbortSignal));
  });

  it("locks modal during native picker, blocks re-entry, discards post-unmount results, and surfaces errors", async () => {
    let finishPick!: (v: string | null) => void;
    const pickDirectory = vi.fn(() => new Promise<string | null>((r) => {
          finishPick = r;
        }),);
    const onNativePickFinished = vi.fn();
    const createProject = vi.fn(async () => ({ project: {} as ProjectView }));
    const opts = baseOpts({ desktop: { pickDirectory }, createProject, onNativePickFinished });

    let state = renderHook(opts);
    const inFlight = state.browse();
    state = renderHook(opts);
    expect(state).toMatchObject({ pickingNative: true, browsing: true, locked: true });
    await state.browse();
    state.selectDevice("macmini");
    await state.create();
    expect(pickDirectory).toHaveBeenCalledTimes(1);
    expect(createProject).not.toHaveBeenCalled();
    harness.current!.reset();
    finishPick("/Users/demo/StaleRepo");
    await inFlight;
    expect(onNativePickFinished).not.toHaveBeenCalled();

    const errOpts = baseOpts({ desktop: { pickDirectory: vi.fn(async () => {
          throw new Error("窗口已关闭。");
        }), },
    });
    state = renderHook(errOpts);
    await state.browse();
    state = renderHook(errOpts);
    expect(state).toMatchObject({ error: "窗口已关闭。", browsing: false, pickingNative: false, locked: false });
  });
});
