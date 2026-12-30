import { useEffect, useRef, useState } from "react";
import { Button, Drawer, Spinner, TextArea, TextField } from "@heroui/react";
import type { SideQuestionView } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import { handleComposerEnter } from "../../kulo-composer";
import { StreamingMessage } from "./message-motion";
export const isSideQuestionAwaitingReply = (v: SideQuestionView | null): boolean =>
  Boolean(v?.record.status === "active" && (v.live.busy || v.live.queuedCount > 0 || (!v.live.runFailure && v.messages.at(-1)?.role === "user")));

export interface SideQuestionDrawerProps {
  open: boolean; sideQuestion: SideQuestionView | null; loading: boolean; submitting: boolean; error: string | null;
  connected: boolean; onSend: (question: string) => Promise<boolean> | boolean;
  onInsertToMainComposer: (answerText: string) => void; onClose: () => void;
}

export function SideQuestionDrawer({ open, sideQuestion: sq, loading, submitting, error, connected, onSend, onInsertToMainComposer, onClose }: SideQuestionDrawerProps) {
  useI18n();
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastIdRef = useRef<string | undefined>(undefined);
  const sideId = sq?.record.id;

  useEffect(() => {
    if (sideId !== lastIdRef.current) {
      lastIdRef.current = sideId;
      setDraft("");
    }
  }, [sideId]);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, sideId]);

  const waiting = isSideQuestionAwaitingReply(sq);
  const stream = sq?.live.streamingText ?? "";
  useEffect(() => void (scrollRef.current && open && (scrollRef.current.scrollTop = scrollRef.current.scrollHeight)), [open, sq?.messages.length, stream, waiting]);

  const capped = Boolean(sq?.limitReached);
  const visibleError = error || sq?.live.runFailure?.detail || sq?.live.runFailure?.reason || null;
  const disabled = !connected || loading || submitting || !sq || sq.record.status !== "active" || capped;
  const sendDisabled = disabled || !draft.trim();

  const handleSend = async () => {
    const clean = draft.trim();
    if (!clean || sendDisabled) return;
    if (await onSend(clean)) {
      setDraft("");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };
  const onOpenChange = (next: boolean) => void (!next && onClose());
  const heading = t("支线 · 不写入主对话", "Side question · Not saved to main chat");

  return (
    <Drawer isOpen={open} onOpenChange={onOpenChange}>
      <Drawer.Backdrop isOpen={open} onOpenChange={onOpenChange}>
        <Drawer.Content placement="right">
          <Drawer.Dialog data-kulo-overlay="side-question-drawer" aria-label={heading} className="flex h-full w-full max-w-[440px] flex-col">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
              <Drawer.Heading className="min-w-0 truncate">{heading}</Drawer.Heading>
              <Drawer.CloseTrigger aria-label={t("关闭支线", "Close side question")} />
            </div>
            <Drawer.Body className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
              {sq?.record.quoteSnippet && (
                <div className="shrink-0 border-b border-border bg-surface-secondary px-4 py-2.5">
                  <p className="line-clamp-3 whitespace-pre-wrap break-words text-xs text-muted">{sq.record.quoteSnippet}</p>
                </div>
              )}
              <div ref={scrollRef} className="scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
                {loading && !sq && <div className="flex items-center gap-2 py-4 text-xs text-muted"><Spinner size="sm" /><span>{t("正在开启支线…", "Opening side question…")}</span></div>}
                {sq?.messages.map((m) => (
                  m.role === "user"
                    ? <div key={m.id} className="flex justify-end"><div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-surface-secondary px-3 py-2 text-sm text-foreground">{m.text}</div></div>
                    : m.role === "assistant" && m.text.trim() ? (
                      <article key={m.id} className="flex flex-col gap-2">
                        <div className="text-sm text-foreground"><KuloMarkdown text={m.text} /></div>
                        <div className="flex items-center gap-2"><Button type="button" size="sm" variant="secondary" onPress={() => onInsertToMainComposer(m.text)}>{t("插入主框", "Insert to composer")}</Button></div>
                      </article>
                    ) : null
                ))}
                {stream && <article className="flex flex-col gap-2 text-sm text-foreground"><StreamingMessage key={sideId} text={stream} /></article>}
                {!stream && waiting && <div className="flex items-center gap-2 text-xs text-muted"><Spinner size="sm" /><span>{t("正在回答…", "Answering…")}</span></div>}
                {visibleError && <StatusAlert status="danger">{visibleError}</StatusAlert>}
              </div>
              <div className="flex shrink-0 flex-col gap-2 border-t border-border px-4 py-3">
                <div className="flex items-end gap-2">
                  <TextField aria-label={t("支线追问输入", "Side question input")} variant="secondary" className="kulo-context-field min-w-0 flex-1" value={draft} onChange={setDraft} isDisabled={disabled}>
                    <TextArea ref={inputRef} variant="secondary" rows={2} className="scrollbar max-h-28 resize-none" placeholder={capped ? t("已达 12 轮追问上限", "12-turn limit reached") : t("输入支线追问…", "Ask a follow-up…")} onKeyDown={(e) => {
                      if (!e.nativeEvent.isComposing && e.keyCode !== 229) handleComposerEnter(e, draft, setDraft, () => void handleSend());
                    }} />
                  </TextField>
                  <Button type="button" size="sm" variant="primary" isDisabled={sendDisabled} onPress={() => void handleSend()}>{t("发送", "Send")}</Button>
                </div>
                {sq && (
                  <div className="flex items-center justify-between gap-2 text-xs text-muted">
                    <span>{capped ? t(`已达 ${sq.record.maxUserTurns} 轮追问上限`, `${sq.record.maxUserTurns}-turn limit reached`) : t(`剩余 ${sq.remainingTurns}/${sq.record.maxUserTurns} 轮`, `${sq.remainingTurns}/${sq.record.maxUserTurns} turns left`)}</span>
                    <Button type="button" size="sm" variant="ghost" onPress={onClose}>{t("关闭支线", "Close")}</Button>
                  </div>
                )}
              </div>
            </Drawer.Body>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}
