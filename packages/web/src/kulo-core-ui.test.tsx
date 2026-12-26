import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DispatchCardMeta, IdentityRead } from "@kulo/protocol";
import { makeTicket, noop } from "../test/helpers/fixtures";
import { App } from "./App";
import { MessageContent } from "./features/chat/connected-message-content";
import { AppearanceModule } from "./features/settings/appearance-module";
import { SETTINGS_MODULES, settingsModuleTitle } from "./features/settings/settings-helpers";
import { createIdentitySaveReview as rev, ReviewDiffView } from "./identity-document-editor";
import { ensureMediaSession, getAuthTokenFromUrl } from "./kulo-api";
import { describeLocalizedKuloError as errDesc } from "./kulo-error";
import { getLanguage, LANGUAGE_STORAGE_KEY as LANG_KEY, parseLanguage, setLanguage, translate } from "./kulo-i18n";
import { KuloMarkdown } from "./kulo-markdown";
import { TaskDispatchCard, TaskStatus } from "./kulo-tasks";

afterEach(() => {
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const ok = (h: string, y: string[], n: string[] = []) => {
  y.forEach((s) => expect(h).toContain(s));
  n.forEach((s) => expect(h).not.toContain(s));
};

describe("kulo-api URL auth & media session", () => {
  const stubWin = (search = "", hash = "", replaceState = vi.fn()) => {
    const s = new Map<string, string>();
    const location = { pathname: "/", search, hash };
    vi.stubGlobal("window", { location, history: { state: { idx: 1 }, replaceState },
      sessionStorage: { getItem: (k: string) => s.get(k) ?? null, setItem: (k: string, v: string) => s.set(k, v) }, });
    return { location, replaceState };
  };

  it("absorbs ?token= & aborts stuck media session", async () => {
    const TOK = "secret-token-123";
    const QS = "?topic=t1&view=chat";
    const { location,
      replaceState } = stubWin(`?topic=t1&token=${TOK}&view=chat`, "#bottom", vi.fn((_s, _t, next: string) => {
      const u = new URL(next, "http://127.0.0.1:7788");
      Object.assign(location, { pathname: u.pathname, search: u.search, hash: u.hash });
    }));
    expect(getAuthTokenFromUrl()).toBe(TOK);
    expect(replaceState).toHaveBeenCalledWith({ idx: 1 }, "", `/${QS}#bottom`);
    eq([location.search, location.hash, getAuthTokenFromUrl()], [QS, "#bottom", TOK]);
    stubWin();
    const sigs: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_u: string, init?: RequestInit) => {
      const sig = init?.signal as AbortSignal;
      sigs.push(sig);
      if (sigs.length === 1) {
        return new Promise<Response>((_, rej) =>
          sig.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true }),);
      }
      const limits = { imageBytes: 1, audioBytes: 1, videoBytes: 1, fileBytes: 1, messageBytes: 1, maxAttachments: 1 };
      return Promise.resolve(Response.json({ expiresAt: Date.now() + 600_000, limits }));
    }));
    const [first, second] = [ensureMediaSession(true), ensureMediaSession(true)];
    eq([sigs.length, sigs[0]?.aborted, sigs[1]?.aborted], [2, true, false]);
    await expect(first).rejects.toThrow();
    expect((await second).limits.maxAttachments).toBe(1);
  });
});

describe("kulo-app UI, errors, i18n, tasks & identity diff", () => {
  const AG = "Antigravity";
  const HA = "Hermes Agent";
  const MBP = "MacBook Pro";
  const longZh = `${MBP}：${"请切模型。".repeat(36)}`;
  const longEn = `${MBP}: ${"switch model.".repeat(14)}`;
  const acp = [["main_brain_quota", "quota", true, "配额已达上限", "quota reached"],
    ["main_brain_offline", "gateway_unavailable", true, "设备离线", "device offline"],
    ["main_brain_auth", "auth", true, "登录已过期", "sign-in expired"],
    ["main_brain_credential_refresh", "auth", true, "凭据刷新失败", "credential refresh failed"],
    ["main_brain_isolation", "forbidden", false, "隔离校验未通过", "isolation check failed"],
    ["main_brain_model", "model_not_found", true, "当前模型不可用", "model unavailable"],
    ["main_brain", "unknown", true, "主对话中断", "main chat interrupted"],] as const;

  it.each(acp)("ACP %s", (reason, kind, retryable, zhT, enT) => {
    setLanguage("zh-CN");
    const zh = errDesc({ reason, detail: longZh, modelId: "gemini-4-neon", provider: "acp:antigravity" });
    expect(zh).toMatchObject({ kind,
      title: `${AG} ${zhT}`, hint: longZh, retryable, suggestModelSettings: true, isUserAbort: false });
    expect(zh.hint.length).toBeGreaterThan(180);
    setLanguage("en");
    const en = errDesc({ reason, detail: longEn, modelId: "gemini-4-neon", provider: "acp:antigravity" });
    expect(en).toMatchObject({ kind, title: `${AG} ${enT}`, hint: longEn, retryable, suggestModelSettings: true });
    eq([en.hint.includes(MBP), zh.rawDetail, en.rawDetail], [true, undefined, undefined]);

    setLanguage("zh-CN");
    const hZh = errDesc({ reason, modelId: "google-ai-ultra:gemini-4-neon", provider: "acp:hermes" });
    expect(hZh).toMatchObject({ kind, title: `${HA} ${zhT}`, retryable, suggestModelSettings: true });
    expect(hZh.hint).toContain(HA);
    expect(hZh.hint).not.toContain(AG);
    setLanguage("en");
    const hEn = errDesc({ reason, modelId: "google-ai-ultra:gemini-4-neon", provider: "acp:hermes" });
    expect(hEn).toMatchObject({ kind, title: `${HA} ${enT}`, retryable, suggestModelSettings: true });
    expect(hEn.hint).toContain(HA);
    expect(hEn.hint).not.toContain(AG);
  });

  it("errors & i18n", () => {
    setLanguage("en");
    const SK = "sk-secretkey1234567890";
    const empty = errDesc({ reason: "main_brain_offline" });
    eq([empty.title, empty.hint.includes("Main brain"), empty.hint.includes(AG), /[\u4e00-\u9fff]/.test(empty.hint), empty.rawDetail],
      ["Main brain device offline", true, false, false, undefined]);
    const inferred = errDesc({ reason: "main_brain", detail: "Hermes Agent connection was interrupted." });
    expect(inferred.title).toBe(`${HA} main chat interrupted`);
    const sec = errDesc({ reason: "main_brain_auth", detail: `Expired for ${SK}.` });
    ok(sec.hint, ["sk-••••"], [SK]);
    eq(sec.rawDetail, undefined);
    const raw = errDesc({ reason: "main_brain_quota", detail: "Quota.",
      rawMessage: `HTTP 429 RESOURCE_EXHAUSTED token=${SK}` });
    ok(raw.rawDetail ?? "", ["HTTP 429 RESOURCE_EXHAUSTED"], [SK]);
    [undefined, null, "zh-CN", "fr", {}, 1].forEach((v) => eq(parseLanguage(v), "zh-CN"));
    const KA = "kulo:appearance";
    const APP = '{"mode":"light","chatFontSize":17}';
    const st = new Map([[KA, APP]]);
    const ap = () => render(<AppearanceModule />);
    vi.stubGlobal("localStorage",
      { getItem: (k: string) => st.get(k) ?? null, setItem: (k: string, v: string) => st.set(k, v) });
    setLanguage("en");
    eq([getLanguage(), st.get(LANG_KEY), st.get(KA), translate("保存", "Save")], ["en", "en", APP, "Save"]);
    ok(ap(), ["Theme", "Language", "Chat font size", "Medium · 14 px"]);
    setLanguage("zh-CN");
    eq(translate("保存", "Save"), "保存");
    ok(ap(), ["对话字号"]);
    vi.stubGlobal("localStorage", { setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(() => setLanguage("en")).not.toThrow();
    eq([getLanguage(), translate("外观", "Appearance")], ["en", "Appearance"]);
    const zhM = "通用,模型,智能体,工具技能,记忆,连接与凭据,系统权限,设备互联,定时任务,已归档会话".split(",");
    const enM = "General,Models,Agents,Tools & skills,Memory,Connections & credentials,System permissions,Devices,Scheduled tasks,Archived conversations".split(",");
    const ids = SETTINGS_MODULES.map((m) => m.id);
    eq([SETTINGS_MODULES.map((m) => m.title), ids.map((id) => settingsModuleTitle(id, "en")),
      ids.map((id) => settingsModuleTitle(id, "zh-CN"))],
      [zhM, enM, zhM]);
  });

  it("App a11y, tasks & identity diff", () => {
    const html = render(<App />);
    const bar = html.match(/<header\b[^>]*aria-label="窗口工具栏"[\s\S]*?<\/header>/)?.[0] ?? "";
    ok(bar, ['aria-label="收起导航"', 'aria-label="提醒与任务"']);
    // A collapsed settings chat must not change the main conversation's task rail.
    expect(bar.match(/<button\b[^>]*aria-label="提醒与任务"[^>]*>/)?.[0]).toContain('aria-expanded="true"');
    eq([/<h1\b/.test(bar), html.indexOf(bar) < html.indexOf("<main"), html.match(/<h1\b/g)?.length],
      [true, true, 1]);
    const btns = html.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
    expect(btns.length).toBeGreaterThan(5);
    btns.forEach((b) => eq(b.match(/<button\b/g)?.length, 1));
    expect(html).not.toMatch(/<div\b[^>]*role="button"[^>]*>\s*<button\b/);
    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (m) => m[1]);
    eq(new Set(ids).size, ids.length);
    expect(btns.some(b => b.includes('aria-label="本话题使用"'))).toBe(false);
    const attachments = btns.filter(b => b.includes('aria-label="添加附件"'));
    eq([attachments.length, attachments[0]?.includes('aria-expanded="false"')], [1, true]);
    expect(html).not.toMatch(/aria-label="(?:使用统计|剩余额度)"/);
    ok(html, ['role="tablist"', "提醒事项", "持续任务"]);
    expect(html.match(/role="tabpanel"/g)).toHaveLength(1);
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
      latestReport: { state: "ready", summary: "WORKER_UNREVIEWED_CLAIM",
        deliverable: "WORKER_UNREVIEWED_BODY",
        at: 2 },
    });
    ok(r2.html, ["可交互网页", 'aria-label="查看任务：生成网页"'], ["WORKER_UNREVIEWED"]);
    const mkId = (file: IdentityRead["file"], content: string, exists = false): IdentityRead => ({
      file, content, exists, configured: true, version: { directoryRevision: 1,
        sha256: null }, lastBackup: null,
    });
    const preset = mkId("identity-agreement.md", "# 身份约定\nKulo 出厂准则\n");
    const rDiff = rev(preset, "# 身份约定\n自定义\n");
    ok(render(<ReviewDiffView value={rDiff.before} other={rDiff.after} />), ["<del>Kulo 出厂准则"]);
    eq(rDiff.expected, preset.version);
    const rel = mkId("relationship.md", "# Relationship\n模板\n");
    eq([rev(rel, "直答").before, rev({ ...rel, exists: true }, "直答").before], ["", rel.content]);
  });
});

describe("KuloMarkdown", () => {
  const md = (text: string, sources?: Array<{ id: string; title: string; url: string; snippet?: string }>) =>
    render(<KuloMarkdown text={text} sources={sources} />);
  const IC = "kulo-chat-inline-code";
  const CIT = "kulo-chat-citation";
  const B = "<strong>「管理」</strong>";
  const R = "右侧的**";
  const SRC = `${R}「管理」**按钮`;

  it.each([
    ["一次**“长上下文挤压测试”**：", "一次<strong>“长上下文挤压测试”</strong>："],
    [SRC, `右侧的${B}按钮`],
    ["点击**「管理」**和**「停止」**按钮", `点击${B}和<strong>「停止」</strong>按钮`],
    ["执行**（acp-kernel）**扩展", "执行<strong>（acp-kernel）</strong>扩展"],
    ["显示**完成。**然后继续", "显示<strong>完成。</strong>然后继续"],
    ["中文*「斜体」*正文", "中文<em>「斜体」</em>正文"],
    ["中文***「粗斜体」***正文", "中文<em><strong>「粗斜体」</strong></em>正文"],
    ["中文~~「已取消」~~正文", "中文<del>「已取消」</del>正文"],
  ])("CJK emphasis: %s", (text, want) => expect(md(text)).toContain(`<p>${want}</p>`));

  it("nested, escapes, streaming, soft breaks, MessageContent", () => {
    const nested = md('点击**「[管理](https://e.t)」**，检查**「`acp`」**。\n\n| A | B |\n| - | - |\n| 点击**「管理」** | ~~「取消」~~ |');
    expect(nested).toMatch(/<strong>「<a [^>]*href="https:\/\/e\.t"[^>]*>管理<\/a>」<\/strong>/);
    ok(nested, [`<strong>「<code class="${IC}">acp</code>」</strong>`, `<td>点击${B}</td>`, "<td><del>「取消」</del></td>"]);
    const esc = md(`\`${SRC}\`\n\n\`\`\`markdown\n${SRC}\n\`\`\`\n\n右侧的\\*\\*「管理」\\*\\*按钮`);
    ok(esc, [`<code class="${IC}">${SRC}</code>`, `<code>${SRC}</code>`, `<p>${SRC}</p>`], ["<strong>"]);
    for (const p of [R, `${R}「管理`, `${R}「管理」`, `${R}「管理」*`]) expect(md(p)).toContain(`<p>${p}</p>`);
    expect(md(SRC)).toContain(`<p>右侧的${B}按钮</p>`);
    ok(md("第一行\n第二行\n\n**English** and *emphasis* with foo_bar_baz."),
      ["<p>第一行\n第二行</p>", "<strong>English</strong> and <em>emphasis</em> with foo_bar_baz."]);
    const items = [
      { id: 1, role: "assistant" as const, text: SRC },
      { id: 2, role: "assistant" as const, text: "备用",
        parts: [{ type: "markdown" as const, partId: "b", text: SRC }] },
    ];
    for (const item of items) ok(render(<MessageContent item={item} />), [B], ["备用"]);
  });

  it("citations, consecutive groups, prose links, code skip", () => {
    const SH = "https://www.sohu.com/a";
    const SI = `>搜狐</span><span class="${CIT}-index">`;
    const u1 = "https://cj.sina.com.cn/articles/view/1";
    const [u2, u3, u4] = [`${SH}/2`, `${SH}/3`, "https://feng.ifeng.com/c/4"];
    const srcs = (
      [["s1", "价格", u1, "15k"], ["s2", "走势", u2, "200"], ["s3", "销量", u3, "高"], ["s4", "回应", u4]] as const
    ).map(([id, title, url, snippet]) => ({ id, title, url, snippet }));
    const fold = md(`- **2TB**：26k\n（[价格](${u1})）\n- 渠道（[走势](${u2})、[销量](${u3})）。`, srcs);
    ok(fold, [CIT, ">新浪财经</span>", `${SI}2</span>`, `${SI}3</span>`, 'aria-label="来源 1：价格（cj.sina.com.cn）"'],
      ["（<a", ">价格<", "</a>、<a"]);
    const con = md(`加价（[销量](${u3})），随后原价（[回应](${u4})）。`, srcs);
    eq([con.match(/kulo-chat-citation-label/g)?.length, con.replace(/<[^>]+>/g, "")], [2, "加价搜狐3，随后原价。凤凰网"]);
    ok(con, [">搜狐</span>", ">凤凰网</span>"]);
    const prose = md(`见 [说明](https://support.apple.com/care)（或参考 [政策](${u1}) 后决定）。`, srcs);
    ok(prose, ["说明", "（或参考 ", " 后决定）。"], [`${CIT}-label`]);
    expect(prose.match(/kulo-chat-prose-link/g)).toHaveLength(2);
    const raw = `（[价格](${u1})）`;
    ok(md(`\`${raw}\`\n\n\`\`\`markdown\n${raw}\n\`\`\``, srcs), [`<code class="${IC}">${raw}</code>`, `<code>${raw}</code>`], [CIT]);
  });
});
