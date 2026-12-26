import { useState } from "react";
import type { ProjectView, TopicSummary } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
import { CollaborationContext } from "../collaboration/context";

const dom = createDomHarness();
let TopicEditor: typeof import("./topic-editor").TopicEditor;
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  vi.stubGlobal("InputEvent", window.InputEvent ?? Event);
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ TopicEditor } = await import("./topic-editor"));
});
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

const folder: ProjectView = {
  id: "folder", name: "Notes", deviceId: "mac", deviceName: "Mac", directoryId: "dir", workspaceDir: "/work/Notes",
  grantRevision: 3, revision: 4, notes: "", availability: "ready", createdAt: 1, updatedAt: 1,
};
const ref = { projectId: folder.id, grantRevision: folder.grantRevision };
const topic = makeTopic({ id: "one", title: "Work", collaboration: { kind: "topic", members: ["kulo"], revision: 1, directories: [ref] } });
const context = {
  agents: [{ id: "kulo", topicId: "root", name: "Kulo", instructions: "", memory: "", revision: 1 }],
  available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload: vi.fn(),
};
function Editor({ row = topic, grant = folder }: { row?: TopicSummary; grant?: ProjectView }) {
  const [projects, setProjects] = useState([grant]);
  return <CollaborationContext.Provider value={context}>
    <TopicEditor id={row.id} topics={[row]} projects={projects} envs={[]} connected onClose={vi.fn()}
      onProjectsChange={setProjects} onTopicsChange={vi.fn()} />
  </CollaborationContext.Provider>;
}

describe("topic directory settings", () => {
  it("only detaches the folder on save, without requesting deletion or hiding the history", async () => {
    const calls = dom.mockHttp({ "POST /api/collaboration/topics": topic });
    await dom.mount(<Editor />);
    expect(document.body.textContent).not.toContain("项目");
    await dom.click("移除目录 Mac /work/Notes");
    expect(calls).toEqual([]);
    await dom.click("保存");
    expect(calls).toMatchObject([{ method: "POST", path: "/api/collaboration/topics", body: { id: topic.id, directories: [] } }]);
  });

  it("lets an existing standalone chat recover its original directory only after explicit confirmation", async () => {
    const calls = dom.mockHttp({ "POST /api/projects/folder/reauthorize": { projects: [folder] }, "POST /api/collaboration/topics": topic });
    const classic = makeTopic({ id: "classic", title: "Original", projectId: folder.id });
    await dom.mount(<Editor row={classic} grant={{ ...folder, requiresAuthorization: true, availability: "unavailable" }} />);
    expect(dom.find("移除目录 Mac /work/Notes", "button")).toBeUndefined();
    await dom.fill("名称", "Original chat");
    expect(dom.named("保存").hasAttribute("disabled")).toBe(true);
    await dom.click("重新授权 Notes");
    expect(dom.q('[role="alertdialog"]').textContent).toContain(folder.workspaceDir);
    expect(calls).toHaveLength(0);
    await dom.click("重新授权", "button", dom.q('[role="alertdialog"]'));
    expect(calls[0]?.body).toEqual({ revision: 4, deviceId: "mac", workspaceDir: folder.workspaceDir });
    await dom.click("保存");
    expect(calls[1]?.body).toMatchObject({ id: "classic", directories: [ref] });
  });

  it("does not reveal a replacement path or silently accept a different grant", async () => {
    const calls = dom.mockHttp({});
    await dom.mount(<Editor grant={{ ...folder, grantRevision: 4, workspaceDir: "/reassigned" }} />);
    expect(document.body.textContent).not.toContain("reassigned");
    expect(document.body.textContent).toContain("授权已失效");
    await dom.fill("名称", "Renamed");
    expect(dom.named("保存").hasAttribute("disabled")).toBe(true);
    expect(calls).toEqual([]);
  });
});
