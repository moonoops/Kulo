import { renderToStaticMarkup as ssr } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ChatAttachment as Att, ChatDisplayItem as It, MessagePart as Pt } from "@kulo/protocol";
import { KuloMarkdown as KM, markdownUrlTransform as tf } from "../../kulo-markdown";
import { AssetImage as Img, AssetImageGallery as Gal, resolveImageThumbUrl as thumb, safeContentUrl as safe } from "./asset-preview";
import * as m from "./asset-preview";
import { CodeBlock as CB } from "./code-block";
import { ConnectedMessageContent as CMC } from "./connected-message-content";
import { MediaMessage as MM, pauseOtherMedia as pause, registerMedia as reg } from "./media-message";
import { MessageContent as MC, groupMessageParts as grp, stableUserParts as stbl } from "./connected-message-content";

const U = "/api/uploads";
const TH = "?variant=thumb";
const AW = "Apple Watch";
const BTN = "<button";
const BLOB = "blob:https://k.t/d";
const K = "kulo-chat-";
const RU = "user" as const;
const RA = "assistant" as const;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const img: Att = {
  id: "i",
  name: "图.png",
  kind: "image",
  mimeType: "image/png",
  size: 9,
  url: `${U}/i`,
  width: 800,
  height: 600,
};
const aud: Att = {
  id: "a",
  name: "音.wav",
  kind: "audio",
  mimeType: "audio/wav",
  size: 9,
  url: `${U}/a`,
  duration: 92,
};
const mc = (item: It) => ssr(<MC item={item} />);
const cmc = (item: It, connected = true) => ssr(<CMC item={item} connected={connected} contentOnly />);
const mm = (x: Partial<Att> = {}) => ssr(<MM asset={{ ...aud, ...x }} />);
const has = (h: string, ys: string[], ns: string[] = []) => {
  ys.forEach((s) => expect(h).toContain(s));
  ns.forEach((s) => expect(h).not.toContain(s));
};
const imgP = (id: string): Pt => ({ partId: id, type: "image", assetId: id, asset: { ...img, id } });
const nc = (f: ReturnType<typeof vi.fn>) => f.mock.calls.length;

it("labels watchos, gates invitations, blocks XSS/URLs", () => {
  const dev = (role: "user" | "assistant", k?: "watchos" | "ios" | "computer" | "android") => mc({ id: 1, role, text: "hi", sourceDeviceKind: k });
  has(dev(RU, "watchos"), [AW]);
  for (const k of [undefined, "ios", "computer", "android"] as const) has(dev(RU, k), [], [AW]);
  has(dev(RA, "watchos"), [], [AW]);
  const inv = { id: 1, text: "", parts: [{ type: "device-invitation", partId: "i", hubId: "orig", hubName: "书房" } as Pt] };
  has(cmc({ ...inv, role: RA }), ["复制接入指令", BTN], ["orig"]);
  has(cmc({ ...inv, role: RU }), [], [BTN]);
  has(cmc({ ...inv, role: RA }, false), ["连接主脑后可复制接入指令"], [BTN]);
  has(
    ssr(<KM text={'## H\n\n1. **b**\n2. ~~d~~\n\n- [x] ok\n\n| A |\n| - |\n| 1 |\n\n```tsx\n<span>x</span>'} />),
    [
      "<h2>H</h2>",
      "<ol>",
      "<strong>b</strong>",
      "<del>d</del>",
      'aria-label="已完成"',
      `class="${K}table"`,
      `class="${K}code"`,
      "&lt;span&gt;x&lt;/span&gt;",
    ],
  );
  has(
    ssr(<KM text={'<script>x</script>\n\n<img src=x onerror=x>\n\n[b](javascript:x)\n\n![x](data:image/svg+xml,a)\n\n[o](https://e.t)'} />),
    ["b", 'href="https://e.t"', 'rel="noopener noreferrer"'],
    ["<script", "onerror", 'href="javascript:', 'src="data:'],
  );
  for (const u of ["//e.t/a", "javascript:x", "data:image/svg+xml,s", "file:///a", "/\\e.t/a", "https://e.t/\nf"]) {
    eq([safe(u), tf(u, "src")], [undefined, ""]);
  }
  eq(
    [safe(BLOB), safe(BLOB, true), tf("mailto:a@b.c", "href"), tf(`${U}/i`, "src")],
    [undefined, BLOB, "mailto:a@b.c", `${U}/i`],
  );
});

it("handles collapse, gallery, thumb fallback, bubbles, media", () => {
  has(ssr(<CB code={[...Array(35)].map((_, i) => `l_${i}`).join("\n")} language="text" />), ['data-collapsed="true"', "展开 35 行", "l_0\nl_1", "l_34"]);
  const parts: Pt[] = [imgP("1"), imgP("2"), { partId: "t", type: "markdown", text: "t" }, imgP("3")];
  eq([grp(parts).map((g) => g.parts.map((p) => p.partId)), parts.length], [[["1", "2"], ["t"], ["3"]], 4]);
  const gal = ssr(<Gal assets={[...Array(6)].map((_, i) => ({ ...img, id: `i${i}` }))} />);
  expect(gal.match(/<img /g)).toHaveLength(4);
  has(gal, [`src="${U}/i${TH}"`, "+2", 'width="800"', 'aria-label="预览图片：图.png"']);
  const [ext, src] = ["https://cdn.t/p.png", `${U}/a`];
  const th = thumb(src);
  expect(th).toBe(`${src}${TH}`);
  for (const u of [`${src}?d=1`, `${src}/p`, ext, BLOB]) expect(thumb(u)).toBe(u);
  expect(ssr(<Img image={{ src: ext, name: "e.png" }} />)).toContain(`src="${ext}"`);
  const { initialAssetImageLoadState: init, resolveAssetImageDisplaySrc: disp, transitionAssetImageError: err } = m;
  const [e1, ex] = [err(init(src), src, th), err(init(ext), ext, ext)];
  const e2 = err(e1.next, src, th);
  const r = m.transitionAssetImageRetry(e2.next, src);
  const fb = (e: typeof e1) => [e.fellBackToOriginal, e.next.failed];
  eq([disp(src, th, init(src)), ...fb(e1), e1.next.useOriginal, disp(src, th, e1.next)], [th, true, false, true, src]);
  eq([...fb(e2), r.failed, r.useOriginal, r.attempt, disp(src, th, r), disp(`${U}/b`, `${U}/b${TH}`, e2.next), ...fb(ex)],
    [false, true, false, false, 1, th, `${U}/b${TH}`, false, true]);
  const uHtml = mc({ id: 1, role: RU, text: "**原文**", attachments: [img] });
  has(uHtml, [`${K}user-text`, "**原文**"], ["<strong>"]);
  eq([uHtml.match(/<img /g)?.length, uHtml.indexOf("<img ") < uHtml.indexOf("**原文**")], [1, true]);
  const mk = (p: string): Pt[] => [{ partId: `${p}:asset:i`, type: "image", assetId: "i", asset: img }, { partId: `${p}:text`, type: "markdown", text: "t" }];
  const sp = mk("101");
  const st = (role: "user" | "assistant", ps: Pt[]) => stbl({ role, requestId: "w" }, ps);
  eq(st(RU, mk("-9007199254740991")).map((p) => p.partId), st(RU, sp).map((p) => p.partId));
  expect(st(RA, sp)).toBe(sp);
  has(mc({ id: 2, role: RA, text: "old", parts: [{ partId: "u", type: "ui", cardId: "c", fallbackText: "cur" }] }), ["cur"], ["old"]);
  const aHtml = mm();
  const vHtml = mm({
    kind: "video",
    name: "v.mp4",
    mimeType: "video/mp4",
    captions: [{ url: `${U}/c`, label: "中文", language: "zh" }],
    transcript: { text: "t" },
  });
  has(aHtml, [`${K}audio`, `<audio src="${U}/a"`, 'controls=""']);
  has(vHtml, [`${K}video`, 'kind="captions"', 'label="中文"', "文字稿"]);
  eq(
    [/autoPlay|autoplay/.test(aHtml + vHtml), mm({ kind: "video", width: 900, height: 1600 }).includes("--kulo-media-width:225px")],
    [false, true],
  );
  const [pa1, pa2] = [vi.fn(), vi.fn()];
  const [p1, p2] = [{ paused: false, pause: pa1 }, { paused: false, pause: pa2 }] as unknown as HTMLMediaElement[];
  const [r1, r2] = [reg(p1), reg(p2)];
  pause(p1);
  eq([nc(pa1), nc(pa2)], [0, 1]);
  pause();
  r1();
  pause(p2);
  eq([nc(pa1), nc(pa2)], [2, 2]);
  r2();
});
