import { useEffect, useRef, type Ref } from "react";
import { Button } from "@heroui/react";
import { StatusAlert } from "../../components/ui-primitives";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { requestSystemPermissionHelp } from "../system-permissions/system-permissions";
import type { ActiveVoiceCall } from "./use-voice-call";
import { callTitle } from "./voice-call-target";
import { useVoiceWorkspace } from "./voice-context";

export const isFailedVoiceCall = (call: ActiveVoiceCall | null | undefined): call is ActiveVoiceCall & { error: string } =>
  Boolean(call && call.state === "ended" && call.error);

export function VoiceCallErrorAlert({ call, retryDisabled = false, onRetry, onDismiss, closeButtonRef }: {
  call: ActiveVoiceCall | null; retryDisabled?: boolean; onRetry: () => void; onDismiss: () => void; closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  useI18n();
  if (!isFailedVoiceCall(call)) return null;
  const title = call.startedAt !== undefined ? tr("通话已中断", "Call interrupted") : tr("无法开始通话", "Could not start call");
  return (
    <div className="shrink-0 px-4 pt-3">
      <StatusAlert
        status="danger" role="alert"
        title={call.target.callee ? `${title} · ${callTitle(call.target)}` : title}
        action={(
          <>
            {call.permissionRequired && <Button size="sm" variant="secondary" onPress={() => requestSystemPermissionHelp({ kind: "microphone" })}>{tr("检查权限", "Check permissions")}</Button>}
            {!call.reselect && <Button size="sm" variant="primary" isDisabled={retryDisabled} onPress={onRetry}>{tr("重新通话", "Call again")}</Button>}
            <Button ref={closeButtonRef} size="sm" variant="ghost" onPress={onDismiss}>{tr("关闭", "Close")}</Button>
          </>
        )}
      >
        <span className="scrollbar block max-h-24 w-full overflow-y-auto break-words text-xs">{call.error}</span>
      </StatusAlert>
    </div>
  );
}

export function VoiceCallErrorBanner({ connected, onOpenCall, onErrorShown, onAfterDismiss }: {
  connected: boolean; onOpenCall?: () => void; onErrorShown?: () => void; onAfterDismiss?: () => void;
}) {
  useI18n();
  const voice = useVoiceWorkspace();
  const failed = isFailedVoiceCall(voice?.call.call) ? voice!.call.call : null;
  const closeRef = useRef<HTMLButtonElement>(null);
  const shownRef = useRef(onErrorShown);
  shownRef.current = onErrorShown;
  const errorKey = failed ? `${failed.target.topicId}:${failed.target.callee?.id}:${failed.startedAt ?? "init"}:${failed.error}` : null;
  useEffect(() => {
    if (!errorKey) return;
    shownRef.current?.();
    const frame = requestAnimationFrame(() => {
      const el = document.activeElement;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable))) closeRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [errorKey]);
  if (!failed || !voice) return null;
  const retryDisabled = !connected || Boolean(voice.loading) || Boolean(voice.recordingActive);
  return (
    <VoiceCallErrorAlert
      call={failed} retryDisabled={retryDisabled} closeButtonRef={closeRef}
      onRetry={() => {
        if (retryDisabled) return;
        onOpenCall?.();
        void voice.call.retry();
      }}
      onDismiss={() => {
        voice.call.hangup();
        onAfterDismiss?.();
      }}
    />
  );
}
