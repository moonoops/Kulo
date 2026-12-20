import { createContext, useContext, useRef, useState, type RefObject } from "react";
import { Button } from "@heroui/react";
import type { MemoryHistoryOriginal } from "@kulo/protocol";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction } from "../../lib/async-hooks";

export const HistoryCitationContext = createContext<{
  topicId: string; navigate: (dest: { topicId: string; messageId: number }) => void;
  input: RefObject<HTMLTextAreaElement | null>;
} | null>(null);

const chunk = 3000;

export function MemorySourceCitation({ source }: { source: string }) {
  const { t } = useI18n();
  const nav = useContext(HistoryCitationContext);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState<number>();
  const title = t("查看原话", "View original");
  const unavailable = t("原话不存在或已不可用。", "The original message is unavailable.");
  const read = (signal?: AbortSignal) => rest.post<MemoryHistoryOriginal>("/api/builtin-memory/history/read", {
    ref: source, topicId: nav?.topicId, offset, limit: chunk,
  }, { signal });
  const page = useAbortableResource(read, [source, nav?.topicId, offset], {
    enabled: open && !!nav, keepPreviousOnReload: false, fallbackError: unavailable,
  });
  const jump = useKeyedAction(unavailable);
  if (!nav) return <span>{title}</span>;
  const original = page.data;
  const close = () => {
    setOpen(false);
    setOffset(undefined);
    page.setData(null);
    page.setError(null);
    jump.setError(undefined);
  };
  const locate = () => {
    // The topic may have been deleted, moved or deselected while the modal was open.
    void jump.run("locate", () => read(), {
      onSuccess: result => {
        close();
        nav.navigate({ topicId: result.topicId, messageId: result.messageId });
      },
      onError: () => { page.setData(null); page.setError(unavailable); },
    });
  };
  return <>
    <Button ref={trigger} size="sm" variant="secondary" onPress={() => setOpen(true)}>{title}</Button>
    <AppModal open={open} title={title} size="md" onClose={close} returnFocusTo={trigger}
      bodyClassName="kulo-form-stack" busy={!!jump.busy}
      footer={<>
        <Button size="sm" variant="secondary" isDisabled={!!jump.busy} onPress={() => {
          close();
          requestAnimationFrame(() => nav.input.current?.focus({ preventScroll: true }));
        }}>{t("回到对话", "Back to chat")}</Button>
        {page.error && <Button size="sm" variant="primary" onPress={() => void page.reload()}>{t("重试", "Retry")}</Button>}
        {original && <Button size="sm" variant="primary" isPending={!!jump.busy} onPress={locate}>{t("定位原消息", "Go to message")}</Button>}
      </>}>
      {page.error ? <StatusAlert status="danger">{unavailable}</StatusAlert>
        : page.loading || !original ? <div role="status">{t("正在读取原话…", "Loading message…")}</div>
          : <>
            <div className="kulo-item-description break-words">
              {[original.topicTitle, original.archived && t("已归档", "Archived"),
                original.role === "user" ? t("我", "Me") : t("助理", "Assistant"),
                original.createdAt > 0 && new Date(original.createdAt).toLocaleString()].filter(Boolean).join(" · ")}
            </div>
            <p className="whitespace-pre-wrap break-words text-sm">{original.text}</p>
            {(original.offset > 0 || original.nextOffset != null) && <div className="flex flex-wrap justify-between gap-2">
              <Button size="sm" variant="ghost" isDisabled={!!jump.busy || !original.offset}
                onPress={() => setOffset(Math.max(0, original.offset - chunk))}>{t("前文", "Previous")}</Button>
              <Button size="sm" variant="ghost" isDisabled={!!jump.busy || original.nextOffset == null}
                onPress={() => setOffset(original.nextOffset)}>{t("后文", "Next")}</Button>
            </div>}
          </>}
    </AppModal>
  </>;
}
