import { Component, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import { createStateStore } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/react";
import { Button, Card, Chip, Disclosure, Form, Spinner } from "@heroui/react";
import { getUiSpecFields, redactSensitiveText, UiActionInputSchema, UiCardSnapshotSchema, UiValuesSchema, validateUiActionValues } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { cardValueSummary } from "./card-value-summary";
import { CardRuntimeContext, WRAP_TEXT, kuloUiRegistry, type CardCodeProps, type CardMediaProps } from "./catalog";
import "./genui.css";

type Snap = P.UiCardSnapshot;
export type CardValues = P.UiActionInput["values"];
export type CardDraft = { baseRevision: number; values: CardValues; dirty: boolean; expanded: boolean; pending?: P.UiActionInput };
export type DraftStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
export type DraftReadResult = { draft: CardDraft; storageError?: string };
const drafts = new Map<string, CardDraft>();
const SENSITIVE_RE = /^(?:password|passwd|pwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|private[_-]?key|密码|口令|私钥|密钥)$/i;
const BAD_DRAFT = "本地草稿无法读取";
const COL = "flex flex-col gap-2";
const S = JSON.stringify;
const O = Object;
const clone = structuredClone;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const dk = (id: string) => `kulo:ui-card-draft:v1:${id}`;
const isTerm = (s: Snap["status"]) => s !== "ready" && s !== "failed";
const getStorage = () => { try { return typeof window < "u" ? localStorage : undefined; } catch { return undefined; } };

export function cardInitialValues(card: Snap): CardValues {
  const raw = card.spec.state?.values;
  const defs: CardValues = {};
  for (const { type: ty, props: p } of O.values(card.spec.elements)) {
    const f = p.field;
    if (typeof f !== "string") continue;
    if (ty === "Switch" || ty === "Checkbox") defs[f] = false;
    else if (ty === "Slider") defs[f] = typeof p.min === "number" ? p.min : 0;
    else if (ty === "Choice" && p.multiple) defs[f] = [];
  }
  return clone({ ...defs, ...(isObj(raw) ? (raw as CardValues) : {}), ...card.committedState });
}
export const createCardDraft = (card: Snap): CardDraft => ({
  baseRevision: card.revision, values: cardInitialValues(card), dirty: false, expanded: !isTerm(card.status),
});
function persistable(d: CardDraft) {
  const mask = (vs: CardValues): CardValues => O.fromEntries(O.entries(vs).map(([k, v]) => {
    const f = (s: string) => (SENSITIVE_RE.test(k) && s ? "[已隐藏]" : redactSensitiveText(s));
    return [k, typeof v === "string" ? f(v) : Array.isArray(v) ? v.map(f) : v];
  }));
  const values = mask(d.values);
  const sensitive = S(values) !== S(d.values) || !!(d.pending && S(mask(d.pending.values)) !== S(d.pending.values));
  const { pending, ...base } = d;
  return { draft: { ...base, values, ...(!sensitive && pending ? { pending } : {}) } as CardDraft, sensitive };
}
export function readCardDraft(card: Snap, storage?: DraftStorage): DraftReadResult {
  const c = drafts.get(card.cardId);
  if (c) return { draft: reconcileCardDraft(clone(c), card) };
  const draft = createCardDraft(card);
  const bad = { draft, storageError: BAD_DRAFT };
  const key = dk(card.cardId);
  try {
    const raw = storage?.getItem(key);
    if (!raw) return { draft };
    const d = JSON.parse(raw) as Partial<CardDraft> | null;
    const ok = isObj(d) && Number.isSafeInteger(d.baseRevision) && d.baseRevision! >= 0
      && typeof d.dirty === "boolean" && typeof d.expanded === "boolean" && UiValuesSchema.safeParse(d.values).success
      && (!d.pending || (UiActionInputSchema.safeParse(d.pending).success && d.pending.cardId === card.cardId));
    if (!ok) return bad;
    const safe = persistable(d as CardDraft);
    if (safe.sensitive) storage!.setItem(key, S(safe.draft));
    return { draft: reconcileCardDraft(safe.draft, card), ...(safe.sensitive && { storageError: "敏感输入已从本地草稿隐藏，请重新填写" }) };
  } catch { return bad; }
}
export function writeCardDraft(cardId: string, draft: CardDraft, storage?: DraftStorage) {
  drafts.set(cardId, clone(draft));
  if (!storage) return;
  try {
    const safe = persistable(draft);
    storage.setItem(dk(cardId), S(safe.draft));
    return safe.sensitive ? "敏感输入仅保留在当前窗口" : undefined;
  } catch { return "草稿暂存于当前窗口"; }
}
export function reconcileCardDraft(d: CardDraft, card: Snap): CardDraft {
  if (!d.dirty && !d.pending) return { ...createCardDraft(card), expanded: card.status === "ready" ? d.expanded : false };
  if (!isTerm(card.status)) return d;
  const c = d.dirty ? null : cardInitialValues(card);
  const dirty = !c || O.keys(d.values).length !== O.keys(c).length || O.entries(d.values).some(([k, v]) => !(k in c) || S(v) !== S(c[k]));
  return { ...d, pending: undefined, expanded: false, dirty };
}
export const hasDraftConflict = (draft: CardDraft, card: Snap) => draft.dirty && draft.baseRevision !== card.revision;
export function isDefiniteActionRejection(error: unknown) {
  const { status: s, code: c } = (isObj(error) ? error : {}) as { status?: unknown; code?: unknown };
  return (typeof s === "number" && s >= 400 && s < 500 && s !== 408 && s !== 429) || c === "revision_conflict" || c === "invalid_action" || c === "validation_error";
}
export interface GeneratedCardProps {
  card: Snap; onAction: (input: P.UiActionInput) => Promise<P.UiActionReceipt>;
  isConnected?: boolean; historyOnly?: boolean; animateEntry?: boolean; fallbackText?: string;
  onAdjust?: (card: Snap, values: P.UiValues) => void;
  renderMedia?: (props: CardMediaProps) => ReactNode; renderCode?: (props: CardCodeProps) => ReactNode;
}
const Fallback = ({ text }: { text: string }) => <p className={`${WRAP_TEXT} text-sm text-muted`} role="status">{text}</p>;
class CardRenderBoundary extends Component<{ children: ReactNode; revision: number; fallback: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  componentDidCatch(e: Error, i: ErrorInfo) { console.error("Generated card could not render", e, i.componentStack); }
  componentDidUpdate(p: { revision: number }) { if (this.state.failed && p.revision !== this.props.revision) this.setState({ failed: false }); }
  render() { return this.state.failed ? <Fallback text={this.props.fallback} /> : this.props.children; }
}
const StatusRow = (p: { text: string; act: string; onPress: () => void; disabled?: boolean }) => (
  <div className="flex flex-wrap items-center gap-2">
    <p role="status" className="text-xs text-muted">{p.text}</p>
    <Button size="sm" variant="secondary" onPress={p.onPress} isDisabled={p.disabled}>{p.act}</Button>
  </div>
);

type SessionSt = { d: CardDraft; b: boolean; e?: string; fe: Record<string, string>; se?: string; r?: P.UiActionReceipt; sub?: P.UiValues };
function CardSession({ card, onAction, historyOnly, isConnected: online = true, animateEntry, fallbackText: fb, onAdjust, renderMedia, renderCode }: GeneratedCardProps) {
  const { t } = useI18n();
  const { cardId, revision: rev, title, spec, actions, status } = card;
  // Keep the Hub-issued rollback decision available after disabling Evolver.
  // The Hub verifies the action, revision and authority independently.
  const rollback = cardId.startsWith("uic_service_") && actions.length === 1 && actions[0]?.label === "回退";
  const readOnly = !!historyOnly && !rollback;
  const [st, setSt] = useState<SessionSt>(() => {
    const { draft: d, storageError: se } = readCardDraft(card, getStorage());
    return { d, b: false, fe: {}, se };
  });
  const { d, b: busy, r } = st;
  const [store] = useState(() => createStateStore({ values: d.values }));
  const values = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot).values as P.UiValues;
  const meta = useRef({ d, b: false, f: false, en: !!animateEntry, sn: `${rev}:${status}` });
  const m = meta.current;
  m.d = d;
  const ref = useRef<HTMLDivElement>(null);
  const cur = r && r.revision >= rev
    ? (r.card ?? { ...card, status: r.status, revision: r.revision, committedState: r.status === "submitted" ? (st.sub ?? card.committedState) : card.committedState })
    : card;
  const done = isTerm(cur.status);
  const conf = !done && hasDraftConflict(d, cur);
  const unc = !!d.pending && !busy && !done;
  const locked = readOnly || done || conf || !!d.pending;
  const patch = (u: Partial<SessionSt>) => setSt((s) => ({ ...s, ...u }));
  const apply = (next: CardDraft, u?: Partial<SessionSt>) => {
    m.d = next;
    store.set("/values", next.values);
    setSt((s) => ({ ...s, ...u, d: next }));
  };
  const refocus = (after = false) => {
    const el = typeof document < "u" ? ref.current : null;
    const ae = el && document.activeElement;
    if (el && (el.querySelector("form")?.contains(ae) || (after && m.f && (ae === document.body || ae === document.documentElement || el.contains(ae))))) {
      el.querySelector<HTMLButtonElement>("button[data-card-toggle]")?.focus({ preventScroll: true });
    }
    if (after) m.f = false;
  };
  const save = (x: CardDraft) => writeCardDraft(cardId, x, getStorage());
  const pick = (fs?: readonly { name: string }[]) => O.fromEntries(O.entries(m.d.values).filter(([k]) => fs?.some((f) => f.name === k)));
  const unconf = t("提交状态待核实", "Submission status unconfirmed");
  useEffect(() => {
    const k = `${rev}:${status}`;
    if (m.sn === k) return;
    m.sn = k;
    const next = reconcileCardDraft(m.d, card);
    const fin = isTerm(status);
    if (!next.expanded) refocus(fin);
    apply(next, { fe: {}, ...(fin && { e: undefined }) });
  }, [card]);
  useEffect(() => {
    const se = save(d);
    if (se) patch({ se });
  }, [cardId, d]);
  const send = async (input: P.UiActionInput) => {
    if (readOnly || !online || m.b) return;
    m.f = typeof document < "u" && !!ref.current?.contains(document.activeElement);
    m.b = true;
    const pd = { ...m.d, pending: input };
    const se = save(pd);
    apply(pd, { b: true, e: undefined, ...(se && { se }) });
    try {
      const res = await onAction(input);
      if (res.commandId !== input.commandId || res.cardId !== cardId) throw new Error(t("提交回执不匹配，请核实状态", "Submission receipt mismatch. Please verify the status."));
      const rs = res.status;
      const fin = isTerm(rs);
      const sub = rs === "submitted";
      fin ? refocus(true) : (m.f = false);
      const e = rs === "failed" ? (res.card?.error || t("提交失败，输入已保留", "Submission failed. Your input has been kept.")) : undefined;
      apply({ ...m.d, pending: undefined, baseRevision: res.revision, dirty: sub ? false : m.d.dirty, expanded: !fin }, { r: res, e, ...(sub && { sub: input.values }) });
    } catch (err) {
      const e = err instanceof Error ? err.message : unconf;
      if (isDefiniteActionRejection(err)) {
        m.f = false;
        apply({ ...m.d, pending: undefined }, { e });
      } else patch({ e });
    } finally {
      m.b = false;
      patch({ b: false });
    }
  };
  const act = (aid: string) => {
    if (locked || !online || m.b) return;
    const a = cur.actions.find((x) => x.id === aid);
    if (!a) return;
    const res = validateUiActionValues(a, pick(a.fields));
    if (!res.success) return m.d.expanded ? patch({ fe: res.errors }) : apply({ ...m.d, expanded: true }, { fe: res.errors });
    patch({ fe: {} });
    void send({ cardId: cur.cardId, revision: cur.revision, actionId: aid, values: res.data, commandId: generateClientId("ui") });
  };
  const change = (f: string, v: P.UiValue) => {
    if (locked) return;
    const next = { ...m.d, values: { ...m.d.values, [f]: v }, dirty: true };
    m.d = next;
    store.set(`/values/${f}`, v);
    setSt((s) => {
      const { [f]: _, ...fe } = s.fe;
      return { ...s, d: next, e: undefined, fe: f in s.fe ? fe : s.fe };
    });
  };
  const adopt = () => apply({ ...m.d, baseRevision: rev, values: { ...cardInitialValues(card), ...pick(fields) } }, { r: undefined, e: undefined });
  const fields = getUiSpecFields(spec);
  const els = O.values(spec.elements);
  const ro = !actions.length && !fields.length;
  const fActs = actions.filter((a) => !els.some((e) => e.type === "Button" && String(e.props.actionId) === a.id));
  const submitId = actions.find((a) => a.kind === "submit")?.id;
  const hasPick = els.some((e) => e.type === "Choice" || (e.type === "Table" && typeof e.props.field === "string"));
  const badge = readOnly && !done ? t("只读", "Read-only") : unc ? t("待核实", "Unconfirmed") : busy ? t("提交中", "Submitting") : ({
    ready: !cur.actions.length ? t("预览", "Preview") : hasPick ? t("待选择", "Choose an option") : t("待提交", "Ready to submit"),
    submitted: t("已提交", "Submitted"), cancelled: t("已取消", "Cancelled"), failed: t("提交失败", "Submission failed"), expired: t("已失效", "Expired"),
  })[cur.status];
  const cLabel = done ? (d.dirty ? t("保留的输入", "Saved input") : t("参数", "Parameters")) : t("卡片内容", "Card content");
  const [eZh, eEn] = d.expanded ? ["收起", "Collapse"] : ["展开", "Expand"];
  const rows = done ? cardValueSummary(cur, cur.committedState) : [];
  const alert = st.e || card.error || st.fe._form;
  const notes = [!online && t("离线 · 输入已保留", "Offline · Input kept"), st.se].filter(Boolean) as string[];
  const rt = { card: cur, values, errors: st.fe, locked, actionDisabled: locked || !online || busy, pendingActionId: busy ? d.pending?.actionId : undefined, change, act, renderMedia, renderCode };
  const onSubmit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    if (submitId) act(submitId);
  };
  const specNode = (
    <CardRuntimeContext value={rt}><JSONUIProvider registry={kuloUiRegistry} store={store}>
      <CardRenderBoundary revision={rev} fallback={fb || t("此卡片暂时无法显示", "This card is temporarily unavailable")}><Renderer spec={spec} registry={kuloUiRegistry} /></CardRenderBoundary>
    </JSONUIProvider></CardRuntimeContext>
  );
  const body = (
    <>
      <Card.Header className="flex flex-row items-center gap-2">
        <Card.Title className="min-w-0 flex-1 text-sm font-semibold break-words">{title}</Card.Title>
        <Chip size="sm" variant="soft" color={cur.status === "failed" ? "danger" : "default"} className="shrink-0">{busy && <Spinner size="sm" />}<Chip.Label>{badge}</Chip.Label></Chip>
        {!ro && (
          <Disclosure.Heading className="m-0 shrink-0">
            <Button slot="trigger" variant="ghost" size="sm" isIconOnly data-card-toggle aria-label={t(`${eZh}${cLabel}：${title}`, `${eEn} ${cLabel}: ${title}`)}><Disclosure.Indicator /></Button>
          </Disclosure.Heading>
        )}
      </Card.Header>
      <Card.Content className="min-w-0 gap-3">
        {done && (
          <div className={COL} aria-live="polite">
            {cur.resultSummary && <p className="whitespace-pre-wrap break-words text-sm">{cur.resultSummary}</p>}
            {rows.length > 0 && (
              <dl className="grid grid-cols-[minmax(80px,1fr)_minmax(0,2fr)] max-[480px]:grid-cols-[minmax(70px,1fr)_minmax(0,2fr)] gap-x-4 gap-y-2 text-sm">
                {rows.map(({ name, label, display }) => <div className="contents" key={name}><dt className="text-muted">{label}</dt><dd className="break-words">{display}</dd></div>)}
              </dl>
            )}
          </div>
        )}
        {ro ? specNode : <Disclosure.Content className="kulo-genui-panel"><Disclosure.Body className="min-w-0"><Form validationBehavior="aria" onSubmit={onSubmit}>{specNode}</Form></Disclosure.Body></Disclosure.Content>}
        {(alert || conf || unc || notes.length > 0) && (
          <div className={`${COL} text-sm`}>
            {alert && <p role="alert" className="text-sm text-danger">{alert}</p>}
            {!readOnly && conf && <StatusRow text={t("卡片已更新，输入已保留", "Card updated. Your input has been kept.")} act={t("采用新版", "Use latest version")} onPress={adopt} disabled={!!d.pending} />}
            {!readOnly && unc && <StatusRow text={unconf} act={t("核实状态", "Verify status")} disabled={!online || busy} onPress={() => void (m.d.pending && send(m.d.pending))} />}
            {notes.map((n, i) => <p key={i} role="status" className="text-xs text-muted">{n}</p>)}
          </div>
        )}
      </Card.Content>
      {!readOnly && ((!done && fActs.length > 0) || (done && onAdjust && fields.length > 0)) && (
        <Card.Footer className="flex flex-wrap items-center gap-2">
          {!done && fActs.map((a) => <Button key={a.id} variant={a.id === submitId ? "primary" : "secondary"} isDisabled={rt.actionDisabled} isPending={busy && d.pending?.actionId === a.id} onPress={() => act(a.id)}>{a.label}</Button>)}
          {done && onAdjust && fields.length > 0 && <Button variant="secondary" size="sm" onPress={() => onAdjust(cur, values)}>{t("以此调整", "Adjust from this")}</Button>}
        </Card.Footer>
      )}
    </>
  );
  return (
    <Card ref={ref} variant="secondary" className="kulo-genui-card" data-wide={els.some((e) => e.type === "Table") || undefined} data-enter={m.en || undefined} aria-label={title}>
      {ro ? body : (
        <Disclosure className="flex min-w-0 flex-col gap-3" isExpanded={d.expanded} onExpandedChange={(expanded) => {
          if (!expanded) refocus();
          apply({ ...m.d, expanded });
        }}>{body}</Disclosure>
      )}
    </Card>
  );
}

export function GeneratedCard(props: GeneratedCardProps) {
  const { t } = useI18n();
  const parsed = useMemo(() => UiCardSnapshotSchema.safeParse(props.card), [props.card]);
  if (parsed.success) return <CardSession key={parsed.data.cardId} {...props} card={parsed.data} />;
  return (
    <Card variant="secondary" className="kulo-genui-card">
      <Card.Header><Card.Title>{typeof props.card?.title === "string" ? props.card.title : t("交互卡片", "Interactive card")}</Card.Title></Card.Header>
      <Card.Content><Fallback text={props.fallbackText || t("此卡片暂不支持显示", "This card cannot be displayed yet")} /></Card.Content>
    </Card>
  );
}
