import { useId } from "react";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import {
  FbRow, PreviewPermissionButton, PreviewStopFeedback, PreviewViewport, SmBtn, StopGlyph, TipBtn,
  previewErrorText, type PreviewHostProps,
} from "./computer-preview-card";

/** The socket already limits these sessions to the open conversation. */
export function ConversationComputerPreview({ state, client, connected, onStop }: PreviewHostProps) {
  const { t } = useI18n();
  const bodyId = useId();
  const { sessions, collapsed } = state;
  const selected = sessions.find((item) => item.id === state.selectedId);
  // Surface a pending handoff even when a different operation was streaming first.
  const session = selected?.handoff ? selected : sessions.find((item) => item.handoff) ?? selected ?? sessions[0];
  if (!session || !connected) return null;
  const { id, ticketId, deviceName, title, tool, handoff } = session;
  const app = tool === "browser" ? t("浏览器", "Browser") : session.app || t("电脑操作", "Desktop");
  const label = `${app} · ${deviceName}`;
  const display = state.displays[id];
  const reconnecting = state.connection !== "connected";
  const error = previewErrorText(t, state.error);
  const permission = tool === "desktop" && display?.state !== "closed" && !display?.imageUrl;
  const retry = error || reconnecting || display?.state === "unavailable";
  const stop = state.stops[ticketId];
  const stopping = !!(stop?.pending || stop?.accepted);
  const doStop = () => void client.stopTask(onStop, ticketId);
  const open = () => client.openModal(id);
  const collapseLabel = collapsed ? t("展开操作预览", "Expand operation preview") : t("收起操作预览", "Collapse operation preview");
  const enlarge = t("放大操作预览", "Enlarge operation preview");
  const forSession = (action: string) => t(`${action}：${title}`, `${action}: ${title}`);

  return (
    <div className="kulo-preview-dock">
      <section className="kulo-preview-window" aria-label={t(`设备操作预览：${title}`, `Device operation preview: ${title}`)}>
        <div className="flex min-w-0 shrink-0 items-center gap-1 py-1 pe-1 ps-3">
          <span className="min-w-0 flex-1 text-xs text-muted" title={`${title} · ${label}`}>
            <span className="block truncate">{label}</span>
            {sessions.length > 1 && <span className="block truncate">{t(`${sessions.length} 个画面`, `${sessions.length} views`)}</span>}
          </span>
          <TipBtn tip={collapseLabel} label={forSession(collapseLabel)} aria-controls={bodyId} aria-expanded={!collapsed}
            onPress={() => client.setCollapsed(!collapsed)}>
            <KuloIcon name={collapsed ? "chevron-up" : "minimize"} size={16} />
          </TipBtn>
          {handoff ? (
            <SmBtn variant="secondary" onPress={open} aria-label={t(`接管操作：${title}`, `Take over: ${title}`)}>{t("接管", "Take over")}</SmBtn>
          ) : (
            <TipBtn tip={enlarge} label={forSession(enlarge)} onPress={open}><KuloIcon name="maximize" size={14} /></TipBtn>
          )}
          {!ticketId.startsWith("chat:") && (
            <TipBtn variant="danger-soft" tip={stopping ? t("停止中", "Stopping") : t(`停止任务：${title}`, `Stop task: ${title}`)}
              label={t(`停止任务：${title}`, `Stop task: ${title}`)} isDisabled={stopping} isPending={!!stop?.pending} onPress={doStop}>
              <StopGlyph p={stop?.pending} />
            </TipBtn>
          )}
        </div>
        <div className="scrollbar min-h-0 overflow-y-auto overscroll-contain">
          <div id={bodyId} hidden={collapsed}>
            {!collapsed && (
              <div className="flex min-w-0 flex-col gap-2 px-2 pb-2">
                <PreviewViewport selected={session} display={display} reconnecting={reconnecting} client={client} zoomable />
                {handoff && <FbRow msg={handoff.reason} />}
                {(permission || retry) && (
                  <FbRow danger msg={error}>
                    {permission && <PreviewPermissionButton session={session} display={display} />}
                    {retry && <SmBtn variant="ghost" onPress={() => client.retry()}>{t("重新连接", "Reconnect")}</SmBtn>}
                  </FbRow>
                )}
              </div>
            )}
          </div>
          <PreviewStopFeedback className="px-3 pb-2" error={stop?.error} connected={connected} onRetry={doStop} />
        </div>
      </section>
    </div>
  );
}
