import { useEffect, useRef, useState } from "react";
import { Button, Popover } from "@heroui/react";
import { AppModal, FormField } from "../../components/ui-primitives";
import { translate as t } from "../../kulo-i18n";
import { liveCostLabel, type FrameReview, type LiveState } from "./live-tools";
import type { ActiveVoiceCall, VoiceCaption } from "./use-voice-call";

type SharingProps = { live: LiveState; stream: MediaStream };

export function WatchStatus({ live, stream }: SharingProps) {
  const goal = live.goal || live.pendingGoal;
  if (!goal) return null;
  return (
    <div className="flex min-w-0 items-center justify-center gap-2">
      <span className="min-w-0 truncate text-xs text-muted" title={goal} role="status">
        {live.pendingGoal ? t("正在开启观察", "Starting watch") : t("观察中", "Watching")} · {goal}
      </span>
      <Button variant="secondary" size="sm" className="shrink-0" onPress={() => live.watch(stream, "")}>{t("停止观察", "Stop watching")}</Button>
    </div>
  );
}

function ShareTools({ live, stream, recent }: SharingProps & { recent?: string }) {
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<"watch" | "remember">();
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const toggle = (next: boolean) => {
    setOpen(next);
    setError("");
    setEditor(undefined);
    setValue("");
  };
  const watch = editor === "watch";
  const label = t("通话工具", "Call tools");
  const submit = () => {
    if (watch ? live.watch(stream, value) : live.remember(stream, value)) toggle(false);
    else setError(t("请检查共享画面后重试", "Check the video share and try again"));
  };
  return (
    <Popover isOpen={open} onOpenChange={toggle}>
      <Button variant="ghost" size="sm">{label}</Button>
      <Popover.Content placement="top" className="w-[min(320px,calc(100vw-24px))] motion-reduce:animate-none">
        <Popover.Dialog aria-label={label} className="flex flex-col gap-2">
          {editor ? <>
            <FormField label={watch ? t("观察目标", "What to watch for") : t("记到本话题", "Remember in this topic")}
              value={value} onChange={setValue} maxLength={watch ? 120 : 240} multiline autoFocus autoComplete="off" />
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onPress={() => toggle(false)}>{t("取消", "Cancel")}</Button>
              <Button isDisabled={!value.trim()} onPress={submit}>{watch ? t("开始观察", "Start watching") : t("确认记住", "Remember")}</Button>
            </div>
          </> : <>
            <Button variant="ghost" isDisabled={!!(live.goal || live.pendingGoal)} onPress={() => {
              if (live.mode !== "video") return setError(t("请从视频通话开始，才能持续观察", "Start a video call to use continuous watch"));
              setValue(t("画面出现明显变化时提醒我", "Tell me when something significant changes"));
              setEditor("watch");
            }}>{t("持续观察", "Continuous watch")}</Button>
            <Button variant="ghost" onPress={() => {
              setError("");
              setValue(recent?.trim().slice(0, 240) ?? "");
              setEditor("remember");
            }}>{t("记住一句话", "Remember a sentence")}</Button>
          </>}
          {error && <p role="status" className="m-0 text-xs text-muted">{error}</p>}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

function Captions({ items, agentName }: { items: VoiceCaption[]; agentName: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);
  const user = items.findLast((c) => c.role === "user");
  const assistant = items.findLast((c) => c.role === "assistant");
  const latest = items.filter((c) => c === user || c === assistant);
  return (
    <div ref={ref} aria-live="polite" className="scrollbar max-h-24 overflow-y-auto text-sm [overflow-wrap:anywhere]">
      {!latest.length && <span className="text-xs text-muted">{t("等待语音…", "Waiting for speech…")}</span>}
      {latest.map((c) => (
        <p key={c.role} className="m-0">
          <span className="text-muted">{c.role === "user" ? t("我", "You") : agentName} · </span>{c.text}
        </p>
      ))}
    </div>
  );
}

export function LiveControls({ call, live, agentName, onToggleCaptions }: {
  call: ActiveVoiceCall; live: LiveState; agentName: string; onToggleCaptions?: () => void;
}) {
  const stream = call.video?.stream;
  const cost = !stream && liveCostLabel(live.usage);
  return (
    <>
      <div className="flex flex-wrap items-center justify-center gap-1">
        <Button size="sm" variant={call.captionsEnabled ? "secondary" : "ghost"} aria-pressed={call.captionsEnabled} onPress={onToggleCaptions}>
          {t("字幕", "Captions")}
        </Button>
        {stream && <ShareTools key={call.video?.source} live={live} stream={stream} recent={call.captions.findLast((c) => c.role === "user")?.text} />}
        {cost && <span className="text-xs tabular-nums text-muted">{cost}</span>}
      </div>
      {live.standby && <span className="text-center text-xs text-muted" role="status">
        {call.muted ? t("待机中，麦克风已静音", "On standby · muted") : t("待机中，说话即可唤醒", "On standby · speak to resume")}
      </span>}
      {stream && <WatchStatus live={live} stream={stream} />}
      {live.notice && <p role="status" className="scrollbar m-0 max-h-16 overflow-y-auto text-center text-xs text-muted [overflow-wrap:anywhere]">{live.notice}</p>}
      {call.captionsEnabled && <Captions items={call.captions} agentName={agentName} />}
    </>
  );
}

export function LiveFrameDialog({ live, frame, topic }: { live: LiveState; frame: FrameReview; topic: string }) {
  const [loaded, setLoaded] = useState<FrameReview>();
  const [failed, setFailed] = useState(false);
  const cancel = () => live.reply(frame, "cancel");
  return (
    <AppModal open size="sm" title={t("确认发送这一帧", "Confirm this frame")} onClose={cancel} hideCloseButton
      footerClassName="flex-wrap" footer={<>
        <Button variant="ghost" onPress={cancel}>{t("取消", "Cancel")}</Button>
        <Button variant="secondary" onPress={() => live.reply(frame, "text")}>{t("仅发文字", "Text only")}</Button>
        <Button isDisabled={loaded !== frame || failed} onPress={() => live.reply(frame, "send")}>{t("发送画面", "Send frame")}</Button>
      </>}>
      <p className="m-0 text-xs text-muted [overflow-wrap:anywhere]">{t("发送到", "Send to")} · {topic}</p>
      <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{frame.text}</p>
      {frame.jpeg && !failed
        ? <img src={"data:image/jpeg;base64," + frame.jpeg} className="max-h-[42dvh] w-full object-contain"
            alt={frame.source === "screen" ? t("待发送的屏幕画面", "Screen frame to send") : t("待发送的摄像头画面", "Camera frame to send")}
            onLoad={() => setLoaded(frame)} onError={() => setFailed(true)} />
        : <p className="m-0 text-sm text-muted" role="status">{frame.loading ? t("正在准备预览…", "Preparing preview…") : t("无法获取画面，可仅发送文字", "Frame unavailable. You can send text only.")}</p>}
    </AppModal>
  );
}
