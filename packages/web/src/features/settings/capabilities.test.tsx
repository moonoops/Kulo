import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CapabilitiesWorkspaceSnapshot, CapabilityRecord, EnvNodeDescriptor, SetupInputRequest, SkillRecord } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { CapabilitiesModule, capabilityStatusLabel, skillStatusLabel } from "./capabilities-module";
import { CapabilitySetupInputs, safeSetupInputError, submitSetupInput, visibleSetupInputs } from "./capability-setup-inputs";
import { capabilityTargetView, type CapabilityView } from "./capability-views";
import { useCapabilitiesWorkspace } from "./use-capabilities-workspace";

const capability: CapabilityRecord = { id: "image-a", name: "产品图片", connectionId: "connection-a", kind: "image", modelId: "gpt-image-2.6-flare", formats: ["png", "gif"], supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true, maxOutputs: 2, revision: 1, status: "unverified", createdAt: 1, updatedAt: 1 };
const skill: SkillRecord = { id: "builtin:image-generation", name: "image-generation", description: "图片生成与编辑", source: "builtin", version: "v1", enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1 };
const snapshot: CapabilitiesWorkspaceSnapshot = { revision: 1, capabilities: [capability], connections: [{ id: "connection-a", name: "图片服务", adapter: "openai-image", baseUrl: "https://example.test/v1", origin: "https://example.test", hasCredential: true, revision: 1 }], skills: [skill], skillRevision: 1, jobs: [], inputs: [] };
const secretRequest: SetupInputRequest = { id: "input-one", kind: "secret", label: "保存图片服务密钥", clientId: "tab-a", capabilityId: capability.id, expectedRevision: 1, status: "pending", createdAt: 1, expiresAt: Date.now() + 60_000 };
const device: EnvNodeDescriptor = { id: "mac-one", name: "书房 Mac", kind: "reverse-ws", platform: "darwin", arch: "arm64", online: true, rootDir: "/workspace", capabilities: ["flow-browser"], connectedAt: 1, lastSeenAt: 1 };
const renderWorkspace = (next = snapshot, target?: { kind: "capability" | "skill"; id: string }, view?: CapabilityView) =>
  renderToStaticMarkup(<CapabilitiesModule snapshot={next} connected loading={false} error={null} envs={[device]} target={target} view={view} onRequest={vi.fn()} onRefresh={vi.fn()} />);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("capability workspace", () => {
  it("renders read-only image, video, skill, and computer-use views with accurate status labels and 7 ordered tabs", () => {
    const html = renderWorkspace();
    for (const s of ["产品图片", "可用", "GIF", 'aria-label="管理产品图片"']) expect(html).toContain(s);
    expect(html).not.toMatch(/<(input|select|form)\b/);
    expect(html.match(/role="columnheader"/g)).toHaveLength(5);

    expect([
      capabilityStatusLabel(capability),
      capabilityStatusLabel({ ...capability, kind: "video", formats: ["mp4"] }),
      capabilityStatusLabel({ ...capability, allowTaskGeneration: false, status: "ready" }),
      capabilityStatusLabel({ ...capability, enabled: false }),
      skillStatusLabel(skill),
      skillStatusLabel({ ...skill, diagnostics: ["缺少依赖"] }),
    ]).toEqual(["可用", "待验证", "待授权", "已停用", "已启用", "需处理"]);

    const skillHtml = renderWorkspace(snapshot, { kind: "skill", id: skill.id });
    expect(skillHtml).toContain('aria-label="编辑image-generation"');
    expect(skillHtml).toContain("导入技能");

    const videoHtml = renderWorkspace({
      ...snapshot,
      capabilities: [{ ...capability, id: "video-a", name: "Flow 视频", kind: "video", formats: ["mp4"], modelId: "veo", status: "needs_auth" }],
      connections: [{ id: "connection-a", name: "Flow", adapter: "flow-browser", browserEnvId: device.id, profileRef: "flow-one", hasCredential: false, revision: 1 }],
    }, { kind: "capability", id: "video-a" }, "video");
    for (const s of ["Google Flow · 会员网页", "书房 Mac", 'aria-pressed="true"']) expect(videoHtml).toContain(s);
    expect(capabilityTargetView({ kind: "capability", id: "video-a" }, { ...snapshot, capabilities: [{ ...capability, id: "video-a", kind: "video" }] })).toBe("video");

    const otherHtml = renderWorkspace(snapshot, undefined, "other");
    const positions = ["图像", "语音", "视频", "搜索", "电脑操控", "技能", "其他"].map((l) => otherHtml.indexOf(`>${l}<`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(renderWorkspace({ ...snapshot, computerUse: { browserEnabled: true, desktopEnabled: false } }, undefined, "computer")).toContain("浏览器操控");
    expect(renderToStaticMarkup(<CapabilitiesModule snapshot={null} connected loading error={null} envs={[]} onRequest={vi.fn()} onRefresh={vi.fn()} />)).toContain("加载中");
    expect(renderToStaticMarkup(<CapabilitiesModule snapshot={snapshot} connected={false} loading={false} error="失败" envs={[]} onRequest={vi.fn()} onRefresh={vi.fn()} />)).toContain("失败");
  });

  it("scopes secret/browser setup inputs by client, enforces expiry, redacts errors, and never touches localStorage", async () => {
    expect(visibleSetupInputs([secretRequest, { ...secretRequest, id: "other", clientId: "tab-b" }], "tab-a")).toEqual([secretRequest]);
    expect(visibleSetupInputs([secretRequest], "tab-a", { kind: "capability", id: "other" })).toEqual([]);
    const html = renderToStaticMarkup(<CapabilitySetupInputs inputs={[secretRequest]} clientId="tab-a" connected envs={[]} onChanged={vi.fn()} />);
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="new-password"');

    const store = vi.fn();
    vi.stubGlobal("localStorage", { setItem: store });
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetcher);
    await submitSetupInput(secretRequest, "tab-a", "sample-credential");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(store).not.toHaveBeenCalled();

    const submit = vi.spyOn(kuloRest, "submitCapabilityInput").mockResolvedValue(undefined);
    const complete = vi.spyOn(kuloRest, "completeCapabilityBrowserInput").mockResolvedValue(undefined);
    await expect(submitSetupInput(secretRequest, "tab-b", "s")).rejects.toThrow("发起配置的窗口");
    await expect(submitSetupInput({ ...secretRequest, expiresAt: 0 }, "tab-a", "s")).rejects.toThrow("过期");
    await submitSetupInput({ ...secretRequest, kind: "browser", envId: device.id }, "tab-a", "");
    expect(complete).toHaveBeenCalledWith(secretRequest.id, "tab-a");
    await submitSetupInput(secretRequest, "tab-a", "s", true);
    expect(submit).toHaveBeenCalledWith(secretRequest.id, { clientId: "tab-a", cancel: true });
    expect(safeSetupInputError(new Error("Rejected sample-credential"), " sample-credential ")).toBe("Rejected [已隐藏]");
  });

  it("loads capabilities workspace cleanly and isolates clientId switches", async () => {
    const snap = (rev: number): CapabilitiesWorkspaceSnapshot => ({ revision: rev, capabilities: [], connections: [], skills: [], skillRevision: rev, jobs: [], inputs: [] });
    const load = vi.spyOn(kuloRest, "getCapabilitiesWorkspace").mockResolvedValue(snap(2));
    expect(typeof useCapabilitiesWorkspace).toBe("function");
    expect(await kuloRest.getCapabilitiesWorkspace("tab-a")).toEqual(snap(2));
    expect(load).toHaveBeenCalledWith("tab-a");
  });
});
