import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CapabilitiesWorkspaceSnapshot, EnvNodeDescriptor, ExtensionRecord, ExtensionWorkspaceSnapshot, SkillRecord, SkillSnapshot } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { CapabilitiesModule } from "./capabilities-module";
import { acceptComputerUseState, ComputerUseModule, type ComputerUseSnapshotState } from "./computer-use-module";
import { OtherExtensionsModule, extensionVersionLabel } from "./other-extensions-module";
import { acceptSkillSnapshot, SkillSettingsFields, SkillsModule, skillStatusLabel } from "./skills-module";

const skill: SkillRecord = {
  id: "import-one", name: "report-workflow", description: "整理工作报告", source: "local", sourceUrl: "/fixture/report",
  version: "version-one", enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
};
const skillSnap: SkillSnapshot = { revision: 5, skills: [skill] };
const ext: ExtensionRecord = {
  id: "billion-context", name: "Billion Context 上下文压缩", sourceUrl: "https://github.com/ranxianglei/billion-context",
  packageName: "acp-kernel", availableVersion: "0.0.101", adapterVersion: "1", enabled: false, status: "not_installed", revision: 1, updatedAt: 1,
};
const extSnap = (item = ext): ExtensionWorkspaceSnapshot => ({ revision: item.revision, items: [item], jobs: [] });
const mac: EnvNodeDescriptor = {
  id: "local", name: "本机 Mac", kind: "local", online: true, platform: "darwin", arch: "arm64",
  rootDir: "/workspace", capabilities: ["agent-browser", "agent-desktop"], connectedAt: 1, lastSeenAt: 1,
};
const phone: EnvNodeDescriptor = {
  ...mac, id: "phone-1", name: "测试手机", kind: "reverse-ws", platform: "android", rootDir: "",
  executionKind: "native-device", capabilities: ["android-device"],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("skills, extensions, and computer-use settings", () => {
  it("renders skills table, built-in deletion protection, cold/empty states, fields, and monotonic snapshots", () => {
    const html = renderToStaticMarkup(<SkillsModule snapshot={skillSnap} connected onRefresh={vi.fn()} />);
    expect(html).toContain('aria-label="技能列表"');
    expect(html.match(/role="columnheader"/g)).toHaveLength(5);
    expect(html).toContain('aria-label="编辑report-workflow"');
    expect(html).toContain('aria-label="删除report-workflow"');

    const builtinHtml = renderToStaticMarkup(<SkillsModule snapshot={{ revision: 5, skills: [{ ...skill, id: "genui-cards", name: "genui-cards", source: "builtin" }] }} connected onRefresh={vi.fn()} />);
    expect(builtinHtml).toMatch(/<button\b(?=[^>]*aria-label="删除genui-cards")(?=[^>]*disabled)[^>]*>/);
    expect(builtinHtml).toContain("内置技能随应用维护，不能删除");

    expect(renderToStaticMarkup(<SkillsModule snapshot={null} connected onRefresh={vi.fn()} />)).toContain('aria-label="加载技能"');
    expect(renderToStaticMarkup(<SkillsModule snapshot={{ revision: 1, skills: [] }} connected onRefresh={vi.fn()} />)).toContain("尚无技能");
    expect(skillStatusLabel({ ...skill, enabled: false, diagnostics: ["x"] })).toBe("已停用");
    expect(skillStatusLabel({ ...skill, diagnostics: ["x"] })).toBe("需处理");

    const fieldsHtml = renderToStaticMarkup(<SkillSettingsFields value={skill} onChange={vi.fn()} />);
    expect(fieldsHtml.match(/type="checkbox"/g)).toHaveLength(4);
    expect(fieldsHtml).not.toContain("/fixture/report");

    const edited: SkillSnapshot = { revision: 6, skills: [{ ...skill, enabled: false }] };
    expect(acceptSkillSnapshot(edited, skillSnap)).toBe(edited);
    expect(acceptSkillSnapshot(skillSnap, edited)).toBe(edited);

    const a = SkillsModule({ snapshot: skillSnap, connected: true, onRefresh: vi.fn() });
    const b = SkillsModule({ snapshot: null, connected: true, onRefresh: vi.fn() });
    expect(a.key).not.toEqual(b.key);
  });

  it("renders extensions lifecycle, redacts secrets, and routes extension targets in CapabilitiesModule", () => {
    const notInstalled = renderToStaticMarkup(<OtherExtensionsModule snapshot={extSnap()} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(notInstalled).toContain("可安装 acp-kernel 0.0.101");
    expect(notInstalled).not.toContain(`aria-label="删除${ext.name}"`);

    const installed = { ...ext, installedVersion: "0.0.99", status: "stopped" as const };
    expect(extensionVersionLabel(installed)).toBe("acp-kernel 0.0.99");
    const installedHtml = renderToStaticMarkup(<OtherExtensionsModule snapshot={extSnap(installed)} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(installedHtml).toContain("acp-kernel 0.0.99");
    expect(installedHtml).toContain(`aria-label="删除${ext.name}"`);

    const errHtml = renderToStaticMarkup(<OtherExtensionsModule snapshot={extSnap({ ...ext, status: "error", error: "fail api_key=secret-123" })} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(errHtml).not.toContain("secret-123");

    const ws: CapabilitiesWorkspaceSnapshot = { revision: 1, capabilities: [], connections: [], skills: [], skillRevision: 1, jobs: [], inputs: [], extensions: extSnap() };
    const capHtml = renderToStaticMarkup(<CapabilitiesModule snapshot={ws} loading={false} error={null} connected envs={[]} target={{ kind: "extension", id: ext.id }} onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(capHtml).toContain("其他扩展列表");
    expect(capHtml).toContain('aria-pressed="true"');
  });

  it("renders computer-use controls, excludes mobile devices, and sends REST payloads", async () => {
    const cuState: ComputerUseSnapshotState = { revision: 3, computerUse: { browserEnabled: true, desktopEnabled: false } };
    const html = renderToStaticMarkup(<ComputerUseModule state={cuState} envs={[mac, phone]} connected onRefresh={vi.fn()} />);
    expect(html).toContain("浏览器操控");
    expect(html).toContain("本机 Mac");
    expect(html).toContain("macOS");
    expect(html).not.toContain("测试手机");
    expect(renderToStaticMarkup(<ComputerUseModule state={null} envs={[mac]} connected onRefresh={vi.fn()} />)).toContain('aria-label="加载电脑操控设置"');

    const newer: ComputerUseSnapshotState = { revision: 4, computerUse: { browserEnabled: false, desktopEnabled: false } };
    expect(acceptComputerUseState(newer, cuState)).toBe(newer);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(skillSnap), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await kuloRest.updateSkill("import-one", { enabled: false, expectedRevision: 5, commandId: "c1" });
    await kuloRest.deleteSkill("import-one", { expectedRevision: 5, commandId: "c2" });
    await kuloRest.importSkill({ source: "owner/repo", expectedRevision: 5, commandId: "c3" });
    await kuloRest.manageExtension("a/b", { operation: "install", expectedRevision: 1, commandId: "c4" });
    await kuloRest.updateComputerUse({ browserEnabled: false, desktopEnabled: false, expectedRevision: 3, commandId: "c5" });
    expect(fetchMock).toHaveBeenCalledWith("/api/skills/import-one", expect.objectContaining({ method: "PATCH" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/skills/import", expect.objectContaining({ method: "POST" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/extensions/a%2Fb/operations", expect.objectContaining({ method: "POST" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/capabilities/computer-use", expect.objectContaining({ method: "PUT" }));
  });
});
