import type { ComponentPropsWithoutRef as CP, ReactNode, RefObject } from "react";
import { Button, Spinner, Tooltip } from "@heroui/react";
import type { ComputerPreviewSessionView as Sess } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { requestSystemPermissionHelp } from "../system-permissions/system-permissions";
import type { ComputerPreviewClient as Client, ComputerPreviewState as St, PreviewDisplay as Disp } from "./preview-client";
import "./computer-preview.css";

export type ComputerPreviewActions = Omit<Client, "options" | "getSnapshot" | "subscribe" | "start" | "receive" | "setPageVisible" | "setSurfaceVisible" | "close" | "sendInput"> & { sendInput?: Client["sendInput"] };
export type ComputerPreviewBinding = { state: St; client: ComputerPreviewActions; onStop: (ticketId: string) => Promise<unknown> };
export type PreviewHostProps = ComputerPreviewBinding & { connected: boolean };
export const FEEDBACK_CLS = "kulo-computer-preview-feedback flex flex-wrap items-center justify-end gap-2 wrap-anywhere";
export const SmBtn = (p: CP<typeof Button>) => <Button type="button" size="sm" {...p} />;
export const StopGlyph = ({ p }: { p?: boolean }) => p ? <Spinner size="sm" color="current" /> : <KuloIcon name="stop" size={14} />;
export const FbRow = ({ cls, alert, danger, msg, children }: { cls?: string; alert?: boolean; danger?: boolean; msg?: string; children?: ReactNode }) => (
  <div className={cls ? `${FEEDBACK_CLS} ${cls}` : FEEDBACK_CLS} role={alert ? "alert" : undefined}>
    {msg && <span className={`min-w-0 flex-[1_1_120px] text-xs ${danger ? "text-danger" : "text-foreground"}`} role={danger && !alert ? "alert" : undefined}>{msg}</span>}
    {children}
  </div>
);
export const previewErrorText = (t: (zh: string, en: string) => string, err?: string) =>
  err === "invalid_preview" ? t("预览数据无效", "Invalid preview data") : err;
export function PreviewPermissionButton({ session: s, display: d }: { session: Sess; display?: Disp }) {
  const { t } = useI18n();
  return (
    <SmBtn
      variant="secondary" aria-label={t(`检查${s.deviceName}的系统权限`, `Check system permissions on ${s.deviceName}`)}
      onPress={() => requestSystemPermissionHelp({ kind: d?.permissionRequired ?? "accessibility", envId: s.envId })}
    >{t("检查权限", "Check permissions")}</SmBtn>
  );
}
export function PreviewStopFeedback({ error, connected, onRetry, className }: { error?: string; connected: boolean; onRetry: () => void; className?: string }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <FbRow cls={className} alert danger msg={error === "stop_failed" ? t("停止失败，请重试", "Could not stop the task. Try again") : error}>
      <SmBtn variant="secondary" isDisabled={!connected} onPress={onRetry}>{t("重试停止", "Retry stop")}</SmBtn>
    </FbRow>
  );
}
export const TipBtn = ({ tip, label, variant = "ghost", ...rest }: CP<typeof Button> & { tip: string; label: string }) => (
  <Tooltip delay={350}><SmBtn isIconOnly variant={variant} aria-label={label} {...rest} /><Tooltip.Content placement="top">{tip}</Tooltip.Content></Tooltip>
);
export function PreviewViewport({ selected: s, display: d, reconnecting: rc, client, zoomable: zm, stageRef, imgRef, stageProps }: {
  selected: Sess; display?: Disp; reconnecting: boolean; client: Pick<Client, "frameFailed" | "openModal">;
  zoomable?: boolean; stageRef?: RefObject<HTMLDivElement | null>; imgRef?: RefObject<HTMLImageElement | null>; stageProps?: CP<"div">;
}) {
  const { t } = useI18n();
  const { imageUrl: url, state, message: m } = d ?? {};
  const live = !!(url && !rc);
  const canZoom = !!(zm && live);
  const ended = !rc && (state === "unavailable" || state === "closed");
  const err = m === "invalid_frame" ? t("画面无法显示", "The frame could not be displayed") : m;
  const msg = ended ? (state === "closed" ? t("操作已结束", "Operation ended") : err || t("无法获取窗口画面", "The window view is unavailable"))
    : rc ? t("正在连接预览", "Connecting preview") : t("等待画面", "Waiting for a frame");
  const cls = zm
    ? "kulo-preview-viewport rounded-[10px] transition-colors motion-reduce:transition-none"
    : "kulo-computer-preview-modal-stage min-h-0 flex-1 rounded-2xl";
  return (
    <div
      ref={stageRef} className={`flex w-full items-center justify-center overflow-hidden border border-border bg-background ${cls}`}
      data-zoomable={canZoom || undefined} onClick={canZoom ? () => client.openModal(s.id) : undefined} {...stageProps}
    >
      {live ? (
        <img
          ref={imgRef} className="kulo-computer-preview-image size-full object-contain" src={url} draggable={false}
          onError={() => client.frameFailed(s.id, url!)} alt={s.tool === "browser" ? t("浏览器操作画面", "Browser operation view") : t("应用窗口截图", "Application window snapshot")}
        />
      ) : (
        <div className="flex max-w-full items-center justify-center gap-2 p-3 text-center text-xs text-muted wrap-anywhere">
          {ended ? <KuloIcon name="image" size={18} /> : <Spinner size="sm" className="motion-reduce:animate-none" />}<span>{msg}</span>
        </div>
      )}
    </div>
  );
}
