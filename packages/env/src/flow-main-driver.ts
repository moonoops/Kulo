import type { BrowserResult } from "@kulo/protocol";
import type { FlowBrowserDriver, FlowJobState, FlowSubmitInput } from "./browser.js";
import { FLOW_ID_RE, parseHttpsUrl } from "./computer-browser-host.js";
import { flowProject, MainChromeFlowSession, UUID_PATTERN } from "./main-chrome.js";

export type FlowNativeQuote = NonNullable<BrowserResult["quote"]>;
export interface FlowNativeConfirmation {
  ownerJobId?: string; text: string; context: string; approveIndex: number;
  checked: boolean; disabled: boolean; alwaysApproved?: boolean; rejected?: boolean; rejectDisabled?: boolean;
}
export interface FlowMainPageState {
  url: string; promptCount: number; promptEnabled: boolean; promptValue: string;
  alwaysConfirm: boolean; requestMarkers: string[]; confirmations: FlowNativeConfirmation[];
  media: Array<{ url: string; ownerJobId?: string; durationSeconds?: number }>;
}
export type FlowMainSession = Pick<MainChromeFlowSession, "open" | "check" | "run" | "evaluate" | "close" | "runProjectNavigation" | "navigateProject" | "download">;

const EDITOR_SUFFIX = new RegExp(`/edit/${UUID_PATTERN}/?$`, "i");
const MEDIA_PATH = new RegExp(`^/image/${UUID_PATTERN}/?$`, "i");
const DEFAULT_MODELS = new Set(["", "auto", "flow", "default", "flowdefault", "flow网页默认"]);
const normModel = (v: string) => v.toLowerCase().replace(/[\s-]+/g, "");
const isDefaultModel = (v?: string) => DEFAULT_MODELS.has(normModel(v ?? ""));
const isApproved = (c: FlowNativeConfirmation) => Boolean((c.checked || c.alwaysApproved) && c.disabled);
const canonicalMedia = (v: string) => { const u = parseHttpsUrl(v); return u && u.hostname === "flow-content.google" && MEDIA_PATH.test(u.pathname) ? u.origin + u.pathname : undefined; };
export const flowProjectUrl = (v: string) => { const p = flowProject(v); return p && !EDITOR_SUFFIX.test(new URL(p.url).pathname) ? p.url : undefined; };

export function parseFlowNativeQuote(text: string): FlowNativeQuote | undefined {
  const q = [...text.matchAll(/要消耗\s*(\d+)\s*个点数\s*[，,]\s*开始生成这\s*(\d+)\s*个视频吗\s*[？?]/g)];
  if (q.length !== 1) return undefined;
  const credits = Number(q[0]![1]), outputs = Number(q[0]![2]);
  return Number.isSafeInteger(credits) && credits >= 0 && Number.isSafeInteger(outputs) && outputs >= 1 ? { credits, outputs } : undefined;
}

const DOM_BASE = String.raw`
  const D = document, q = (s, r = D) => [...r.querySelectorAll(s)], ga = (n, k) => n.getAttribute(k);
  const loc = () => location.origin + location.pathname, scope = loc();
  const S_PERM = 'flow-permission-message', S_OPT = 'flow-a2ui-video-option';
  const S_LIB = 'div[role="group"][aria-label="媒体选项库"]', S_PROMPT = '您希望创作什么？';
  const S_BTN = 'div.video-container.clickable[role="button"][aria-label="在编辑器中打开视频"]';
  const S_ALWAYS = '始终 智能体将在生成媒体内容之前征求确认。';
  const vis = (n) => n instanceof Element && getComputedStyle(n).display !== 'none'
    && getComputedStyle(n).visibility !== 'hidden' && n.getClientRects().length > 0;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const txt = (n) => norm(n?.innerText || n?.textContent);
  const nm = (n) => (ga(n, 'aria-label')
    || (ga(n, 'aria-labelledby') || '').split(/\s+/).filter(Boolean).map((i) => txt(D.getElementById(i))).join(' ')
    || [...(n.labels || [])].map(txt).join(' ') || txt(n)).trim();
  const chk = (n) => Boolean(n && (n.checked === true || ga(n, 'aria-checked') === 'true'
    || ga(n, 'aria-pressed') === 'true' || ga(n, 'data-state') === 'checked'));
  const dis = (n) => Boolean(n && (n.disabled === true || ga(n, 'aria-disabled') === 'true'));
  const en = (n) => Boolean(n && n.isConnected && !dis(n)), okC = (c) => (c.checked || c.alwaysApproved) && c.disabled;
  const SEL = {
    button: 'button,[role="button"],input[type="button"],input[type="submit"]',
    radio: '[role="radio"],input[type="radio"]', heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
    textbox: 'textarea,input,[role="textbox"],[contenteditable="true"]', menuitem: '[role="menuitem"]',
  };
  const role = (k, label) => q(SEL[k]).filter((n) => vis(n) && nm(n) === label), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (pred, ms = 5000) => {
    for (const end = Date.now() + ms; ;) { if (loc() !== scope) return false; if (pred()) return true; if (Date.now() >= end) return false; await sleep(50); }
  };
  const click = (n) => {
    if (loc() !== scope || !vis(n) || !en(n)) return false;
    const r = n.getBoundingClientRect(), x = Math.max(0, r.left), y = Math.max(0, r.top);
    if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
    const hit = D.elementFromPoint(x + Math.min(r.width, innerWidth - x) / 2, y + Math.min(r.height, innerHeight - y) / 2);
    return (hit === n || n.contains(hit)) && (n.click(), true);
  };
  const marks = (v) => [...v.matchAll(/\[Kulo job:([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\]/g)].map((m) => m[1]);
  const own = (n) => {
    const row = n.closest('div.agent-row.message-row'), prev = row?.previousElementSibling, ids = [...new Set(marks(txt(prev)))];
    return row?.parentElement?.matches('div.messages-list') && prev?.matches('div.message-row.user-row') && ids.length === 1 ? ids[0] : undefined;
  };
  const mediaOpts = () => q(S_OPT).filter((o) => vis(o) && o.parentElement?.matches(S_LIB)
    && o.parentElement.parentElement?.matches('flow-a2ui-multiple-choice')).flatMap((opt) => {
    const btns = q(S_BTN, opt), imgs = q('img.video-thumbnail', opt);
    if (btns.length !== 1 || imgs.length !== 1) return [];
    try {
      const u = new URL(imgs[0].src, location.href);
      return u.protocol === 'https:' && u.hostname === 'flow-content.google' && !u.username && !u.password
        && (!u.port || u.port === '443') && /^\/image\/${UUID_PATTERN}\/?$/i.test(u.pathname)
        ? [{ url: u.origin + u.pathname, ownerJobId: own(opt), btn: btns[0] }] : [];
    } catch { return []; }
  });
  const readPage = () => {
    const approvals = role('radio', '批准'), confirmations = [];
    for (const card of q(S_PERM).filter(vis)) {
      const titles = q('p.title', card), groups = q('div[role="radiogroup"][aria-label="权限选项"]', card);
      if (titles.length !== 1 || groups.length !== 1) continue;
      const ch = q(SEL.radio, groups[0]).filter(vis), lb = ch.map(nm);
      if (ch.length !== 3 || lb.filter((v) => v === '批准').length !== 1 || !lb.includes('在项目中一律批准') || !lb.includes('拒绝')) continue;
      const [ap, al, rj] = ['批准', '在项目中一律批准', '拒绝'].map((l) => ch[lb.indexOf(l)]), idx = approvals.indexOf(ap);
      if (idx >= 0) confirmations.push({
        ownerJobId: own(card), text: txt(titles[0]), context: txt(card), approveIndex: idx,
        checked: chk(ap), disabled: dis(ap), alwaysApproved: chk(al), rejected: chk(rj), rejectDisabled: dis(rj),
      });
    }
    const fields = role('textbox', S_PROMPT), field = fields.length === 1 ? fields[0] : undefined;
    return {
      url: scope, promptCount: fields.length,
      promptEnabled: Boolean(field && !dis(field) && (field.matches('input,textarea') || field.isContentEditable)),
      promptValue: field?.value ?? field?.innerText ?? field?.textContent ?? '', alwaysConfirm: role('radio', S_ALWAYS).some(chk),
      requestMarkers: q('div.messages-list > div.message-row.user-row').filter(vis).flatMap((n) => marks(txt(n))),
      confirmations, media: mediaOpts().map(({ url, ownerJobId }) => ({ url, ownerJobId })),
    };
  };
  const ownedCard = (cur, url, id) => {
    const cards = cur.confirmations.filter((c) => c.ownerJobId === id);
    return cur.url === url && cards.length === 1 && cur.requestMarkers.filter((i) => i === id).length === 1 ? cards[0] : undefined;
  };
  const pick = async (cur, label, c, id) => {
    const ch = role('radio', label), n = ch[c.approveIndex], perm = n?.closest(S_PERM);
    if (ch.length !== cur.confirmations.length || !n || own(n) !== id || txt(perm?.querySelector('p.title')) !== c.text
      || txt(perm) !== c.context || chk(n) || !click(n)) return [false, false];
    return [true, await wait(() => chk(n) && !en(n))];
  };
  const keepConfirm = async () => {
    const s = role('button', '设置');
    if (s.length !== 1 || !click(s[0]) || !await wait(() => role('heading', '智能体设置').length === 1)) return false;
    const always = role('radio', S_ALWAYS), save = role('button', '保存'), never = role('radio', '永不 智能体将自动生成媒体内容并消耗点数。');
    return always.length === 1 && never.length === 1 && save.length === 1
      && (chk(always[0]) || click(always[0])) && (await wait(() => chk(always[0]) && !chk(never[0]))) && click(save[0]);
  };
`;

const flowScript = (tag: string, body: string) => `async (input) => { /* kulo-flow:${tag} */\n${DOM_BASE}\n${body}\n}`;
const READ_PAGE = `() => {\n${DOM_BASE}\nreturn readPage();\n}`;
const KEEP_CONFIRMATION = flowScript("settings", "return keepConfirm();");
const WAIT_CONFIRMATION = flowScript("wait", "return wait(() => readPage().confirmations.some((c) => c.ownerJobId === input.jobId), 30000);");
const REJECT_ONCE = flowScript("reject", String.raw`
  const cur = readPage(), c = ownedCard(cur, input.url, input.jobId); if (!c) return { rejected: false };
  if (okC(c)) return { rejected: false, accepted: true };
  if (c.rejected && c.rejectDisabled) return { rejected: true };
  if (c.disabled || c.rejectDisabled || c.checked || c.alwaysApproved || c.rejected) return { rejected: false };
  return { rejected: (await pick(cur, '拒绝', c, input.jobId))[1] };
`);
const SEND_REQUEST = flowScript("send", String.raw`
  const ok = (s) => s.url === input.url && s.promptCount === 1 && s.promptEnabled
    && !s.requestMarkers.includes(input.jobId) && !s.confirmations.some((c) => !c.disabled);
  const cur = readPage(), prompts = role('textbox', S_PROMPT), sends = role('button', '开始生成');
  if (!ok(cur) || cur.promptValue.trim() || prompts.length !== 1 || sends.length !== 1 || !await keepConfirm()) return { sent: false };
  const p = prompts[0]; if (!en(p) || loc() !== scope) return { sent: false };
  p.focus();
  if (p instanceof HTMLInputElement || p instanceof HTMLTextAreaElement) {
    const proto = p instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(p, input.prompt);
    p.dispatchEvent(new Event('input', { bubbles: true })); p.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (p.isContentEditable) {
    const sel = getSelection(), rng = D.createRange(); rng.selectNodeContents(p); sel.removeAllRanges(); sel.addRange(rng);
    if (!D.execCommand('insertText', false, input.prompt)) return { sent: false };
  } else return { sent: false };
  const f = readPage();
  return { sent: ok(f) && norm(f.promptValue) === norm(input.prompt) && click(sends[0]) };
`);
const APPROVE_ONCE = flowScript("approve", String.raw`
  const cur = readPage(), c = ownedCard(cur, input.url, input.jobId);
  if (!c || c.text !== input.text || c.context !== input.context || c.approveIndex !== input.approveIndex || c.disabled || c.checked) return { clicked: false };
  const [clicked, confirmed] = await pick(cur, '批准', c, input.jobId);
  return clicked ? { clicked: true, confirmed } : { clicked: false };
`);
const OPEN_OWNED_EDITOR = flowScript("editor", String.raw`
  const cur = readPage(), c = ownedCard(cur, input.projectUrl, input.jobId);
  if (!c || !okC(c)) return { opened: false };
  const m = mediaOpts().filter((e) => e.ownerJobId === input.jobId && e.url === input.mediaUrl && vis(e.btn));
  if (m.length !== 1 || !click(m[0].btn)) return { opened: false };
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(50)) {
    const u = loc();
    if (u.startsWith(input.projectUrl + '/edit/') && /^${UUID_PATTERN}\/?$/i.test(u.slice(input.projectUrl.length + 6))) return { opened: true };
    if (u !== input.projectUrl) return { opened: false };
  }
  return { opened: false };
`);
const DOWNLOAD_ORIGINAL = flowScript("download", String.raw`
  const dl = role('button', '下载媒体内容'), L = '720p 原始尺寸', fail = (m) => { throw new Error(m); };
  if (dl.length !== 1 || !click(dl[0])) fail('Flow download unavailable');
  if (!await wait(() => role('menuitem', L).length === 1)) fail('Flow original unavailable');
  const orig = role('menuitem', L)[0];
  if (txt(orig) !== L || /点数|高清重塑|4K/i.test(txt(orig))) fail('Flow download not free');
  const sources = [], aClick = HTMLAnchorElement.prototype.click;
  const cap = function (...a) { if (this.href) sources.push(this.href); return Reflect.apply(aClick, this, a); };
  HTMLAnchorElement.prototype.click = cap;
  try { if (!click(orig)) fail('Flow original unavailable'); }
  finally { if (HTMLAnchorElement.prototype.click === cap) HTMLAnchorElement.prototype.click = aClick; }
  const u = [...new Set(sources)];
  return { delivered: true, ...(u.length === 1 ? { source: u[0] } : {}) };
`);

const review = (job?: FlowJobState, message = "请核对原任务；未重新生成。"): BrowserResult =>
  ({ status: "needs_review", profileRef: job?.profileRef ?? "", ...(job ? { jobId: job.id, remoteUrl: job.remoteUrl } : {}), message });
const jobRes = (job: FlowJobState, remoteUrl: string, extra?: Partial<BrowserResult>): BrowserResult =>
  ({ status: "running", profileRef: job.profileRef, jobId: job.id, remoteUrl, submitted: true, ...extra });
const sameQuote = (a: FlowNativeQuote, b: FlowNativeQuote) =>
  a.credits === b.credits && a.outputs === b.outputs && a.durationSeconds === b.durationSeconds && normModel(a.modelId ?? "") === normModel(b.modelId ?? "");
const quoteMatches = (q: FlowNativeQuote, input: FlowSubmitInput) =>
  q.outputs === 1 && (input.durationSeconds === undefined || q.durationSeconds === input.durationSeconds)
  && (isDefaultModel(input.modelId) || (q.modelId !== undefined && normModel(q.modelId) === normModel(input.modelId!)));

/** Fixed Flow Agent actions over the user-authorized main Chrome tab. */
export class MainChromeFlowDriver implements FlowBrowserDriver {
  constructor(readonly session: FlowMainSession) {}
  static async open(rootDir: string): Promise<MainChromeFlowDriver> { return new MainChromeFlowDriver(new MainChromeFlowSession({ rootDir })); }
  async open(): Promise<BrowserResult> { await this.session.open(); return this.check(); }
  #read(id: number): Promise<FlowMainPageState> { return this.session.evaluate<FlowMainPageState>(id, READ_PAGE); }
  async #waitRead(id: number, jobId: string): Promise<FlowMainPageState> { await this.session.run(id, WAIT_CONFIRMATION, { jobId }); return this.#read(id); }

  async #withPage<R extends BrowserResult>(
    job: FlowJobState | undefined, fn: (id: number, state: FlowMainPageState) => Promise<R> | R,
  ): Promise<R | BrowserResult> {
    const conn = await this.session.check();
    if (conn.status !== "ready") {
      return { status: conn.status === "needs_connection" ? "needs_login" : "needs_review", profileRef: job?.profileRef ?? "", jobId: job?.id, message: conn.message };
    }
    const exp = job?.remoteUrl ? flowProjectUrl(job.remoteUrl) : undefined;
    if (job?.remoteUrl && !exp) return review(job);
    const projects = conn.tabs.filter((t) => flowProject(t.url)?.root && (!exp || flowProject(t.url)?.root === exp));
    if (projects.length !== 1) return review(job, "请授权唯一的 Flow 项目。");
    const tab = projects[0]!;
    if (!flowProjectUrl(tab.url)) {
      if (!exp) return review(job, "请打开 Flow 智能体对话。");
      if ((await this.session.navigateProject(tab.id, exp)).url !== exp) return review(job);
    }
    const state = await this.#read(tab.id);
    return flowProjectUrl(state.url) === (exp ?? flowProjectUrl(tab.url)) ? fn(tab.id, state) : review(job);
  }

  #ownedCard(s: FlowMainPageState, id: string): FlowNativeConfirmation | undefined {
    const cards = s.confirmations.filter((c) => c.ownerJobId === id);
    return cards.length === 1 && s.requestMarkers.filter((m) => m === id).length === 1 ? cards[0] : undefined;
  }
  #confirmation(s: FlowMainPageState, input: FlowSubmitInput) {
    const card = this.#ownedCard(s, input.job.id), quote = card ? parseFlowNativeQuote(card.text) : undefined;
    return card && quote && quoteMatches(quote, input) ? { card, quote } : undefined;
  }
  #accepted(s: FlowMainPageState, job: FlowJobState): BrowserResult | undefined {
    const card = this.#ownedCard(s, job.id), quote = card && isApproved(card) ? parseFlowNativeQuote(card.text) : undefined;
    return quote?.outputs === 1 ? jobRes(job, s.url, { prepared: true, quote }) : undefined;
  }

  check(): Promise<BrowserResult> {
    return this.#withPage(undefined, (_id, st) => st.promptCount === 1 && st.promptEnabled
      ? { status: "ready", profileRef: "", remoteUrl: st.url } : review(undefined, "请打开含 Flow 输入框的项目。"));
  }

  async prepare(input: FlowSubmitInput, onPrep: (pageUrl: string, baselineUrls: string[]) => void): Promise<BrowserResult> {
    const { job } = input;
    if (job.status === "stopped" || !FLOW_ID_RE.test(job.id) || !input.prompt.trim() || input.prompt.length > 32_000) return review(job);
    const unsup = input.referencePaths.length ? "参考素材上传需人工核对。"
      : !isDefaultModel(input.modelId) || input.durationSeconds !== undefined ? "当前仅支持默认模型且不指定时长。" : undefined;
    if (job.preparedAt === undefined && unsup) return review(job, unsup);
    return this.#withPage(job, async (id, st) => {
      if (job.preparedAt !== undefined) {
        if (!job.remoteUrl) return review(job);
        const acc = this.#accepted(st, job); if (acc) return acc;
      }
      if (unsup) return review(job, unsup);
      if (job.preparedAt === undefined) {
        if (st.promptCount !== 1 || !st.promptEnabled || st.promptValue.trim() || st.confirmations.some((c) => !c.disabled) || st.requestMarkers.includes(job.id)) {
          return review(job, "请清空草稿并处理原确认卡。");
        }
        onPrep(st.url, [...new Set(st.media.map((e) => canonicalMedia(e.url)).filter((v): v is string => Boolean(v)))]);
        const prompt = `[Kulo job:${job.id}]\n请仅为本任务生成 1 个视频。请始终先确认并保留此任务标记，等待单次批准，不要自动批准。\n创作要求：${input.prompt.trim()}`;
        const sent = await this.session.run<{ sent: boolean }>(id, SEND_REQUEST, { url: st.url, jobId: job.id, prompt });
        if (sent?.sent !== true) return sent?.sent === false ? { ...review(job), preparationSent: false } : review(job);
        st = await this.#waitRead(id, job.id);
      } else if (st.requestMarkers.includes(job.id) && !st.confirmations.some((c) => c.ownerJobId === job.id)) {
        st = await this.#waitRead(id, job.id);
      }
      const acc = this.#accepted(st, job); if (acc) return acc;
      const found = this.#confirmation(st, input);
      return found && !found.card.checked && !found.card.disabled
        ? jobRes(job, st.url, { status: "ready", prepared: true, quote: found.quote, submitted: false }) : review(job);
    });
  }

  async submit(input: FlowSubmitInput, onSub: (pageUrl: string, baselineUrls: string[]) => void): Promise<BrowserResult> {
    const { job } = input;
    if (job.status === "stopped" || job.preparedAt === undefined || !job.remoteUrl || !job.quote) return review(job, "请先核对费用确认卡。");
    return this.#withPage(job, async (id, st) => {
      const checkCard = (prev?: FlowNativeConfirmation) => {
        const f = this.#confirmation(st, input);
        if (!f || !sameQuote(job.quote!, f.quote) || (prev && (f.card.text !== prev.text || f.card.context !== prev.context))) return review(job);
        if (f.card.checked && f.card.disabled) return jobRes(job, st.url);
        if ((!prev && (job.submittedAt !== undefined || input.referencePaths.length)) || f.card.checked || f.card.disabled) return review(job);
        return f.card;
      };
      const first = checkCard(); if ("status" in first) return first;
      if (!(await this.session.run<boolean>(id, KEEP_CONFIRMATION))) return review(job, "请保持“始终”先确认。");
      st = await this.#read(id);
      const fin = checkCard(first); if ("status" in fin) return fin;
      onSub(st.url, job.baselineUrls);
      const out = await this.session.run<{ clicked: boolean; confirmed?: boolean }>(id, APPROVE_ONCE, { jobId: job.id, url: st.url, ...fin });
      return out.clicked && out.confirmed ? jobRes(job, st.url) : review(job, "原确认卡已变化；未再次批准。");
    });
  }

  poll(job: FlowJobState): Promise<BrowserResult & { mediaUrl?: string }> {
    if (!job.remoteUrl) return Promise.resolve(review(job));
    return this.#withPage(job, (_id, st) => {
      const cards = job.submittedAt !== undefined && st.requestMarkers.includes(job.id)
        ? st.confirmations.filter((c) => c.ownerJobId === job.id) : [];
      if (cards.length !== 1 || !isApproved(cards[0]!)) return review(job);
      const unique = [...new Set(st.media
        .map((e) => (e.ownerJobId === job.id ? canonicalMedia(e.url) : undefined))
        .filter((u): u is string => Boolean(u && !job.baselineUrls.includes(u))))];
      if (unique.length > 1) return review(job, "出现多个产物；未重新生成。");
      return unique.length === 1 ? { ...jobRes(job, st.url, { status: "completed" }), mediaUrl: unique[0] } : jobRes(job, st.url);
    });
  }

  stop(job: FlowJobState): Promise<BrowserResult> {
    return this.#withPage(job, async (id, st) => {
      const c = this.#ownedCard(st, job.id);
      if (!c) return review(job, "尚无可核对确认卡。");
      if (isApproved(c)) return jobRes(job, st.url);
      const stopped = () => jobRes(job, st.url, { status: "stopped", submitted: false });
      if (c.rejected && c.rejectDisabled) return stopped();
      if (job.submittedAt !== undefined || c.disabled || c.rejectDisabled || c.checked || c.alwaysApproved || c.rejected) return review(job);
      const res = await this.session.run<{ rejected: boolean; accepted?: boolean }>(id, REJECT_ONCE, { jobId: job.id, url: st.url });
      return res.accepted ? jobRes(job, st.url) : res.rejected ? stopped() : review(job, "尚未确认拒绝。");
    });
  }

  async download(job: FlowJobState, dest: string): Promise<{ name: string; mimeType: string; size: number } | null> {
    const media = job.mediaUrl ? canonicalMedia(job.mediaUrl) : undefined;
    if (!media || !job.remoteUrl) return null;
    const sel = await this.poll(job);
    if (sel.status !== "completed" || !sel.mediaUrl || canonicalMedia(sel.mediaUrl) !== media) return null;
    const conn = await this.session.check(), tabs = conn.tabs.filter((t) => flowProjectUrl(t.url) === job.remoteUrl);
    if (conn.status !== "ready" || tabs.length !== 1) return null;
    const nav = await this.session.runProjectNavigation<{ opened: boolean }>(
      tabs[0]!.id, job.remoteUrl, OPEN_OWNED_EDITOR, { jobId: job.id, projectUrl: job.remoteUrl, mediaUrl: sel.mediaUrl },
    );
    if (!nav.value.opened || flowProject(nav.url)?.root !== job.remoteUrl || !EDITOR_SUFFIX.test(new URL(nav.url).pathname)) return null;
    const res = await this.session.download(tabs[0]!.id, DOWNLOAD_ORIGINAL, dest);
    return res.status === "completed" ? { ...res.file, name: `flow-${job.id}.mp4` } : null;
  }

  async close(): Promise<void> { await this.session.close(); }
}
