import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { DispatchCardMeta, IdentityRead } from "@kulo/protocol";
import { makeTicket } from "../test/helpers/fixtures";
import { App } from "./App";
import { AppearanceModule } from "./features/settings/appearance-module";
import { SETTINGS_MODULES, settingsModuleTitle } from "./features/settings/settings-helpers";
import { createIdentitySaveReview as rev, ReviewDiffView } from "./identity-document-editor";
import { describeLocalizedKuloError as errDesc } from "./kulo-error";
import { getLanguage, LANGUAGE_STORAGE_KEY as LANG_KEY, parseLanguage, setLanguage, translate } from "./kulo-i18n";
import { TaskDispatchCard, TaskStatus } from "./kulo-tasks";

afterEach(() => {
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
});
const noop = () => undefined;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const ok = (h: string, y: string[], n: string[] = []) => {
  y.forEach((s) => expect(h).toContain(s));
  n.forEach((s) => expect(h).not.toContain(s));
};
const AG = "Antigravity";
const MBP = "MacBook Pro";
const longZh = `${MBP}：${"请切模型。".repeat(36)}`;
const longEn = `${MBP}: ${"switch model.".repeat(14)}`;
const acp = [
  ["main_brain_quota", "quota", true, "配额已达上限", "quota reached"],
  ["main_brain_offline", "gateway_unavailable", true, "设备离线", "device offline"],
  ["main_brain_auth", "auth", true, "登录已过期", "sign-in expired"],
  ["main_brain_isolation", "forbidden", false, "隔离校验未通过", "isolation check failed"],
  ["main_brain", "unknown", true, "主对话中断", "main chat interrupted"],
] as const;

it.each(acp)("ACP %s", (reason, kind, retryable, zhT, enT) => {
  setLanguage("zh-CN");
  const zh = errDesc({ reason, detail: longZh, modelId: "gemini-4-neon" });
  expect(zh).toMatchObject({ kind, title: `${AG} ${zhT}`, hint: longZh, retryable, suggestModelSettings: true, isUserAbort: false });
  expect(zh.hint.length).toBeGreaterThan(180);
  setLanguage("en");
  const en = errDesc({ reason, detail: longEn, modelId: "gemini-4-neon" });
  expect(en).toMatchObject({ kind, title: `${AG} ${enT}`, hint: longEn, retryable, suggestModelSettings: true });
  eq([en.hint.includes(MBP), zh.rawDetail, en.rawDetail], [true, undefined, undefined]);
});

it("errors & i18n", () => {
  setLanguage("en");
  const SK = "sk-secretkey1234567890";
  const empty = errDesc({ reason: "main_brain_offline" });
  eq([empty.title, empty.hint.includes(AG), /[\u4e00-\u9fff]/.test(empty.hint), empty.rawDetail],
    [`${AG} device offline`, true, false, undefined]);
  const sec = errDesc({ reason: "main_brain_auth", detail: `Expired for ${SK}.` });
  ok(sec.hint, ["sk-••••"], [SK]);
  eq(sec.rawDetail, undefined);
  const raw = errDesc({ reason: "main_brain_quota", detail: "Quota.", rawMessage: `HTTP 429 RESOURCE_EXHAUSTED token=${SK}` });
  ok(raw.rawDetail ?? "", ["HTTP 429 RESOURCE_EXHAUSTED"], [SK]);
  [undefined, null, "zh-CN", "fr", {}, 1].forEach((v) => eq(parseLanguage(v), "zh-CN"));
  const KA = "kulo:appearance";
  const APP = '{"mode":"light","chatFontSize":17}';
  const st = new Map([[KA, APP]]);
  const lang = setLanguage;
  const ap = () => render(<AppearanceModule />);
  vi.stubGlobal("localStorage", { getItem: (k: string) => st.get(k) ?? null, setItem: (k: string, v: string) => st.set(k, v) });
  lang("en");
  eq([getLanguage(), st.get(LANG_KEY), st.get(KA), translate("保存", "Save")], ["en", "en", APP, "Save"]);
  ok(ap(), ["Theme", "Language", "Chat font size", "Medium · 14 px"]);
  lang("zh-CN");
  eq(translate("保存", "Save"), "保存");
  ok(ap(), ["对话字号"]);
  vi.stubGlobal("localStorage", {
    setItem: () => {
      throw new Error("blocked");
    },
  });
  expect(() => lang("en")).not.toThrow();
  eq([getLanguage(), translate("外观", "Appearance")], ["en", "Appearance"]);
  const zhM = "通用,模型,智能体,工具技能,记忆,授权凭据,系统权限,设备互联,定时任务,已归档会话".split(",");
  const enM = "General,Models,Agents,Tools & skills,Memory,Credentials,System permissions,Devices,Scheduled tasks,Archived conversations".split(",");
  const ids = SETTINGS_MODULES.map((m) => m.id);
  eq([SETTINGS_MODULES.map((m) => m.title), ids.map((id) => settingsModuleTitle(id, "en")), ids.map((id) => settingsModuleTitle(id, "zh-CN"))],
    [zhM, enM, zhM]);
});

it("App a11y, tasks & identity diff", () => {
  const html = render(<App />);
  const bar = html.match(/<header\b[^>]*aria-label="窗口工具栏"[\s\S]*?<\/header>/)?.[0] ?? "";
  ok(bar, ['aria-label="收起导航"', 'aria-label="收起任务栏"']);
  eq([/<h1\b/.test(bar), html.indexOf(bar) < html.indexOf("<main"), html.match(/<h1\b/g)?.length], [true, true, 1]);
  const btns = html.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  expect(btns.length).toBeGreaterThan(5);
  btns.forEach((b) => eq(b.match(/<button\b/g)?.length, 1));
  expect(html).not.toMatch(/<div\b[^>]*role="button"[^>]*>\s*<button\b/);
  const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (m) => m[1]);
  eq(new Set(ids).size, ids.length);
  ["添加附件", "模型选择", "使用统计"].forEach((l) => {
    const hits = btns.filter((b) => b.includes(`aria-label="${l}"`));
    eq([hits.length, hits[0]?.includes('aria-expanded="false"')], [1, true]);
  });
  const inert = html.match(/<div\b[^>]*data-inert="true"[^>]*>/g) ?? [];
  eq(inert.some((p) => p.includes("tabs__panel") && p.includes("data-[inert=true]:hidden")), true);
  const DONE = "已完成";
  const ts = (p: Parameters<typeof TaskStatus>[0]) => render(<TaskStatus {...p} />);
  const td = (d: DispatchCardMeta, x: Parameters<typeof makeTicket>[0]) => {
    const t = makeTicket({ id: d.ticketId, title: d.title, status: "ready", ...x });
    return { t, html: render(<TaskDispatchCard dispatch={d} liveTicket={t} onProject={noop} />) };
  };
  const r1 = td({ actionLabel: "派发任务", ticketId: "T-native", title: "检查修改" }, {
    role: "external-codex", roleLabel: "Codex", externalAgentKind: "codex",
    latestReport: { state: "ready", summary: "NATIVE_UNREVIEWED_CLAIM", at: 2 },
  });
  ok(r1.html, ["card--secondary", "kulo-dispatch-card", DONE], ["待验收", "已返回", "NATIVE_UNREVIEWED_CLAIM"]);
  ok(ts(r1.t), [DONE]);
  ok(ts({ status: "ready" }), [DONE]);
  ok(ts({ status: "ready", pendingWorkspaceApply: true }), ["待合入"], ["chip--success"]);
  const r2 = td({ actionLabel: "派发任务", ticketId: "T-review", title: "生成网页", userSummary: "可交互网页" }, {
    roleLabel: "开发者",
    latestReport: { state: "ready", summary: "WORKER_UNREVIEWED_CLAIM", deliverable: "WORKER_UNREVIEWED_BODY", at: 2 },
  });
  ok(r2.html, ["可交互网页", 'aria-label="查看任务：生成网页"'], ["WORKER_UNREVIEWED"]);
  const mkId = (file: IdentityRead["file"], content: string, exists = false): IdentityRead => ({
    file, content, exists, configured: true, version: { directoryRevision: 1, sha256: null }, lastBackup: null,
  });
  const preset = mkId("identity-agreement.md", "# 身份约定\nKulo 出厂准则\n");
  const rDiff = rev(preset, "# 身份约定\n自定义\n");
  ok(render(<ReviewDiffView value={rDiff.before} other={rDiff.after} />), ["<del>Kulo 出厂准则"]);
  eq(rDiff.expected, preset.version);
  const rel = mkId("relationship.md", "# Relationship\n模板\n");
  eq([rev(rel, "直答").before, rev({ ...rel, exists: true }, "直答").before], ["", rel.content]);
});
