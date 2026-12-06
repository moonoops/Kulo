import { useId, type ComponentPropsWithoutRef as CP, type ReactNode, type RefObject } from "react";
import { Button, Card, Spinner, Tooltip } from "@heroui/react";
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
export const resolveCardPreviewSession = (st: St, tid: string, list: readonly Sess[]) =>
  list.find((s) => s.id === st.selectedByTicket[tid]) ?? list.find((s) => s.id === st.selectedId) ?? list[0];
export const isTicketPreviewExpanded = (st: St, tid: string) =>
  !st.collapsed && (st.activeTicketId ?? st.sessions.find((s) => s.id === st.selectedId)?.ticketId ?? st.sessions[0]?.ticketId) === tid;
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
const TipBtn = ({ tip, label, variant = "ghost", ...rest }: CP<typeof Button> & { tip: string; label: string }) => (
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
    ? "kulo-task-preview-viewport aspect-[16/10] max-h-[176px] rounded-[10px] transition-colors motion-reduce:transition-none"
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
export function TaskCardPreviewControls({ state, client, connected, onStop, ticketId: tid, ticketTitle: ttl, bodyId }: PreviewHostProps & { ticketId: string; ticketTitle: string; bodyId: string }) {
  const { t } = useI18n();
  const exp = isTicketPreviewExpanded(state, tid);
  const stop = state.stops[tid];
  const stopped = !!(stop?.pending || stop?.accepted);
  const [zh, en] = exp ? ["收起", "Collapse"] : ["展开", "Expand"];
  return (
    <div className="flex flex-none items-center gap-1">
      <TipBtn
        tip={t(`${zh}画面`, `${en} view`)} label={t(`${zh}操作预览：${ttl}`, `${en} operation preview: ${ttl}`)}
        aria-controls={bodyId} aria-expanded={exp} onPress={() => (exp ? client.collapseTicket(tid) : client.expandTicket(tid))}
      ><KuloIcon name={exp ? "chevron-up" : "chevron-down"} size={16} /></TipBtn>
      {!tid.startsWith("chat:") && (
        <TipBtn
          variant="danger-soft" tip={stopped ? t("停止中", "Stopping") : t("停止任务", "Stop task")}
          label={t(`停止任务：${ttl}`, `Stop task: ${ttl}`)} isDisabled={!connected || stopped}
          isPending={!!stop?.pending} onPress={() => void client.stopTask(onStop, tid)}
        ><StopGlyph p={stop?.pending} /></TipBtn>
      )}
    </div>
  );
}
type CardP = PreviewHostProps & { ticketId: string; ticketTitle: string; bodyId?: string; showInlineControls?: boolean; sessions: readonly Sess[] };
export function TaskCardComputerPreview({ ticketId: tid, ticketTitle: ttl, bodyId: bid, showInlineControls: inline, sessions, ...host }: CardP) {
  const { t } = useI18n();
  const uid = useId();
  const s = resolveCardPreviewSession(host.state, tid, sessions);
  if (!s) return null;
  const { state, client, connected, onStop } = host;
  const bodyId = bid ?? uid;
  const exp = isTicketPreviewExpanded(state, tid);
  const d = state.displays[s.id];
  const rc = state.connection !== "connected";
  const err = previewErrorText(t, state.error);
  const perm = s.tool === "desktop" && d?.state !== "closed";
  const fb = !!(err || rc || d?.state === "unavailable" || (perm && !d?.imageUrl));
  const open = () => client.openModal(s.id);
  return (
    <section className="kulo-task-preview" aria-label={t(`设备操作预览：${ttl}`, `Device operation preview: ${ttl}`)} data-expanded={exp || undefined}>
      {inline && (
        <div className="flex min-w-0 items-center gap-1 py-2 pe-2 ps-4">
          <strong className="kulo-task-title flex-1" title={ttl}>{ttl}</strong>
          <TaskCardPreviewControls {...host} ticketId={tid} ticketTitle={ttl} bodyId={bodyId} />
        </div>
      )}
      <div id={bodyId} hidden={!exp} className={exp ? "flex flex-col gap-2 px-3 pb-2" : undefined}>
        <div className="kulo-task-preview-viewport-frame relative w-full">
          <PreviewViewport selected={s} display={d} reconnecting={rc} client={client} zoomable />
          {exp && (
            <TipBtn
              className="kulo-task-preview-zoom-button absolute top-2 end-2 z-[2] backdrop-blur-sm"
              tip={t("放大", "Enlarge")} label={t(`放大操作预览：${ttl}`, `Enlarge operation preview: ${ttl}`)} onPress={open}
            ><KuloIcon name="maximize" size={14} /></TipBtn>
          )}
        </div>
        {s.handoff && <FbRow msg={s.handoff.reason}><SmBtn variant="primary" onPress={open}>{t("接管操作", "Take over")}</SmBtn></FbRow>}
        {fb && <FbRow danger msg={err}>{perm && <PreviewPermissionButton session={s} display={d} />}<SmBtn variant="ghost" onPress={() => client.retry()}>{t("重新连接", "Reconnect")}</SmBtn></FbRow>}
      </div>
      <PreviewStopFeedback className="px-3 pb-3" error={state.stops[tid]?.error} connected={connected} onRetry={() => void client.stopTask(onStop, tid)} />
    </section>
  );
}
export function OrphanComputerPreviewCard(p: PreviewHostProps & { ticketId: string; sessions: readonly Sess[] }) {
  const { t } = useI18n();
  const s = resolveCardPreviewSession(p.state, p.ticketId, p.sessions);
  const title = s?.title || p.sessions[0]?.title;
  if (!title || !s) return null;
  const run = t("运行中", "Running");
  return (
    <div className="kulo-task-space">
      <Card variant="secondary" className="kulo-task-card" data-state="running" data-has-preview="true">
        <Card.Content className="kulo-task-card-content">
          <TaskCardComputerPreview {...p} ticketTitle={title} showInlineControls />
          <div className="kulo-task-card-foot kulo-task-card-preview-foot">
            <span className="kulo-task-card-status-group">
              <span className="kulo-task-status" data-tone="run" title={run}>
                <span className="kulo-task-run-dot" aria-hidden="true" /><span className="kulo-task-status-label">{run}</span>
              </span>
              {s.deviceName && <><span className="kulo-task-device-sep" aria-hidden="true">·</span><span className="kulo-task-device-name" title={s.deviceName}>{s.deviceName}</span></>}
            </span>
          </div>
        </Card.Content>
      </Card>
    </div>
  );
}
