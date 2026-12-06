import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Button, Tooltip } from "@heroui/react";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { requestSystemPermissionHelp } from "../system-permissions/system-permissions";
import { CallStatusIcon } from "./call-status-icon";
import type { ActiveVoiceCall } from "./use-voice-call";
import { isFailedVoiceCall } from "./voice-call-error-banner";
import { VoiceIcon } from "./voice-icons";
import "./voice.css";

export const hasSidebarVoiceCall = (call: ActiveVoiceCall | null | undefined): call is ActiveVoiceCall => Boolean(call && !isFailedVoiceCall(call));
const STATUS_LABELS: Partial<Record<ActiveVoiceCall["state"], [string, string]>> = { ended: ["通话已结束", "Call ended"], connecting: ["正在连接", "Connecting"], reconnecting: ["正在重连", "Reconnecting"] };
export const voiceCallStatus = (call: Pick<ActiveVoiceCall, "state" | "muted">) =>
  STATUS_LABELS[call.state] ? tr(...STATUS_LABELS[call.state]!) : call.muted ? tr("麦克风已静音", "Microphone muted") : tr("通话中", "In call");
const elapsedLabel = (ms: number) => `${String(Math.floor(Math.max(0, Math.floor(ms / 1000)) / 60)).padStart(2, "0")}:${String(Math.max(0, Math.floor(ms / 1000)) % 60).padStart(2, "0")}`;

const CallButton = (p: { label: string; onPress: () => void; children: ReactNode; variant?: "secondary" | "primary" | "danger"; pressed?: boolean; disabled?: boolean; buttonRef?: Ref<HTMLButtonElement>; className?: string }) => (
  <Tooltip delay={350}>
    <Button ref={p.buttonRef} isIconOnly isDisabled={p.disabled} variant={p.variant ?? "secondary"} className={`kulo-voice-call-circle ${p.className ?? ""}`} aria-label={p.label} aria-pressed={p.pressed} onPress={p.onPress}>{p.children}</Button>
    <Tooltip.Content>{p.label}</Tooltip.Content>
  </Tooltip>
);

export function VoiceCallPanel({ call, agentName = "Kulo", onHangup, onToggleMute, onRetry, onOpenChat, retryDisabled = false }: {
  call: ActiveVoiceCall | null; agentName?: string; onHangup: () => void; onToggleMute: () => void; onRetry: () => void; onOpenChat?: () => void; retryDisabled?: boolean;
}) {
  useI18n();
  const [now, setNow] = useState(Date.now);
  const muteRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const ended = call?.state === "ended";

  useEffect(() => {
    if (call?.startedAt === undefined || ended) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [call?.startedAt, ended]);

  useEffect(() => {
    if (!call) return;
    const frame = requestAnimationFrame(() => (ended ? closeRef.current : muteRef.current)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [Boolean(call), ended]);

  if (!call) return null;
  const status = STATUS_LABELS[call.state] ? voiceCallStatus(call) : null;
  const topic = <><CallStatusIcon state={call.state} muted={call.muted} size={16} /><span className="min-w-0 truncate" title={call.target.title}>{call.target.title}</span></>;

  return (
    <section className="kulo-voice-call flex w-full min-w-0 flex-col gap-2 px-3 pb-2 text-foreground" role="region" aria-label={tr(`与${agentName}的通话`, `Call with ${agentName}`)}>
      <div className="flex w-full min-w-0 items-center gap-2">
        {onOpenChat
          ? <Button variant="ghost" className="kulo-voice-call-topic" aria-label={tr(`返回通话话题：${call.target.title}`, `Return to call topic: ${call.target.title}`)} onPress={onOpenChat}>{topic}</Button>
          : <span className="kulo-voice-call-topic" title={call.target.title}>{topic}</span>}
        <span className="flex-none text-xs tabular-nums text-muted" role="timer" aria-label={tr("通话时长", "Call duration")} aria-live="off">{elapsedLabel(call.startedAt === undefined ? 0 : now - call.startedAt)}</span>
      </div>
      {status && <p className="m-0 max-w-full text-center text-xs text-muted [overflow-wrap:anywhere]" role="status" aria-atomic="true">{status}</p>}
      {call.error && <p className="scrollbar m-0 max-h-[5.5rem] max-w-full overflow-y-auto text-center text-xs text-danger [overflow-wrap:anywhere]" role="alert">{call.error}</p>}
      <div className="kulo-voice-call-controls" role="group" aria-label={ended ? tr("通话恢复", "Call recovery") : tr("通话控制", "Call controls")}>
        {ended ? (
          <>
            {call.permissionRequired && <CallButton label={tr("检查麦克风权限", "Check microphone permissions")} onPress={() => requestSystemPermissionHelp({ kind: "microphone" })}><KuloIcon name="key" /></CallButton>}
            <CallButton label={tr("重新通话", "Call again")} variant="primary" disabled={retryDisabled} onPress={onRetry}><KuloIcon name="refresh" /></CallButton>
            <CallButton buttonRef={closeRef} label={tr("关闭通话", "Close call")} onPress={onHangup}><KuloIcon name="close" /></CallButton>
          </>
        ) : (
          <>
            <CallButton buttonRef={muteRef} className="kulo-voice-call-mute" label={call.muted ? tr("取消静音", "Unmute") : tr("静音麦克风", "Mute microphone")} pressed={call.muted} onPress={onToggleMute}><VoiceIcon name={call.muted ? "muted" : "microphone"} size={22} /></CallButton>
            <CallButton label={tr("挂断通话", "Hang up")} variant="danger" onPress={onHangup}><VoiceIcon name="hangup" size={22} /></CallButton>
          </>
        )}
      </div>
    </section>
  );
}
