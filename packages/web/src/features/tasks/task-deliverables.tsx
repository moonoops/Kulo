import { useEffect, useRef, useState } from "react";
import { Button, Modal, Spinner } from "@heroui/react";
import type { TicketRecord } from "@kulo/protocol";
import { getAuthTokenFromUrl, kuloRest, type TicketDeliverable } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource } from "../../lib/async-hooks";
import { formatAssetSize } from "../chat/asset-preview";

export const taskPreviewDocument = (html: string) =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">${html}`;

async function readFile(file: TicketDeliverable, signal?: AbortSignal): Promise<Response> {
  const token = getAuthTokenFromUrl();
  const res = await fetch(file.url, { signal, headers: token ? { Authorization: `Bearer ${token}` } : undefined });
  if (!res.ok) {
    const body = await res.text();
    let msg = translate(`文件读取失败 (HTTP ${res.status})`, `Failed to read file (HTTP ${res.status})`);
    try { msg = (JSON.parse(body) as { error?: string }).error || msg; } catch { /* ignore non-JSON */ }
    throw new Error(msg);
  }
  return res;
}

export function TaskDeliverables({ ticket, connected }: { ticket: TicketRecord; connected: boolean }) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<TicketDeliverable>();
  const [downloading, setDownloading] = useState<string>();
  const [downloadErr, setDownloadErr] = useState<string | null>(null);
  const dlCtrlRef = useRef<AbortController | undefined>(undefined);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);

  const list = useAbortableResource((s) => kuloRest.getTicketDeliverables(ticket.id, s), [ticket.id, ticket.latestReport?.at], {
    keepPreviousOnReload: false, fallbackError: t("交付文件加载失败", "Failed to load delivered files"),
  });
  const htmlRes = useAbortableResource((s) => readFile(preview!, s).then((r) => r.text()), [preview], {
    enabled: Boolean(preview), keepPreviousOnReload: false, fallbackError: t("预览加载失败", "Failed to load preview"),
  });

  useEffect(() => () => dlCtrlRef.current?.abort(), []);

  const download = async (file: TicketDeliverable) => {
    dlCtrlRef.current?.abort();
    const ctrl = new AbortController();
    dlCtrlRef.current = ctrl;
    setDownloading(file.id);
    setDownloadErr(null);
    try {
      const blob = await (await readFile(file, ctrl.signal)).blob();
      if (ctrl.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      if (!ctrl.signal.aborted) setDownloadErr(err instanceof Error ? err.message : t("下载失败", "Download failed"));
    } finally {
      if (!ctrl.signal.aborted) setDownloading(undefined);
    }
  };

  const openPreview = (file: TicketDeliverable, target: EventTarget | null) => {
    previewTriggerRef.current = target as HTMLButtonElement | null;
    setPreview(file);
  };
  const closePreview = () => {
    setPreview(undefined);
    requestAnimationFrame(() => previewTriggerRef.current?.focus({ preventScroll: true }));
  };
  const reloadAll = () => {
    setDownloadErr(null);
    void list.reload();
  };

  const files = list.data?.files ?? [];
  const missing = list.data?.missing ?? [];
  const error = downloadErr ?? list.error;

  return (
    <>
      {list.loading && <div className="kulo-task-deliverable-feedback" role="status"><Spinner size="sm" /><span>{t("正在加载交付文件…", "Loading delivered files…")}</span></div>}
      {files.length > 0 && (
        <ul className="kulo-task-deliverables" aria-label={t("交付文件", "Delivered files")}>
          {files.map((file) => (
            <li key={file.id} className="kulo-task-file">
              <KuloIcon name="attach" size={20} />
              <div className="kulo-task-file-description">
                <strong className="kulo-item-title">{file.name}</strong>
                <span className="kulo-item-description">{formatAssetSize(file.size)}</span>
              </div>
              <div className="kulo-task-file-actions">
                {file.previewable && <Button variant="primary" size="sm" isDisabled={!connected} aria-label={t(`预览文件：${file.name}`, `Preview file: ${file.name}`)} onPress={(ev) => openPreview(file, ev.target)}>{t("预览", "Preview")}</Button>}
                <Button variant="secondary" size="sm" isDisabled={!connected || Boolean(downloading)} isPending={downloading === file.id} aria-label={t(`下载文件：${file.name}`, `Download file: ${file.name}`)} onPress={() => void download(file)}>{t("下载", "Download")}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && <p className="kulo-item-description" role="status">{t("文件不可用：", "File unavailable: ")}{missing.join(t("、", ", "))}</p>}
      {error && <div className="kulo-task-deliverable-feedback" role="alert"><span>{error}</span><Button size="sm" variant="ghost" isDisabled={!connected} onPress={reloadAll}>{t("重新加载", "Reload")}</Button></div>}
      <Modal.Backdrop isOpen={Boolean(preview)} onOpenChange={(o) => { if (!o) closePreview(); }}>
        <Modal.Container size="cover" scroll="inside">
          <Modal.Dialog className="kulo-task-file-preview">
            <Modal.Header><Modal.Heading>{preview?.name}</Modal.Heading><Modal.CloseTrigger aria-label={t("关闭文件预览", "Close file preview")} /></Modal.Header>
            <Modal.Body className="kulo-task-file-preview-body">
              {htmlRes.error ? <div className="kulo-task-deliverable-feedback" role="alert"><span>{htmlRes.error}</span><Button size="sm" variant="secondary" onPress={() => void htmlRes.reload()}>{t("重试", "Retry")}</Button></div>
                : htmlRes.data === null ? <div className="kulo-task-deliverable-feedback" role="status"><Spinner size="sm" /><span>{t("正在加载预览…", "Loading preview…")}</span></div>
                : <iframe title={t(`预览：${preview?.name}`, `Preview: ${preview?.name}`)} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={taskPreviewDocument(htmlRes.data)} className="kulo-task-file-frame" />}
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </>
  );
}
