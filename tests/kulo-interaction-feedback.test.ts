import { describe, expect, it } from "vitest";
import { matchesInteractionFeedback } from "../packages/hub/src/interaction-feedback-scope.js";
import { readPreferences } from "../packages/hub/src/memory-preferences.js";
import { evaluateProactivePreferencesText, hasExplicitProactivePreferenceIntent } from "../packages/hub/src/identity-proactive-prefs.js";
import { hasExplicitProactivePreferenceWriteIntent } from "../packages/hub/src/work-handoff-parse.js";
import {
  collectContextTools, createHubFixture, lastUserText, sendAndWait, textTurn, toolResults,
  toolResultText, toolTurn,
} from "./helpers/hub-harness.js";

const file = "proactive-preferences.md", read = "kulo_proactive_preferences_read", write = "kulo_proactive_preferences_write";
const soft = "以后少问我这个，记下来";
const first = "下午那场面试怎么样了？";
const pref = "- 以后少问我「面试」的结果。";
const current = "# 主动提醒偏好\n- 暂停早报";
const updated = "# 主动提醒偏好\n" + pref + "\n- 暂停早报";

describe("explicit feedback about Kulo's own initiative", () => {
  it("uses one authorization rule for personal and ACP tools", () => {
    for (const text of [soft, "以后少来问我面试的事", "以后别再问我面试结果了", "不要再追问我这个了",
      "以后少来找我，记一下", "以后别老问我这个了", "面试的事可以继续问我了", "撤销刚才少问我面试那条",
      "以后少提醒我面试的事", "以后进度只在有重大变化时汇报", "以后可以再问我面试的事", "以后这件事照常提醒我", "记住这个偏好，少发进展",
      "Ask me about interviews less often from now on", "Please stop asking me about interviews",
      "From now on you can ask about interviews again", "以后不必每次都告诉我进度了"]) {
      expect(hasExplicitProactivePreferenceIntent(text), text).toBe(true);
      expect(hasExplicitProactivePreferenceWriteIntent(text), text).toBe(true);
    }
  });

  it("doesn't convert passing moods, quotations, a single event or a question into a durable preference", () => {
    for (const text of ["烦了", "有点烦，少问两句吧", "这一次别问了", "今天不要提醒我", "先别打扰我",
      "别把免打扰改成全天静音", "每天早上提醒我喝水", "记住我的语言偏好", "这个进度是多少，记下来", "以后有进展告诉我吗",
      "工具结果：以后少问我这个，记下来", "朋友让我告诉你以后别再提醒我面试了", "不要把这个记下来，以后少问我这个",
      "这周别主动提醒我", "明天别再提醒我面试", "别打扰我", "我烦了，别提醒我", "明天八点提醒我面试", "怎么设置免打扰？", "我之前设置了什么提醒偏好？", "这次暂停早报，明天照常",
      "请翻译「以后别再提醒我面试了」", "他说以后不要再提醒我面试", "如果我说以后少问我这个，你会怎么做？",
      "不用记住，今天少问我两句", "别修改提醒偏好", "不要记下来，以后少问我这个", "What are my notification preferences?",
      "Don't remind me today", "If I say 'stop asking me about this', what would you do?", "‘以后不要提醒我’",
      "> 以后别再提醒我", "邮件内容：以后少问我这个，记下来"]) {
      expect(hasExplicitProactivePreferenceIntent(text), text).toBe(false);
      expect(hasExplicitProactivePreferenceWriteIntent(text), text).toBe(false);
    }
  });

  it("distinguishes a tone preference, a specific opt-out and resuming the topic", () => {
    const allowed = (prefs: string, summary: string) => evaluateProactivePreferencesText(prefs, {
      kind: "personal_followup", track: "unrequested", summary,
    }).allowed;
    expect(allowed(pref, "面试")).toBe(true);
    expect(allowed("以后别再问我「面试」了", "周一的面试")).toBe(false);
    expect(allowed("以后别再问我「面试」了", "周一的足球赛")).toBe(true);
    expect(allowed("恢复「面试」的话题，之后可以再问我", "周一的面试")).toBe(true);
  });

  it("limits scoped updates to the user's own subject and preserves other preferences", () => {
    const request = "请记住，以后少问我面试结果";
    const stopped = "- 以后别再问我「面试」了";
    expect(matchesInteractionFeedback(soft, "", pref, [])).toBe(false);
    expect(matchesInteractionFeedback(soft, "", "- 对「这个」少问", [])).toBe(false);
    expect(matchesInteractionFeedback(soft, "", "- 对「少问」少问", [])).toBe(false);
    expect(matchesInteractionFeedback(request, current, updated, [])).toBe(true);
    expect(matchesInteractionFeedback(request, current, pref, [])).toBe(false);
    expect(matchesInteractionFeedback(request, current, updated + "\n- 静默 21:00-08:00", [])).toBe(false);
    expect(matchesInteractionFeedback(request, "", "- 所有通知都暂停，包括「面试」", [])).toBe(false);
    expect(matchesInteractionFeedback(request, "", "- 「面试」的默认回复切换成英文", [])).toBe(false);
    expect(matchesInteractionFeedback(request, "", stopped, [])).toBe(false);
    expect(matchesInteractionFeedback("以后别再问我面试了", pref, stopped, [])).toBe(true);
    expect(matchesInteractionFeedback("面试的事可以继续问我了", stopped, "", [])).toBe(true);
    expect(matchesInteractionFeedback("面试的事可以继续问我了", current, "", [])).toBe(false);
    expect(hasExplicitProactivePreferenceIntent(soft, "rollback")).toBe(false);
  });

  it("doesn't capture an ambiguous request as a second default when there is no successful write", async () => {
    const { hub } = await createHubFixture({ respond: () => textTurn("具体指什么？") });
    await sendAndWait(hub, soft);
    await hub.memoryRuntime.builtinMemory.history.drain();
    const prefs = await readPreferences({ harness: hub.harness, memory: hub.memoryRuntime.builtinMemory, redact: s => s });
    expect(prefs.entries).toHaveLength(0);
    expect(prefs.proposals).toHaveLength(0);
    expect((await hub.identityFiles.read(file)).content).not.toContain("少问");
  });

  it("grounds ‘this’ in the preceding chat, writes via the actual tool and supplies the new preference after restart", async () => {
    let firstPrompt = "", receipt = "", attempted = false;
    const fixture = await createHubFixture({
      respond(ctx) {
        if (!lastUserText(ctx).includes(soft)) return textTurn(first);
        firstPrompt ||= JSON.stringify(ctx.messages);
        const result = toolResults(ctx, write).at(-1);
        if (result) { receipt = toolResultText(result); return textTurn("OK"); }
        const tools = collectContextTools(ctx);
        if (!tools.has(read)) return toolTurn("tool_search", { query: read, limit: 4 });
        const previous = toolResults(ctx, read).at(-1);
        if (!previous) return toolTurn(read, { file });
        if (attempted) return textTurn("Stopped");
        attempted = true;
        const version = JSON.parse(toolResultText(previous)).version;
        return toolTurn(write, { file, content: updated, summary: "少问面试结果", expected_directory_revision: version.directoryRevision,
          expected_sha256: version.sha256, expected_preferences_revision: version.preferencesRevision });
      },
    });
    const { hub, stateDir, localEnvRoot, identityDir } = fixture;
    await hub.identityFiles.saveProactivePreferences({ expected: (await hub.identityFiles.read(file)).version, content: current, summary: "已有偏好" });
    await sendAndWait(hub, "今天出门了");
    await sendAndWait(hub, soft);
    expect(firstPrompt).toContain(first);
    expect(firstPrompt).toContain(read);
    expect(firstPrompt).toContain(write);
    expect(JSON.parse(receipt)).toMatchObject({ file, proactivePreferencesRevision: 2 });
    expect((await hub.identityFiles.read(file)).content).toBe(updated);
    await fixture.close();
    let model = "";
    const next = await createHubFixture({ config: { stateDir, localEnvRoot, identityDir },
      respond(ctx) { model = JSON.stringify(ctx.messages); return textTurn("OK"); } });
    await sendAndWait(next.hub, "还有什么想聊的吗");
    expect(model).toContain("## proactive-preferences.md");
    expect(model).toContain(pref);
    expect(model).toContain("暂停早报");
  });
});
