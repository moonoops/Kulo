import { useId, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { Button, Card, Spinner, Tooltip } from "@heroui/react";
import type { ComputerPreviewSessionView } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { requestSystemPermissionHelp } from "../system-permissions/system-permissions";
import type { ComputerPreviewClient, ComputerPreviewState, PreviewDisplay } from "./preview-client";
import "./computer-preview.css";

export type ComputerPreviewActions = Pick<
  ComputerPreviewClient,
  "setCollapsed" | "setExpanded" | "expandTicket" | "collapseTicket" | "openModal" | "closeModal" | "select" | "stopTask" | "retry" | "frameFailed"
> & { sendInput?: ComputerPreviewClient["sendInput"] };
export type ComputerPreviewBinding = { state: ComputerPreviewState; client: ComputerPreviewActions; onStop: (ticketId: string) => Promise<unknown> };
export type PreviewHostProps = ComputerPreviewBinding & { connected: boolean };

export const resolveCardPreviewSession = (state: ComputerPreviewState, ticketId: string, sessions: readonly ComputerPreviewSessionView[]) =>
  sessions.find((s) => s.id === state.selectedByTicket[ticketId]) ?? sessions.find((s) => s.id === state.selectedId) ?? sessions[0];

export function isTicketPreviewExpanded(state: ComputerPreviewState, ticketId: string): boolean {
  if (state.collapsed) return false;
  const active = state.activeTicketId ?? state.sessions.find((s) => s.id === state.selectedId)?.ticketId ?? state.sessions[0]?.ticketId;
  return active === ticketId;
}

export const previewErrorText = (t: (zh: string, en: string) => string, error?: string) =>
  error === "invalid_preview" ? t("预览数据无效", "Invalid preview data") : error;
export const FEEDBACK_CLS = "kulo-computer-preview-feedback flex flex-wrap items-center justify-end gap-2 [overflow-wrap:anywhere]";

export function PreviewPermissionButton({ session, display }: { session: ComputerPreviewSessionView; display?: PreviewDisplay }) {
  const { t } = useI18n();
  return (
    <Button type="button" size="sm" variant="secondary" aria-label={t(`检查${session.deviceName}的系统权限`, `Check system permissions on ${session.deviceName}`)} onPress={() => requestSystemPermissionHelp({ kind: display?.permissionRequired ?? "accessibility", envId: session.envId })}>
      {t("检查权限", "Check permissions")}
    </Button>
  );
}

export function PreviewStopFeedback({ error, connected, onRetry }: { error?: string; connected: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <div className={FEEDBACK_CLS} role="alert">
      <span className="text-xs text-danger">{error === "stop_failed" ? t("停止失败，请重试", "Could not stop the task. Try again") : error}</span>
      <Button type="button" size="sm" variant="secondary" isDisabled={!connected} onPress={onRetry}>{t("重试停止", "Retry stop")}</Button>
    </div>
  );
}

function IconTipButton(p: {
  tip: string; label: string; variant?: "ghost" | "danger-soft"; className?: string;
  isDisabled?: boolean; isPending?: boolean; ariaControls?: string; ariaExpanded?: boolean; onPress: () => void; children: ReactNode;
}) {
  return (
    <Tooltip delay={350}>
      <Button type="button" isIconOnly size="sm" variant={p.variant ?? "ghost"} className={p.className} isDisabled={p.isDisabled} isPending={p.isPending} aria-controls={p.ariaControls} aria-expanded={p.ariaExpanded} aria-label={p.label} onPress={p.onPress}>{p.children}</Button>
      <Tooltip.Content placement="top">{p.tip}</Tooltip.Content>
    </Tooltip>
  );
}

export function PreviewViewport(p: {
  selected: ComputerPreviewSessionView; display?: PreviewDisplay; reconnecting: boolean;
  client: Pick<ComputerPreviewActions, "frameFailed" | "openModal">; zoomable?: boolean; className: string;
  stageRef?: RefObject<HTMLDivElement | null>; imgRef?: RefObject<HTMLImageElement | null>; stageProps?: ComponentPropsWithoutRef<"div">;
}) {
  const { t } = useI18n();
  const live = Boolean(p.display?.imageUrl && !p.reconnecting);
  const canZoom = Boolean(p.zoomable && live);
  const frameErr = p.display?.message === "invalid_frame" ? t("画面无法显示", "The frame could not be displayed") : p.display?.message;
  const ended = (p.display?.state === "unavailable" || p.display?.state === "closed") && !p.reconnecting;
  return (
    <div ref={p.stageRef} className={p.className} data-zoomable={canZoom || undefined} onClick={canZoom ? () => p.client.openModal(p.selected.id) : undefined} {...p.stageProps}>
      {live ? (
        <img ref={p.imgRef} className="kulo-computer-preview-image block size-full object-contain" src={p.display!.imageUrl} draggable={false} onError={() => p.client.frameFailed(p.selected.id, p.display!.imageUrl!)} alt={p.selected.tool === "browser" ? t("浏览器操作画面", "Browser operation view") : t("应用窗口截图", "Application window snapshot")} />
      ) : (
        <div className="flex max-w-full items-center justify-center gap-2 p-3 text-center text-xs text-muted [overflow-wrap:anywhere]">
          {ended ? <KuloIcon name="image" size={18} /> : <Spinner size="sm" className="motion-reduce:animate-none" />}
          <span>{ended ? (p.display?.state === "closed" ? t("操作已结束", "Operation ended") : frameErr || t("无法获取窗口画面", "The window view is unavailable")) : p.reconnecting ? t("正在连接预览", "Connecting preview") : t("等待画面", "Waiting for a frame")}</span>
        </div>
      )}
    </div>
  );
}

export function TaskCardPreviewControls(p: PreviewHostProps & { ticketId: string; ticketTitle: string; bodyId: string }) {
  const { t } = useI18n();
  const expanded = isTicketPreviewExpanded(p.state, p.ticketId);
  const stop = p.state.stops[p.ticketId];
  const stopped = Boolean(stop?.pending || stop?.accepted);
  return (
    <div className="flex flex-none items-center gap-1">
      <IconTipButton tip={expanded ? t("收起画面", "Collapse view") : t("展开画面", "Expand view")} label={expanded ? t(`收起操作预览：${p.ticketTitle}`, `Collapse operation preview: ${p.ticketTitle}`) : t(`展开操作预览：${p.ticketTitle}`, `Expand operation preview: ${p.ticketTitle}`)} ariaControls={p.bodyId} ariaExpanded={expanded} onPress={() => (expanded ? p.client.collapseTicket(p.ticketId) : p.client.expandTicket(p.ticketId))}>
        <KuloIcon name={expanded ? "chevron-up" : "chevron-down"} size={16} />
      </IconTipButton>
      {!p.ticketId.startsWith("chat:") && (
        <IconTipButton variant="danger-soft" tip={stopped ? t("停止中", "Stopping") : t("停止任务", "Stop task")} label={t(`停止任务：${p.ticketTitle}`, `Stop task: ${p.ticketTitle}`)} isDisabled={!p.connected || stopped} isPending={Boolean(stop?.pending)} onPress={() => void p.client.stopTask(p.onStop, p.ticketId)}>
          {stop?.pending ? <Spinner size="sm" color="current" /> : <KuloIcon name="stop" size={14} />}
        </IconTipButton>
      )}
    </div>
  );
}

export function TaskCardComputerPreview(p: PreviewHostProps & { ticketId: string; ticketTitle: string; bodyId?: string; showInlineControls?: boolean; sessions: readonly ComputerPreviewSessionView[] }) {
  const { t } = useI18n();
  const genId = useId();
  const bodyId = p.bodyId ?? genId;
  const selected = resolveCardPreviewSession(p.state, p.ticketId, p.sessions);
  if (!selected) return null;
  const expanded = isTicketPreviewExpanded(p.state, p.ticketId);
  const display = p.state.displays[selected.id];
  const stop = p.state.stops[p.ticketId];
  const reconnecting = p.state.connection !== "connected";
  const previewErr = previewErrorText(t, p.state.error);
  const showFeedback = Boolean(previewErr || reconnecting || display?.state === "unavailable" || (selected.tool === "desktop" && !display?.imageUrl && display?.state !== "closed"));
  return (
    <section className="kulo-task-preview block" aria-label={t(`设备操作预览：${p.ticketTitle}`, `Device operation preview: ${p.ticketTitle}`)} data-expanded={expanded || undefined}>
      {p.showInlineControls && (
        <div className="kulo-task-preview-orphan-head flex min-w-0 items-center gap-1">
          <strong className="kulo-task-title" title={p.ticketTitle}>{p.ticketTitle}</strong>
          <TaskCardPreviewControls ticketId={p.ticketId} ticketTitle={p.ticketTitle} bodyId={bodyId} state={p.state} client={p.client} connected={p.connected} onStop={p.onStop} />
        </div>
      )}
      <div id={bodyId} hidden={!expanded} className="kulo-task-preview-body">
        <div className="kulo-task-preview-viewport-frame relative w-full">
          <PreviewViewport selected={selected} display={display} reconnecting={reconnecting} client={p.client} zoomable className="kulo-task-preview-viewport flex w-full items-center justify-center overflow-hidden border border-border bg-background" />
          {expanded && <IconTipButton className="kulo-task-preview-zoom-button" tip={t("放大", "Enlarge")} label={t(`放大操作预览：${p.ticketTitle}`, `Enlarge operation preview: ${p.ticketTitle}`)} onPress={() => p.client.openModal(selected.id)}><KuloIcon name="maximize" size={14} /></IconTipButton>}
        </div>
        {selected.handoff && (
          <div className={FEEDBACK_CLS}>
            <span className="text-xs text-foreground">{selected.handoff.reason}</span>
            <Button type="button" size="sm" variant="primary" onPress={() => p.client.openModal(selected.id)}>{t("接管操作", "Take over")}</Button>
          </div>
        )}
        {showFeedback && (
          <div className={FEEDBACK_CLS}>
            {previewErr && <span className="text-xs text-danger" role="alert">{previewErr}</span>}
            {selected.tool === "desktop" && display?.state !== "closed" && <PreviewPermissionButton session={selected} display={display} />}
            <Button type="button" size="sm" variant="ghost" onPress={() => p.client.retry()}>{t("重新连接", "Reconnect")}</Button>
          </div>
        )}
      </div>
      <PreviewStopFeedback error={stop?.error} connected={p.connected} onRetry={() => void p.client.stopTask(p.onStop, p.ticketId)} />
    </section>
  );
}

export function OrphanComputerPreviewCard(p: PreviewHostProps & { ticketId: string; sessions: readonly ComputerPreviewSessionView[] }) {
  const { t } = useI18n();
  const selected = resolveCardPreviewSession(p.state, p.ticketId, p.sessions);
  const title = selected?.title ?? p.sessions[0]?.title ?? "";
  if (!title || !selected) return null;
  return (
    <div className="kulo-task-space">
      <Card variant="secondary" className="kulo-task-card" data-state="running" data-has-preview="true">
        <Card.Content className="kulo-task-card-content">
          <TaskCardComputerPreview ticketId={p.ticketId} ticketTitle={title} showInlineControls sessions={p.sessions} state={p.state} client={p.client} connected={p.connected} onStop={p.onStop} />
          <div className="kulo-task-card-foot kulo-task-card-preview-foot">
            <span className="kulo-task-card-status-group">
              <span className="kulo-task-status" data-tone="run" title={t("运行中", "Running")}>
                <span className="kulo-task-run-dot" aria-hidden="true" />
                <span className="kulo-task-status-label">{t("运行中", "Running")}</span>
              </span>
              {selected.deviceName && (
                <>
                  <span className="kulo-task-device-sep" aria-hidden="true">·</span>
                  <span className="kulo-task-device-name" title={selected.deviceName}>{selected.deviceName}</span>
                </>
              )}
            </span>
          </div>
        </Card.Content>
      </Card>
    </div>
  );
}
