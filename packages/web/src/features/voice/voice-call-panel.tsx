import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Button, Tooltip } from "@heroui/react";
import { translate as tr } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { requestSystemPermissionHelp } from "../system-permissions/system-permissions";
import { CallStatusIcon } from "./call-status-icon";
import { LiveControls, WatchStatus } from "./live-controls";
import { liveCostLabel } from "./live-tools";
import type { ActiveVoiceCall } from "./use-voice-call";
import { callTitle } from "./voice-call-target";
import { isFailedVoiceCall } from "./voice-call-error-banner";
import { useVoiceWorkspace } from "./voice-context";
import type { VideoSource } from "./voice-webrtc";
import "./voice.css";

export const hasSidebarVoiceCall = (call: ActiveVoiceCall | null | undefined): call is ActiveVoiceCall => Boolean(call && !isFailedVoiceCall(call));
const STATUS_LABELS: Partial<Record<ActiveVoiceCall["state"], [string, string]>> = { ended: ["通话已结束", "Call ended"], connecting: ["正在连接", "Connecting"], reconnecting: ["正在重连", "Reconnecting"] };
export const voiceCallStatus = (call: Pick<ActiveVoiceCall, "state" | "muted">) =>
  STATUS_LABELS[call.state] ? tr(...STATUS_LABELS[call.state]!) : call.muted ? tr("麦克风已静音", "Microphone muted") : tr("通话中", "In call");
const elapsedLabel = (ms: number) => `${String(Math.floor(Math.max(0, Math.floor(ms / 1000)) / 60)).padStart(2, "0")}:${String(Math.max(0, Math.floor(ms / 1000)) % 60).padStart(2, "0")}`;

const CallButton = (p: {
  label: string; onPress: () => void; children: ReactNode; variant?: "secondary" | "primary" | "danger";
  pressed?: boolean; disabled?: boolean; pending?: boolean; requesting?: boolean;
  buttonRef?: Ref<HTMLButtonElement>; className?: string;
}) => (
  <Tooltip delay={350}>
    <Button
      ref={p.buttonRef} isIconOnly isDisabled={p.disabled} isPending={p.pending}
      variant={p.variant ?? "secondary"}
      className={`kulo-voice-call-circle ${p.className ?? ""}`}
      data-requesting={p.requesting || undefined}
      aria-label={p.label} aria-pressed={p.pressed} onPress={p.onPress}
    >
      {p.children}
    </Button>
    <Tooltip.Content placement="bottom">{p.label}</Tooltip.Content>
  </Tooltip>
);

const sharingLabel = (source: VideoSource) => source === "camera" ? tr("正在共享摄像头", "Sharing camera") : tr("正在共享屏幕", "Sharing screen");
const stopLabel = (source: VideoSource) => source === "camera" ? tr("关闭摄像头", "Turn off camera") : tr("停止共享屏幕", "Stop sharing screen");

function VideoPreview({ source, stream }: { source: VideoSource; stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [ratio, setRatio] = useState<number>();
  useEffect(() => {
    setRatio(undefined);
    const video = ref.current;
    if (!video) return;
    const syncRatio = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setRatio(Math.min(21 / 9, Math.max(4 / 3, video.videoWidth / video.videoHeight)));
      }
    };
    video.srcObject = stream;
    video.addEventListener("loadedmetadata", syncRatio);
    video.addEventListener("resize", syncRatio);
    syncRatio();
    return () => {
      video.removeEventListener("loadedmetadata", syncRatio);
      video.removeEventListener("resize", syncRatio);
      video.srcObject = null;
    };
  }, [stream]);
  return (
    <div
      className="kulo-voice-call-preview-frame"
      data-source={source}
      style={source === "screen" && ratio ? { aspectRatio: String(ratio) } : undefined}
    >
      <video
        ref={ref}
        className="kulo-voice-call-preview"
        data-source={source}
        autoPlay
        muted
        playsInline
        disablePictureInPicture
        disableRemotePlayback
        aria-label={source === "camera" ? tr("摄像头预览", "Camera preview") : tr("共享屏幕预览", "Screen share preview")}
      />
    </div>
  );
}

export function VoiceShareBanner() {
  const voice = useVoiceWorkspace();
  const call = voice?.call.call, source = call?.video?.source;
  const { active, minimize, expand } = voice?.call ?? {};
  // The banner replaces the call panel when navigation collapses. Keep a
  // visible stop action for live shares, but never start a camera out of sight.
  useEffect(() => {
    if (!active) return;
    minimize?.();
    return expand;
  }, [active, minimize, expand]);
  if (!voice || !call || call.state === "ended" || (!source && !call.target.callee)) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-2 py-1">
      <span role="status" className="inline-flex min-w-0 items-center gap-2 text-sm">
        {source ? <KuloIcon name={source === "camera" ? "video" : "screen-share"} size={16} />
          : <CallStatusIcon state={call.state} muted={call.muted} size={16} />}
        {call.target.callee && <span className="truncate" title={callTitle(call.target)}>{callTitle(call.target)}</span>}
        <span className="shrink-0">{source ? sharingLabel(source) : voiceCallStatus(call)}</span>
      </span>
      {source && <Button size="sm" variant="secondary" className="shrink-0" isDisabled={call.video?.busy}
        onPress={() => voice.call.toggleVideo(source)}>{stopLabel(source)}</Button>}
      {call.live && call.video?.stream && <WatchStatus live={call.live} stream={call.video.stream} />}
    </div>
  );
}

export function VoiceCallPanel({ call, agentName = "Kulo", hideConnectionStatus = false, onHangup, onToggleMute, onToggleVideo, onRetry, onOpenChat, retryDisabled = false }: {
  call: ActiveVoiceCall | null; agentName?: string; hideConnectionStatus?: boolean; onHangup: () => void; onToggleMute: () => void; onRetry: () => void; onOpenChat?: () => void; retryDisabled?: boolean;
  onToggleVideo: (source: VideoSource) => void;
}) {
  const voice = useVoiceWorkspace();
  const [now, setNow] = useState(Date.now);
  const [titleTruncated, setTitleTruncated] = useState(false);
  const muteRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const ended = call?.state === "ended";
  const targetTitle = call && callTitle(call.target);
  const peer = call?.target.callee?.name ?? agentName;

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

  useEffect(() => { setTitleTruncated(false); }, [targetTitle]);

  if (!call) return null;
  const syncTitleTruncated = () => {
    const el = titleRef.current;
    setTitleTruncated(Boolean(el && el.scrollWidth > el.clientWidth + 1));
  };
  const video = ended ? undefined : call.video;
  const connecting = call.state === "connecting" || call.state === "reconnecting";
  const connectingVideo = video?.pending === "camera" && call.state === "connecting";
  const status = connectingVideo
    ? (hideConnectionStatus ? null : tr("正在连接视频通话", "Connecting video call"))
    : video?.pending === "camera" ? tr("正在开启摄像头", "Starting camera")
    : video?.pending === "screen" ? tr("正在开启共享屏幕", "Starting screen share")
    : STATUS_LABELS[call.state] ? (hideConnectionStatus && call.state !== "ended" ? null : voiceCallStatus(call))
    : video?.source ? sharingLabel(video.source)
    : video?.busy ? tr("正在准备画面", "Preparing video") : null;
  const error = call.error ?? video?.error;
  const cost = !ended && liveCostLabel(call.live?.usage);
  const topic = <><CallStatusIcon state={call.state} muted={call.muted} size={16} /><span ref={titleRef} className="min-w-0 truncate">{targetTitle}</span></>;

  return (
    <section className="kulo-voice-call flex w-full min-w-0 flex-col gap-2.5 p-3 text-foreground" data-live={!!call.live || undefined} role="region" aria-label={tr(`与${peer}的通话`, `Call with ${peer}`)}>
      <div className="flex w-full min-w-0 items-center gap-2">
        {onOpenChat ? (
          <Tooltip delay={450} isDisabled={!titleTruncated}>
            <Button
              variant="ghost" size="sm" className="kulo-voice-call-topic"
              aria-label={tr(`返回通话话题：${targetTitle}`, `Return to call topic: ${targetTitle}`)}
              onHoverStart={syncTitleTruncated} onFocus={syncTitleTruncated} onPress={onOpenChat}
            >
              {topic}
            </Button>
            <Tooltip.Content placement="top" className="max-w-[232px] break-words">{targetTitle}</Tooltip.Content>
          </Tooltip>
        ) : <span className="kulo-voice-call-topic">{topic}</span>}
        {call.startedAt !== undefined && (
          <span className="flex-none text-xs tabular-nums text-muted" role="timer" aria-label={tr("通话时长", "Call duration")} aria-live="off">
            {elapsedLabel(now - call.startedAt)}
          </span>
        )}
      </div>
      {video?.source && video.stream && <VideoPreview source={video.source} stream={video.stream} />}
      {status && <div className="flex max-w-full flex-wrap items-center justify-center gap-x-2 text-center text-xs text-muted [overflow-wrap:anywhere]">
        <span role="status" aria-atomic="true">{status}</span>
        {video?.stream && cost && <span className="tabular-nums">{cost}</span>}
      </div>}
      {!ended && call.notice && call.live?.notice !== call.notice && (
        <p role="status" className="m-0 max-w-full text-center text-xs text-muted [overflow-wrap:anywhere]">{call.notice}</p>
      )}
      {error && <p className="scrollbar m-0 max-h-[5.5rem] max-w-full overflow-y-auto text-center text-xs text-danger [overflow-wrap:anywhere]" role="alert">{error}</p>}
      <div className="kulo-voice-call-controls" data-video={video?.camera || video?.screen || undefined} role="group" aria-label={ended ? tr("通话恢复", "Call recovery") : tr("通话控制", "Call controls")}>
        {ended ? (
          <>
            {call.permissionRequired && <CallButton label={tr("检查麦克风权限", "Check microphone permissions")} onPress={() => requestSystemPermissionHelp({ kind: "microphone" })}><KuloIcon name="key" /></CallButton>}
            {!call.reselect && <CallButton label={tr("重新通话", "Call again")} variant="primary" disabled={retryDisabled} onPress={onRetry}><KuloIcon name="refresh" /></CallButton>}
            <CallButton buttonRef={closeRef} label={tr("关闭通话", "Close call")} onPress={onHangup}><KuloIcon name="close" /></CallButton>
          </>
        ) : (
          <>
            <CallButton buttonRef={muteRef} className="kulo-voice-call-mute" label={call.muted ? tr("取消静音", "Unmute") : tr("静音麦克风", "Mute microphone")} pressed={call.muted} onPress={onToggleMute}><KuloIcon name={call.muted ? "muted" : "microphone"} size={22} /></CallButton>
            {(["camera", "screen"] as const).map((source) => {
              if (!video?.[source]) return null;
              const active = video.source === source, requesting = video.pending === source;
              const label = requesting ? (source === "camera" ? tr("取消开启摄像头", "Cancel camera") : tr("取消共享屏幕", "Cancel screen sharing"))
                : active ? stopLabel(source) : source === "camera" ? tr("开启摄像头", "Turn on camera") : tr("共享屏幕", "Share screen");
              return (
                <CallButton
                  key={source} className="kulo-voice-call-media" label={label}
                  pressed={active} requesting={requesting} pending={video.busy && !requesting}
                  onPress={() => onToggleVideo(source)}
                >
                  <KuloIcon name={source === "camera" ? "video" : "screen-share"} size={22} />
                  {requesting && !connecting && <span className="kulo-voice-call-pending-ring" aria-hidden="true" />}
                </CallButton>
              );
            })}
            <CallButton label={tr("挂断通话", "Hang up")} variant="danger" onPress={onHangup}><KuloIcon name="hangup" size={22} /></CallButton>
          </>
        )}
      </div>
      {call.live && !ended && <LiveControls call={call} live={call.live} agentName={peer} onToggleCaptions={voice?.call.toggleCaptions} />}
    </section>
  );
}
