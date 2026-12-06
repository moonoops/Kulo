import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import { createStateStore } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/react";
import { Button, Card, Chip, Disclosure, Form, Spinner } from "@heroui/react";
import { getUiSpecFields, redactSensitiveText, UiActionInputSchema, UiCardSnapshotSchema, UiValuesSchema, validateUiActionValues } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { cardValueSummary } from "./card-value-summary";
import { CardRuntimeContext, kuloUiRegistry, type CardCodeProps, type CardMediaProps } from "./catalog";
import "./genui.css";

export type CardValues = P.UiActionInput["values"];
export type CardDraft = { baseRevision: number; values: CardValues; dirty: boolean; expanded: boolean; pending?: P.UiActionInput };
export type DraftStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
export type DraftReadResult = { draft: CardDraft; storageError?: string };

const sessionDrafts = new Map<string, CardDraft>();
const SENSITIVE_FIELD_RE = /^(?:password|passwd|pwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|private[_-]?key|密码|口令|私钥|密钥)$/i;
const draftKey = (cardId: string) => `kulo:ui-card-draft:v1:${cardId}`;
const isTerminalStatus = (status: P.UiCardSnapshot["status"]) => status !== "ready" && status !== "failed";

export function cardInitialValues(card: P.UiCardSnapshot): CardValues {
  const st = card.spec.state;
  const initial = st && typeof st.values === "object" && st.values !== null && !Array.isArray(st.values) ? (st.values as CardValues) : {};
  const defaults: CardValues = {};
  for (const el of Object.values(card.spec.elements)) {
    const field = el.props.field;
    if (typeof field !== "string") continue;
    if (el.type === "Switch" || el.type === "Checkbox") defaults[field] = false;
    else if (el.type === "Slider") defaults[field] = typeof el.props.min === "number" ? el.props.min : 0;
    else if (el.type === "Choice" && el.props.multiple) defaults[field] = [];
  }
  return structuredClone({ ...defaults, ...initial, ...card.committedState });
}

export const createCardDraft = (card: P.UiCardSnapshot): CardDraft => ({
  baseRevision: card.revision, values: cardInitialValues(card), dirty: false, expanded: !isTerminalStatus(card.status),
});

function parseStoredDraft(raw: string, cardId: string): CardDraft | undefined {
  const val: unknown = JSON.parse(raw);
  if (!val || typeof val !== "object") return undefined;
  const d = val as Partial<CardDraft>;
  if (!Number.isSafeInteger(d.baseRevision) || (d.baseRevision ?? -1) < 0 || typeof d.dirty !== "boolean" || typeof d.expanded !== "boolean" || !UiValuesSchema.safeParse(d.values).success) return undefined;
  if (d.pending) {
    const p = UiActionInputSchema.safeParse(d.pending);
    if (!p.success || p.data.cardId !== cardId) return undefined;
  }
  return d as CardDraft;
}

const privateValues = (values: CardValues): CardValues =>
  Object.fromEntries(Object.entries(values).map(([field, value]) => {
    const sensitive = SENSITIVE_FIELD_RE.test(field);
    const safe = (text: string) => (sensitive && text ? "[已隐藏]" : redactSensitiveText(text));
    return [field, typeof value === "string" ? safe(value) : Array.isArray(value) ? value.map(safe) : value];
  }));

function persistentDraft(draft: CardDraft): { draft: CardDraft; sensitive: boolean } {
  const values = privateValues(draft.values);
  const pendingValues = draft.pending ? privateValues(draft.pending.values) : undefined;
  const sensitive = JSON.stringify(values) !== JSON.stringify(draft.values)
    || Boolean(draft.pending && JSON.stringify(pendingValues) !== JSON.stringify(draft.pending.values));
  const { pending, ...base } = draft;
  return { draft: { ...base, values, ...(!sensitive && pending ? { pending } : {}) }, sensitive };
}

export function readCardDraft(card: P.UiCardSnapshot, storage?: DraftStorage): DraftReadResult {
  const cached = sessionDrafts.get(card.cardId);
  if (cached) return { draft: reconcileCardDraft(structuredClone(cached), card) };
  const fresh = createCardDraft(card);
  if (!storage) return { draft: fresh };
  try {
    const raw = storage.getItem(draftKey(card.cardId));
    if (!raw) return { draft: fresh };
    const stored = parseStoredDraft(raw, card.cardId);
    if (!stored) return { draft: fresh, storageError: "本地草稿无法读取" };
    const safe = persistentDraft(stored);
    if (safe.sensitive) storage.setItem(draftKey(card.cardId), JSON.stringify(safe.draft));
    return { draft: reconcileCardDraft(safe.draft, card), ...(safe.sensitive ? { storageError: "敏感输入已从本地草稿隐藏，请重新填写" } : {}) };
  } catch { return { draft: fresh, storageError: "本地草稿无法读取" }; }
}

export function writeCardDraft(cardId: string, draft: CardDraft, storage?: DraftStorage): string | undefined {
  sessionDrafts.set(cardId, structuredClone(draft));
  if (!storage) return undefined;
  try {
    const safe = persistentDraft(draft);
    storage.setItem(draftKey(cardId), JSON.stringify(safe.draft));
    return safe.sensitive ? "敏感输入仅保留在当前窗口" : undefined;
  } catch { return "草稿暂存于当前窗口"; }
}

export function reconcileCardDraft(draft: CardDraft, card: P.UiCardSnapshot): CardDraft {
  if (!draft.dirty && !draft.pending) return { ...createCardDraft(card), expanded: card.status === "ready" ? draft.expanded : false };
  if (isTerminalStatus(card.status)) {
    const committed = cardInitialValues(card);
    const same = Object.keys(draft.values).length === Object.keys(committed).length
      && Object.entries(draft.values).every(([k, v]) => Array.isArray(v)
        ? Array.isArray(committed[k]) && v.length === committed[k].length && v.every((part, i) => part === (committed[k] as string[])[i])
        : v === committed[k]);
    return { ...draft, pending: undefined, expanded: false, dirty: draft.dirty || !same };
  }
  return draft;
}

export const hasDraftConflict = (draft: CardDraft, card: P.UiCardSnapshot) => draft.dirty && draft.baseRevision !== card.revision;

export function isDefiniteActionRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429)
    || code === "revision_conflict" || code === "invalid_action" || code === "validation_error";
}

export interface GeneratedCardProps {
  card: P.UiCardSnapshot; onAction: (input: P.UiActionInput) => Promise<P.UiActionReceipt>;
  isConnected?: boolean; animateEntry?: boolean; fallbackText?: string;
  onAdjust?: (card: P.UiCardSnapshot, values: P.UiValues) => void;
  renderMedia?: (props: CardMediaProps) => ReactNode; renderCode?: (props: CardCodeProps) => ReactNode;
}

class CardRenderBoundary extends Component<{ children: ReactNode; revision: number; fallbackText?: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error("Generated card could not render", error, info.componentStack); }
  componentDidUpdate(prev: Readonly<{ revision: number }>) { if (this.state.failed && prev.revision !== this.props.revision) this.setState({ failed: false }); }
  render() {
    return this.state.failed
      ? <p className="kulo-genui-fallback" role="status">{this.props.fallbackText || tr("此卡片暂时无法显示", "This card is temporarily unavailable")}</p>
      : this.props.children;
  }
}

const browserStorage = (): DraftStorage | undefined =>
  typeof window === "undefined" ? undefined : { getItem: (k) => window.localStorage.getItem(k), setItem: (k, v) => window.localStorage.setItem(k, v) };

function statusLabel(card: P.UiCardSnapshot, pending: boolean, uncertain: boolean): string {
  if (uncertain) return tr("待核实", "Unconfirmed");
  if (pending) return tr("提交中", "Submitting");
  const hasPick = Object.values(card.spec.elements).some((e) => e.type === "Choice" || (e.type === "Table" && typeof e.props.field === "string"));
  const ready = !card.actions.length ? tr("预览", "Preview") : hasPick ? tr("待选择", "Choose an option") : tr("待提交", "Ready to submit");
  return { ready, submitted: tr("已提交", "Submitted"), cancelled: tr("已取消", "Cancelled"), failed: tr("提交失败", "Submission failed"), expired: tr("已失效", "Expired") }[card.status];
}

const StatusActionRow = (p: { text: string; actionLabel: string; onPress: () => void; disabled?: boolean }) => (
  <div className="flex flex-wrap items-center gap-2">
    <p role="status" className="m-0 text-xs text-muted">{p.text}</p>
    <Button size="sm" variant="secondary" onPress={p.onPress} isDisabled={p.disabled}>{p.actionLabel}</Button>
  </div>
);

function CardSession(p: GeneratedCardProps) {
  useI18n();
  const isConnected = p.isConnected ?? true;
  const { card } = p;
  const [initial] = useState(() => readCardDraft(card, browserStorage()));
  const [draft, setDraft] = useState(initial.draft);
  const [store] = useState(() => createStateStore({ values: initial.draft.values }));
  const values = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot).values as P.UiValues;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [storageError, setStorageError] = useState(initial.storageError);
  const [receipt, setReceipt] = useState<P.UiActionReceipt>();
  const [submittedValues, setSubmittedValues] = useState<P.UiValues>();
  const meta = useRef({
    draft, pending: draft.pending, busy: false, ownedFocus: false,
    entrance: Boolean(p.animateEntry), lastSnap: `${card.revision}:${card.status}`,
  });
  meta.current.draft = draft;
  const cardElRef = useRef<HTMLDivElement>(null);
  const disclosureRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLFormElement>(null);

  const currentCard = receipt && receipt.revision >= card.revision
    ? (receipt.card ?? { ...card, status: receipt.status, revision: receipt.revision, committedState: receipt.status === "submitted" ? (submittedValues ?? card.committedState) : card.committedState })
    : card;
  const terminal = isTerminalStatus(currentCard.status);
  const conflict = !terminal && hasDraftConflict(draft, currentCard);
  const uncertain = !!draft.pending && !sending && !terminal;
  const locked = terminal || conflict || !!draft.pending;

  const restoreFocus = useCallback((afterSubmit = false) => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    const lost = afterSubmit && meta.current.ownedFocus && (active === document.body || active === document.documentElement || !!cardElRef.current?.contains(active));
    if (contentRef.current?.contains(active) || lost) disclosureRef.current?.querySelector<HTMLButtonElement>("button[data-card-toggle]")?.focus({ preventScroll: true });
    if (afterSubmit) meta.current.ownedFocus = false;
  }, []);

  const applyDraft = useCallback((next: CardDraft) => {
    meta.current.draft = next;
    meta.current.pending = next.pending;
    setDraft(next);
    store.set("/values", next.values);
  }, [store]);

  useEffect(() => {
    const key = `${card.revision}:${card.status}`;
    if (meta.current.lastSnap === key) return;
    meta.current.lastSnap = key;
    const next = reconcileCardDraft(meta.current.draft, card);
    const done = isTerminalStatus(card.status);
    if (!next.expanded) restoreFocus(done);
    applyDraft(next);
    setFieldErrors({});
    if (done) setError(undefined);
  }, [card, applyDraft, restoreFocus]);

  useEffect(() => {
    const err = writeCardDraft(card.cardId, draft, browserStorage());
    if (err) setStorageError(err);
  }, [card.cardId, draft]);

  const send = useCallback(async (input: P.UiActionInput) => {
    if (!isConnected || meta.current.busy) return;
    meta.current.ownedFocus = typeof document !== "undefined" && !!cardElRef.current?.contains(document.activeElement);
    meta.current.busy = true;
    const pendingDraft = { ...meta.current.draft, pending: input };
    applyDraft(pendingDraft);
    const persistErr = writeCardDraft(card.cardId, pendingDraft, browserStorage());
    if (persistErr) setStorageError(persistErr);
    setSending(true);
    setError(undefined);
    try {
      const result = await p.onAction(input);
      if (result.commandId !== input.commandId || result.cardId !== card.cardId) throw new Error(tr("提交回执不匹配，请核实状态", "Submission receipt mismatch. Please verify the status."));
      setReceipt(result);
      if (result.status === "submitted") setSubmittedValues(input.values);
      const complete = isTerminalStatus(result.status);
      if (complete) restoreFocus(true);
      else meta.current.ownedFocus = false;
      applyDraft({ ...meta.current.draft, pending: undefined, baseRevision: result.revision, dirty: result.status === "submitted" ? false : meta.current.draft.dirty, expanded: !complete });
      if (result.status === "failed") setError(result.card?.error || tr("提交失败，输入已保留", "Submission failed. Your input has been kept."));
    } catch (failure) {
      if (isDefiniteActionRejection(failure)) {
        meta.current.ownedFocus = false;
        applyDraft({ ...meta.current.draft, pending: undefined });
      }
      setError(failure instanceof Error ? failure.message : tr("提交状态待核实", "Submission status unconfirmed"));
    } finally {
      meta.current.busy = false;
      setSending(false);
    }
  }, [applyDraft, card.cardId, isConnected, p.onAction, restoreFocus]);

  const act = useCallback((actionId: string) => {
    if (locked || !isConnected || meta.current.pending || meta.current.busy) return;
    const action = currentCard.actions.find((a) => a.id === actionId);
    if (!action) return;
    const fields = new Set((action.fields ?? []).map((f) => f.name));
    const parsed = validateUiActionValues(action, Object.fromEntries(Object.entries(meta.current.draft.values).filter(([k]) => fields.has(k))));
    if (!parsed.success) {
      setFieldErrors(parsed.errors);
      if (!meta.current.draft.expanded) applyDraft({ ...meta.current.draft, expanded: true });
      return;
    }
    setFieldErrors({});
    void send({ cardId: currentCard.cardId, revision: currentCard.revision, actionId, values: parsed.data, commandId: generateClientId("ui") });
  }, [applyDraft, currentCard, isConnected, locked, send]);

  const change = useCallback((field: string, value: P.UiValue) => {
    if (locked) return;
    store.set(`/values/${field}`, value);
    applyDraft({ ...meta.current.draft, values: { ...meta.current.draft.values, [field]: value }, dirty: true });
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const { [field]: _, ...rest } = prev;
      return rest;
    });
    setError(undefined);
  }, [applyDraft, locked, store]);

  const adoptRevision = () => {
    const fields = new Set(getUiSpecFields(card.spec).map((f) => f.name));
    const retained = Object.fromEntries(Object.entries(meta.current.draft.values).filter(([k]) => fields.has(k)));
    applyDraft({ ...meta.current.draft, baseRevision: card.revision, values: { ...cardInitialValues(card), ...retained } });
    setReceipt(undefined);
    setError(undefined);
  };

  const runtime = {
    card: currentCard, values, errors: fieldErrors, locked, actionDisabled: locked || !isConnected || sending,
    pendingActionId: sending ? draft.pending?.actionId : undefined, change, act, renderMedia: p.renderMedia, renderCode: p.renderCode,
  };
  const elements = Object.values(card.spec.elements);
  const wide = elements.some((e) => e.type === "Table");
  const previewOnly = !card.actions.length && !getUiSpecFields(card.spec).length;
  const explicitActions = new Set(elements.filter((e) => e.type === "Button").map((e) => String(e.props.actionId)));
  const footerActions = card.actions.filter((a) => !explicitActions.has(a.id));
  const firstSubmitId = card.actions.find((a) => a.kind === "submit")?.id;
  const contentLabel = terminal ? (draft.dirty ? tr("保留的输入", "Saved input") : tr("参数", "Parameters")) : tr("卡片内容", "Card content");
  const summaryRows = terminal ? cardValueSummary(currentCard, currentCard.committedState) : [];
  const renderedSpec = (
    <CardRuntimeContext value={runtime}>
      <JSONUIProvider registry={kuloUiRegistry} store={store}>
        <CardRenderBoundary revision={card.revision} fallbackText={p.fallbackText}><Renderer spec={card.spec} registry={kuloUiRegistry} /></CardRenderBoundary>
      </JSONUIProvider>
    </CardRuntimeContext>
  );

  const onFormSubmit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    if (firstSubmitId) act(firstSubmitId);
  };

  const content = (
    <>
      <Card.Header className="flex flex-row items-center gap-2">
        <Card.Title className="min-w-0 flex-1 text-sm font-semibold break-words">{card.title}</Card.Title>
        <Chip size="sm" variant="soft" color={currentCard.status === "failed" ? "danger" : "default"} className="shrink-0">
          {sending && <Spinner size="sm" />}
          <Chip.Label>{statusLabel(currentCard, sending, uncertain)}</Chip.Label>
        </Chip>
        {!previewOnly && (
          <Disclosure.Heading className="m-0 shrink-0">
            <Button slot="trigger" variant="ghost" size="sm" isIconOnly data-card-toggle aria-label={tr(`${draft.expanded ? "收起" : "展开"}${contentLabel}：${card.title}`, `${draft.expanded ? "Collapse" : "Expand"} ${contentLabel}: ${card.title}`)}>
              <Disclosure.Indicator />
            </Button>
          </Disclosure.Heading>
        )}
      </Card.Header>
      <Card.Content className="min-w-0 gap-3">
        {terminal && (
          <div className="flex flex-col gap-2" aria-live="polite">
            {currentCard.resultSummary && <p className="m-0 whitespace-pre-wrap break-words text-sm">{currentCard.resultSummary}</p>}
            {summaryRows.length > 0 && (
              <dl className="kulo-genui-result-values">
                {summaryRows.map(({ name, label, display }) => (
                  <div className="contents" key={name}><dt className="text-muted">{label}</dt><dd className="m-0 break-words">{display}</dd></div>
                ))}
              </dl>
            )}
          </div>
        )}
        {previewOnly ? renderedSpec : (
          <Disclosure.Content className="kulo-genui-panel">
            <Disclosure.Body className="min-w-0 p-0">
              <Form ref={contentRef} validationBehavior="aria" onSubmit={onFormSubmit}>{renderedSpec}</Form>
            </Disclosure.Body>
          </Disclosure.Content>
        )}
        {(error || card.error || conflict || uncertain || !isConnected || storageError || fieldErrors._form) && (
          <div className="flex flex-col gap-2 text-sm">
            {(error || card.error || fieldErrors._form) && <p role="alert" className="m-0 text-sm text-danger">{error || card.error || fieldErrors._form}</p>}
            {conflict && <StatusActionRow text={tr("卡片已更新，输入已保留", "Card updated. Your input has been kept.")} actionLabel={tr("采用新版", "Use latest version")} onPress={adoptRevision} disabled={!!draft.pending} />}
            {uncertain && <StatusActionRow text={tr("提交状态待核实", "Submission status unconfirmed")} actionLabel={tr("核实状态", "Verify status")} disabled={!isConnected || sending} onPress={() => { if (meta.current.pending) void send(meta.current.pending); }} />}
            {!isConnected && <p role="status" className="m-0 text-xs text-muted">{tr("离线 · 输入已保留", "Offline · Input kept")}</p>}
            {storageError && <p role="status" className="m-0 text-xs text-muted">{storageError}</p>}
          </div>
        )}
      </Card.Content>
      {((!terminal && footerActions.length > 0) || (terminal && p.onAdjust)) && (
        <Card.Footer className="flex flex-wrap items-center gap-2">
          {!terminal && footerActions.map((a) => (
            <Button key={a.id} type="button" variant={a.id === firstSubmitId ? "primary" : "secondary"} isDisabled={runtime.actionDisabled} isPending={sending && draft.pending?.actionId === a.id} onPress={() => act(a.id)}>{a.label}</Button>
          ))}
          {terminal && p.onAdjust && <Button variant="secondary" size="sm" onPress={() => p.onAdjust!(currentCard, values)}>{tr("以此调整", "Adjust from this")}</Button>}
        </Card.Footer>
      )}
    </>
  );

  return (
    <Card ref={cardElRef} variant="secondary" className="kulo-genui-card" data-wide={wide || undefined} data-enter={meta.current.entrance || undefined} aria-label={card.title}>
      {previewOnly ? content : (
        <Disclosure
          ref={disclosureRef} className="flex min-w-0 flex-col gap-3" isExpanded={draft.expanded}
          onExpandedChange={(expanded) => {
            if (!expanded) restoreFocus();
            applyDraft({ ...meta.current.draft, expanded });
          }}
        >
          {content}
        </Disclosure>
      )}
    </Card>
  );
}

export function GeneratedCard(props: GeneratedCardProps) {
  useI18n();
  const parsed = useMemo(() => UiCardSnapshotSchema.safeParse(props.card), [props.card]);
  if (!parsed.success) {
    return (
      <Card variant="secondary" className="kulo-genui-card">
        <Card.Header><Card.Title>{typeof props.card?.title === "string" ? props.card.title : tr("交互卡片", "Interactive card")}</Card.Title></Card.Header>
        <Card.Content><p className="kulo-genui-fallback" role="status">{props.fallbackText || tr("此卡片暂不支持显示", "This card cannot be displayed yet")}</p></Card.Content>
      </Card>
    );
  }
  return <CardSession key={parsed.data.cardId} {...props} card={parsed.data} />;
}
