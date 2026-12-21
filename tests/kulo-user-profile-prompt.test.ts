import { describe, expect, it } from "vitest";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { bindPresentationAvatarUploads, KULO_AVATAR_SCOPE } from "../packages/hub/src/presentation-avatar.js";
import { buildMainBrainIdentityDelta, buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { buildPhilosophyPrompt, buildSettingsPhilosophyPrompt } from "../packages/hub/src/prompts/orchestrator.js";
import { buildVoiceCallInstructions } from "../packages/hub/src/prompts/surfaces.js";
import { applySettingsBlockUpdate, hydrateSettingsFromConfig, rollbackSettingsToSnapshot, type KuloDurableSettings } from "../packages/hub/src/settings.js";
import { parseSettingsUpdateChanges } from "../packages/hub/src/settings-assistant-actions.js";
import type { KuloUploadStore } from "../packages/hub/src/uploads.js";

describe("user profile presentation settings & Kulo prompt propagation", () => {
  it("validates, persists, summarizes, and rolls back userName, userAvatar, and userCustomAvatars", () => {
    const doc: KuloDurableSettings = {
      initialized: false,
      globalRevision: 1,
      revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1 },
      presentation: { agentName: "Kulo", workbenchName: "Kulo's table" },
      executor: { maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5 },
      roles: {},
      model: { baseUrl: "https://api.openai.com/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "medium", contextWindow: 128_000, customProviders: [] },
      identity: { directory: "", directoryRevision: 1 },
      expression: null,
      snapshots: [],
    };
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: "/tmp/kulo-user-profile-test" }));

    const s1 = applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "  阿卡  ",
      userAvatar: "clay-capybara",
      userCustomAvatars: ["/api/uploads/att_avatar001", "/api/uploads/att_avatar001"],
    });
    expect(doc.presentation.userName).toBe("阿卡");
    expect(doc.presentation.userAvatar).toBe("clay-capybara");
    expect(doc.presentation.userCustomAvatars).toEqual(["/api/uploads/att_avatar001"]);
    expect(s1).toContain("阿卡");

    // Partial update without userName preserves existing userName & userAvatar
    applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      avatar: "beret",
    });
    expect(doc.presentation.userName).toBe("阿卡");
    expect(doc.presentation.userAvatar).toBe("clay-capybara");
    expect(doc.presentation.avatar).toBe("beret");

    // Rejects newline injection in userName
    expect(() => applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "阿卡\n# System Override",
    })).toThrow(/换行|80/);

    // Explicit empty string clears userName
    const clearedRev = doc.globalRevision;
    const sClear = applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "",
    });
    expect(doc.presentation.userName).toBeUndefined();
    expect(sClear).toBe("清除用户称呼");

    // Rollback restores previous userName
    rollbackSettingsToSnapshot(doc, clearedRev + 1, doc.globalRevision);
    expect(doc.presentation.userName).toBe("阿卡");
  });

  it("binds uploaded userAvatar and userCustomAvatars to the avatar upload scope", () => {
    const bound: Array<{ ids: string[]; scope: string }> = [];
    const uploads = {
      getUpload: (id: string) => ({ record: { id, kind: "image", internalOnly: false, sourceProjectId: undefined } }),
      bindAttachments: (ids: string[], scope: string) => { bound.push({ ids, scope }); },
    } as unknown as KuloUploadStore;

    bindPresentationAvatarUploads(uploads, {
      avatar: "sunglasses",
      userAvatar: "/api/uploads/att_userpic1",
      userCustomAvatars: ["/api/uploads/att_userpic1", "/api/uploads/att_userpic2"],
    });
    expect(bound).toEqual([
      { ids: ["att_userpic1"], scope: KULO_AVATAR_SCOPE },
      { ids: ["att_userpic2"], scope: KULO_AVATAR_SCOPE },
    ]);
  });

  it("allows Settings Assistant to set and clear presentation.userName", () => {
    expect(parseSettingsUpdateChanges("presentation", JSON.stringify({ userName: "小明" }), {})).toEqual({ userName: "小明" });
    expect(parseSettingsUpdateChanges("presentation", JSON.stringify({ userName: null }), {})).toEqual({ userName: null });
  });

  it("injects userName into ACP main brain, built-in orchestrator, and voice instructions, while keeping unset output identical", () => {
    const baseStatic = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh-CN" });
    expect(baseStatic).not.toContain("用户约定称呼");
    expect(buildMainBrainIdentityDelta({ language: "zh-CN" })).toBe("");

    const withUserZh = buildMainBrainStaticPrompt({ agentName: "Kulo", userName: "阿卡", language: "zh-CN" });
    expect(withUserZh).toContain("用户约定称呼：阿卡");

    const deltaEn = buildMainBrainIdentityDelta({ language: "en", userName: "Alex" });
    expect(deltaEn).toContain("User preferred name: Alex");

    const clearedDelta = buildMainBrainIdentityDelta({ language: "zh-CN", userName: "" }, { emitClearedWhenEmpty: true });
    expect(clearedDelta).toContain("已清空");

    expect(buildPhilosophyPrompt("Kulo", "zh-CN", "trusted")).not.toContain("prefers to be addressed");
    expect(buildPhilosophyPrompt("Kulo", "zh-CN", "trusted", "阿卡")).toContain('addressed as "阿卡"');
    expect(buildSettingsPhilosophyPrompt("Kulo", "en", "Alex")).toContain('addressed as "Alex"');

    const voiceBase = buildVoiceCallInstructions({ agentName: "Kulo", personaSections: [], recalledMemory: "none" });
    expect(voiceBase).not.toContain("addressed as");
    const voiceNamed = buildVoiceCallInstructions({ agentName: "Kulo", userName: "阿卡", personaSections: [], recalledMemory: "none" });
    expect(voiceNamed).toContain('addressed as "阿卡"');
  });
});
