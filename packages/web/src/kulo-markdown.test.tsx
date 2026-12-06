import { renderToStaticMarkup as ssr } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageContent as MC } from "./features/chat/connected-message-content";
import { KuloMarkdown as KM } from "./kulo-markdown";

const md = (
  text: string,
  sources?: Array<{ id: string; title: string; url: string; snippet?: string }>,
) => ssr(<KM text={text} sources={sources} />);
const has = (h: string, ys: string[], ns: string[] = []) => {
  ys.forEach((s) => expect(h).toContain(s));
  ns.forEach((s) => expect(h).not.toContain(s));
};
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
  const nested = md(
    '点击**「[管理](https://e.t)」**，检查**「`acp`」**。\n\n| A | B |\n| - | - |\n| 点击**「管理」** | ~~「取消」~~ |',
  );
  expect(nested).toMatch(/<strong>「<a [^>]*href="https:\/\/e\.t"[^>]*>管理<\/a>」<\/strong>/);
  has(nested, [
    `<strong>「<code class="${IC}">acp</code>」</strong>`,
    `<td>点击${B}</td>`,
    "<td><del>「取消」</del></td>",
  ]);
  const esc = md(`\`${SRC}\`\n\n\`\`\`markdown\n${SRC}\n\`\`\`\n\n右侧的\\*\\*「管理」\\*\\*按钮`);
  has(esc, [`<code class="${IC}">${SRC}</code>`, `<code>${SRC}</code>`, `<p>${SRC}</p>`], ["<strong>"]);
  for (const p of [R, `${R}「管理`, `${R}「管理」`, `${R}「管理」*`]) {
    expect(md(p)).toContain(`<p>${p}</p>`);
  }
  expect(md(SRC)).toContain(`<p>右侧的${B}按钮</p>`);
  has(
    md("第一行\n第二行\n\n**English** and *emphasis* with foo_bar_baz."),
    ["<p>第一行\n第二行</p>", "<strong>English</strong> and <em>emphasis</em> with foo_bar_baz."],
  );
  const items = [
    { id: 1, role: "assistant" as const, text: SRC },
    { id: 2, role: "assistant" as const, text: "备用", parts: [{ type: "markdown" as const, partId: "b", text: SRC }] },
  ];
  for (const item of items) has(ssr(<MC item={item} />), [B], ["备用"]);
});

it("citations, consecutive groups, prose links, code skip", () => {
  const SH = "https://www.sohu.com/a";
  const SI = `>搜狐</span><span class="${CIT}-index">`;
  const u1 = "https://cj.sina.com.cn/articles/view/1";
  const u2 = `${SH}/2`;
  const u3 = `${SH}/3`;
  const u4 = "https://feng.ifeng.com/c/4";
  const srcs = (
    [
      ["s1", "价格", u1, "15k"],
      ["s2", "走势", u2, "200"],
      ["s3", "销量", u3, "高"],
      ["s4", "回应", u4],
    ] as const
  ).map(([id, title, url, snippet]) => ({ id, title, url, snippet }));
  const fold = md(`- **2TB**：26k\n（[价格](${u1})）\n- 渠道（[走势](${u2})、[销量](${u3})）。`, srcs);
  has(
    fold,
    [CIT, ">新浪财经</span>", `${SI}2</span>`, `${SI}3</span>`, 'aria-label="来源 1：价格（cj.sina.com.cn）"'],
    ["（<a", ">价格<", "</a>、<a"],
  );
  const con = md(`加价（[销量](${u3})），随后原价（[回应](${u4})）。`, srcs);
  expect([con.match(/kulo-chat-citation-label/g)?.length, con.replace(/<[^>]+>/g, "")])
    .toEqual([2, "加价搜狐3，随后原价。凤凰网"]);
  has(con, [">搜狐</span>", ">凤凰网</span>"]);
  const prose = md(`见 [说明](https://support.apple.com/care)（或参考 [政策](${u1}) 后决定）。`, srcs);
  has(prose, ["说明", "（或参考 ", " 后决定）。"], [`${CIT}-label`]);
  expect(prose.match(/kulo-chat-prose-link/g)).toHaveLength(2);
  const raw = `（[价格](${u1})）`;
  has(
    md(`\`${raw}\`\n\n\`\`\`markdown\n${raw}\n\`\`\``, srcs),
    [`<code class="${IC}">${raw}</code>`, `<code>${raw}</code>`],
    [CIT],
  );
});
