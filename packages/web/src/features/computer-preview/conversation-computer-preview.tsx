import { useEffect, useId, useRef } from "react";
import { Chip } from "@heroui/react";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAsyncAction } from "../../lib/async-hooks";
import {
  FbRow, PreviewPermissionButton, PreviewStopFeedback, PreviewViewport, SmBtn, StopGlyph, TipBtn,
  previewErrorText, previewSessionTitle, previewUrlHost, type PreviewHostProps,
} from "./computer-preview-card";
import { previewTicketId } from "./preview-client";

/** The socket already limits these sessions to the open conversation. */
export function ConversationComputerPreview({
  state, client, connected, onStop, onCompleteUserRequest, onCloseSurface,
}: PreviewHostProps) {
  const { t } = useI18n();
  const bodyId = useId();
  const { sessions, collapsed } = state;
  const selected = sessions.find((item) => item.id === state.selectedId);
  // Prioritize a session awaiting user action so the user sees it immediately.
  const session = selected?.userRequest ? selected : sessions.find((item) => item.userRequest) ?? selected ?? sessions[0];
  const reqKey = session?.userRequest ? `${session.id}:${session.userRequest.at}` : undefined;
  const autoExpandedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!reqKey) {
      autoExpandedRef.current = undefined;
      return;
    }
    if (collapsed && autoExpandedRef.current !== reqKey) {
      autoExpandedRef.current = reqKey;
      client.setCollapsed(false);
    }
  }, [reqKey, collapsed, client]);

  const completeAction = useAsyncAction(
    async (surfaceId: string, topicId: string) => {
      await (onCompleteUserRequest ?? kuloRest.completeComputerUserRequest)(surfaceId, topicId);
      return true;
    },
    { fallbackError: t("提交失败，请重试", "Could not complete the request. Try again") },
  );

  if (!session || !connected) return null;
  const { id, topicId, deviceName, name, tool, mode, userRequest } = session;
  const title = previewSessionTitle(session, t);
  const isLive = tool === "browser" && mode === "live";
  const identity = `${deviceName} · ${name}`;
  const detail = tool === "browser" ? previewUrlHost(session.url) : session.app;
  const subParts = [detail, sessions.length > 1 ? t(`${sessions.length} 个画面`, `${sessions.length} views`) : undefined].filter(Boolean);
  const display = state.displays[id];
  const reconnecting = state.connection !== "connected";
  const error = previewErrorText(t, state.error);
  const permission = tool === "desktop" && display?.state !== "closed" && (!!session.permissionRequired || !!display?.permissionRequired || !display?.imageUrl);
  const retry = error || reconnecting || display?.state === "unavailable";
  const workerTid = previewTicketId(session);
  const stopKey = workerTid ?? id;
  const stop = state.stops[stopKey];
  const stopping = !!(stop?.pending || stop?.accepted);
  const closeFn = onCloseSurface ?? kuloRest.closeComputerSurface;
  const doCloseOrStop = () => {
    if (workerTid) void client.stopTask(onStop, workerTid);
    else if (client.closeSurface) void client.closeSurface(closeFn, id);
    else void closeFn(id, topicId);
  };
  const open = () => client.openModal(id);
  const collapseLabel = collapsed ? t("展开操作预览", "Expand operation preview") : t("收起操作预览", "Collapse operation preview");
  const enlarge = t("放大操作预览", "Enlarge operation preview");
  const forSession = (action: string) => t(`${action}：${title}`, `${action}: ${title}`);
  const endVerb = workerTid ? t("停止任务", "Stop task") : isLive ? t("断开浏览器", "Disconnect browser") : t("关闭画面", "Close view");
  const endTip = stopping ? t("处理中", "Stopping") : forSession(endVerb);

  return (
    <div className="kulo-preview-dock">
      <section
        className="kulo-preview-window"
        data-user-request={userRequest ? "true" : undefined}
        aria-label={t(`设备操作预览：${title}`, `Device operation preview: ${title}`)}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-1 py-1 pe-1 ps-3">
          <div className="min-w-0 flex-1 text-xs" title={[title, identity, detail].filter(Boolean).join(" · ")}>
            <span className="block truncate text-foreground">{identity}</span>
            {(isLive || subParts.length > 0) && (
              <div className="flex min-w-0 items-center gap-1 text-muted">
                {isLive && <Chip size="sm" variant="soft" color="accent" className="shrink-0"><Chip.Label>{t("你的 Chrome", "Your Chrome")}</Chip.Label></Chip>}
                {subParts.length > 0 && <span className="min-w-0 truncate">{subParts.join(" · ")}</span>}
              </div>
            )}
          </div>
          <TipBtn tip={collapseLabel} label={forSession(collapseLabel)} aria-controls={bodyId} aria-expanded={!collapsed}
            onPress={() => client.setCollapsed(!collapsed)}>
            <KuloIcon name={collapsed ? "chevron-up" : "minimize"} size={16} />
          </TipBtn>
          <TipBtn tip={enlarge} label={forSession(enlarge)} onPress={open}>
            <KuloIcon name="maximize" size={14} />
          </TipBtn>
          <TipBtn
            variant={workerTid ? "danger-soft" : "ghost"} tip={endTip} label={forSession(endVerb)}
            isDisabled={stopping} isPending={!!stop?.pending} onPress={doCloseOrStop}
          >
            {workerTid ? <StopGlyph p={stop?.pending} /> : <KuloIcon name="close" size={14} />}
          </TipBtn>
        </div>
        <div className="scrollbar min-h-0 overflow-y-auto overscroll-contain">
          <div id={bodyId} hidden={collapsed}>
            {!collapsed && (
              <div className="flex min-w-0 flex-col gap-2 px-2 pb-2">
                <PreviewViewport selected={session} display={display} reconnecting={reconnecting} client={client} zoomable />
                {(permission || retry) && (
                  <FbRow danger msg={error}>
                    {permission && <PreviewPermissionButton session={session} display={display} />}
                    {retry && <SmBtn variant="ghost" onPress={() => client.retry()}>{t("重新连接", "Reconnect")}</SmBtn>}
                  </FbRow>
                )}
              </div>
            )}
          </div>
          {userRequest && (
            <FbRow cls="px-2 pb-2" msg={userRequest.reason}>
              <SmBtn
                variant="primary" isDisabled={!connected || completeAction.busy} isPending={completeAction.busy}
                aria-label={t(`完成操作：${title}`, `Done: ${title}`)}
                onPress={() => void completeAction.run(id, topicId)}
              >{t("完成", "Done")}</SmBtn>
            </FbRow>
          )}
          {completeAction.error && <FbRow cls="px-2 pb-2" alert danger msg={completeAction.error} />}
          <PreviewStopFeedback className="px-3 pb-2" error={stop?.error} connected={connected} onRetry={doCloseOrStop} />
        </div>
      </section>
    </div>
  );
}
