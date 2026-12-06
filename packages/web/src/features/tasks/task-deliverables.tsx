import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Spinner } from "@heroui/react";
import type { TicketRecord } from "@kulo/protocol";
import { AppModal } from "../../components/ui-primitives";
import { getAuthTokenFromUrl, kuloRest, type TicketDeliverable as File } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource as useRes, useAsyncAction } from "../../lib/async-hooks";
import { formatAssetSize } from "../chat/asset-preview";
import { labelFor } from "./task-model";

export const taskPreviewDocument = (html: string) =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">${html}`;

async function readFile(file: File, signal?: AbortSignal) {
  const token = getAuthTokenFromUrl();
  const res = await fetch(file.url, { signal, headers: token ? { Authorization: `Bearer ${token}` } : undefined });
  if (res.ok) return res;
  let msg = translate(`文件读取失败 (HTTP ${res.status})`, `Failed to read file (HTTP ${res.status})`);
  try { msg = (JSON.parse(await res.text()) as { error?: string }).error || msg; } catch { /* non-JSON */ }
  throw new Error(msg);
}

const Feedback = ({ err, spin, text, children }: { err?: boolean; spin?: boolean; text: string; children?: ReactNode }) => (
  <div className={`flex min-w-0 flex-wrap items-center gap-2 break-words text-xs ${err ? "text-danger" : "text-muted"}`} role={err ? "alert" : "status"}>
    {spin && <Spinner size="sm" />}<span>{text}</span>{children}
  </div>
);

export function TaskDeliverables({ ticket: tk, connected: conn }: { ticket: TicketRecord; connected: boolean }) {
  const { t } = useI18n();
  const [pv, setPv] = useState<File>();
  const [dlId, setDlId] = useState<string>();
  const ctrl = useRef<AbortController>(undefined);
  useEffect(() => () => ctrl.current?.abort(), []);
  const opts = (fb: string, enabled = true) => ({ enabled, keepPreviousOnReload: false, fallbackError: fb });
  const list = useRes((s) => kuloRest.getTicketDeliverables(tk.id, s), [tk.id, tk.latestReport?.at], opts(t("交付文件加载失败", "Failed to load delivered files")));
  const html = useRes((s) => readFile(pv!, s).then((r) => r.text()), [pv], opts(t("预览加载失败", "Failed to load preview"), Boolean(pv)));
  const dl = useAsyncAction(async (f: File) => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setDlId(f.id);
    try {
      const blob = await (await readFile(f, c.signal)).blob();
      if (c.signal.aborted) return;
      const u = URL.createObjectURL(blob);
      Object.assign(document.createElement("a"), { href: u, download: f.name }).click();
      setTimeout(() => URL.revokeObjectURL(u), 1000);
    } finally { if (!c.signal.aborted) setDlId(undefined); }
  }, { fallbackError: t("下载失败", "Download failed") });

  const { files = [], missing = [] } = list.data ?? {};
  const error = dl.error ?? list.error;
  return (
    <>
      {list.loading && <Feedback spin text={t("正在加载交付文件…", "Loading delivered files…")} />}
      {files.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t("交付文件", "Delivered files")}>
          {files.map((f) => (
            <li key={f.id} className="kulo-task-file">
              <KuloIcon name="attach" size={20} />
              <div className="flex min-w-0 flex-1 flex-col gap-1 break-words">
                <strong className="kulo-item-title">{f.name}</strong>
                <span className="kulo-item-description">{formatAssetSize(f.size)}</span>
              </div>
              <div className="flex flex-wrap gap-2 @max-[480px]:w-full @max-[480px]:justify-end">
                {f.previewable && <Button variant="primary" size="sm" isDisabled={!conn} aria-label={labelFor("预览文件：", "Preview file: ", f.name)} onPress={() => setPv(f)}>{t("预览", "Preview")}</Button>}
                <Button variant="secondary" size="sm" isDisabled={!conn || dl.busy} isPending={dlId === f.id} aria-label={labelFor("下载文件：", "Download file: ", f.name)} onPress={() => void dl.run(f)}>{t("下载", "Download")}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && <p className="kulo-item-description" role="status">{t("文件不可用：", "File unavailable: ")}{missing.join(t("、", ", "))}</p>}
      {error && (
        <Feedback err text={error}>
          <Button size="sm" variant="ghost" isDisabled={!conn} onPress={() => {
            dl.clearError();
            void list.reload();
          }}>{t("重新加载", "Reload")}</Button>
        </Feedback>
      )}
      <AppModal
        open={Boolean(pv)} onClose={() => setPv(undefined)} title={pv?.name} closeLabel={t("关闭文件预览", "Close file preview")}
        size="full" scroll="inside" dialogClassName="flex min-w-0 flex-col h-full" bodyClassName="flex-1 min-h-0"
      >
        {html.error ? <Feedback err text={html.error}><Button size="sm" variant="secondary" onPress={() => void html.reload()}>{t("重试", "Retry")}</Button></Feedback>
          : html.data === null ? <Feedback spin text={t("正在加载预览…", "Loading preview…")} />
          : <iframe title={labelFor("预览：", "Preview: ", pv?.name)} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={taskPreviewDocument(html.data)} className="h-full min-h-[55dvh] w-full rounded-lg border border-border bg-surface" />}
      </AppModal>
    </>
  );
}
