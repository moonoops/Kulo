import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Popover, ProgressBar, Spinner } from "@heroui/react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { voiceApi } from "../voice/voice-api";
import { useVoiceWorkspace } from "../voice/voice-context";
import { DownloadLink, formatMediaTime, handleArrowSeek, MediaSlider, useMediaPlayback } from "./media-message";
import { useClipboardCopy } from "./message-motion";
import "../voice/voice.css";
import "./voice-message.css";

const posNum = (v?: number): v is number => v !== undefined && Number.isFinite(v) && v > 0;

export function voiceDuration(asset: Pick<ChatAttachment, "duration" | "recordedDuration">, native?: number) {
  const exact = posNum(native) ? native : posNum(asset.duration) ? asset.duration : 0;
  if (exact) return { seconds: exact, approximate: false };
  return posNum(asset.recordedDuration)
    ? { seconds: asset.recordedDuration, approximate: true }
    : { seconds: 0, approximate: false };
}

export const voiceBubbleWidth = (sec: number) =>
  Number.isFinite(sec) ? Math.round(Math.max(120, Math.min(260, 120 + sec * 2.4))) : 120;

function durationLabel(sec: number, approx: boolean): string {
  if (sec <= 0) return tr("语音", "Voice");
  const total = Math.ceil(sec);
  const min = Math.floor(total / 60);
  const label = total < 60 ? `${total}″` : `${min}′${total % 60 ? `${total % 60}″` : ""}`;
  return approx ? tr(`约 ${label}`, `About ${label}`) : label;
}

export function VoiceMessage({ asset, conversationKey: convKey }: { asset: ChatAttachment; conversationKey?: string }) {
  useI18n();
  const voice = useVoiceWorkspace();
  const trAc = useRef<AbortController | null>(null);
  const initTs = () => ({ menu: false, open: false, text: asset.transcript?.text ?? "", busy: false, error: undefined as string | undefined });
  const [ts, setTs] = useState(initTs);
  const patchTs = (p: Partial<typeof ts>) => setTs((c) => ({ ...c, ...p }));
  const { copied, copy } = useClipboardCopy((error) => patchTs({ error }));
  const { mediaRef, source, pb, toggle, seek: rawSeek, retry, mediaEvents } = useMediaPlayback<HTMLAudioElement>(asset, convKey, {
    notAllowedMsg: tr("请再点一次播放", "Click play again"),
    loadErrorMsg: tr("语音无法播放", "Unable to play voice message"),
  });
  const dur = voiceDuration(asset, pb.nativeDuration);
  const seek = (v: number | number[]) => rawSeek(v, dur.seconds);

  useEffect(() => {
    setTs(initTs());
    return () => {
      trAc.current?.abort();
      trAc.current = null;
    };
  }, [convKey, source, asset.id]);
  useEffect(() => void (asset.transcript?.text && patchTs({ text: asset.transcript.text })), [asset.transcript?.text]);

  const showTranscript = async () => {
    patchTs({ menu: false, error: undefined });
    if (ts.open || ts.text) return patchTs({ open: !ts.open });
    if (!voice?.snapshot?.asr.enabled || ts.busy) return;
    const ac = new AbortController();
    trAc.current?.abort();
    trAc.current = ac;
    patchTs({ busy: true });
    try {
      const target = convKey && !convKey.includes(":ticket:") ? { topicId: convKey } : {};
      const res = await voiceApi.transcribe({ assetId: asset.id, clientId: voice.clientId, ...target }, ac.signal);
      if (ac.signal.aborted) return;
      if (!res.transcript.text.trim()) throw new Error(tr("这段语音未能识别，请重试", "Unable to transcribe this recording. Please retry."));
      patchTs({ text: res.transcript.text, open: true });
    } catch (f) {
      if (!ac.signal.aborted) patchTs({ error: f instanceof Error ? f.message : tr("转文字失败，请重试", "Transcription failed. Please retry.") });
    } finally {
      if (trAc.current === ac) {
        trAc.current = null;
        if (!ac.signal.aborted) patchTs({ busy: false });
      }
    }
  };

  const sec = Math.ceil(dur.seconds);
  const durAria = dur.seconds > 0
    ? tr(`${dur.approximate ? "约" : ""}${sec}秒`, `${dur.approximate ? "About " : ""}${sec} seconds`)
    : tr("时长加载中", "Loading duration");
  const failure = !source ? tr("语音地址不可用", "Voice URL unavailable") : pb.error;
  const approx = dur.approximate ? tr("约 ", "About ") : "";
  const optsAria = tr("语音选项", "Voice options");
  const playAria = tr(`${pb.playing ? "暂停" : "播放"}语音，${durAria}`, `${pb.playing ? "Pause" : "Play"} voice message, ${durAria}`);
  const tsBtn = ts.open ? tr("收起文字", "Hide transcript") : ts.text ? tr("查看文字", "View transcript") : tr("转文字", "Transcribe");

  return (
    <div
      className="kulo-voice-message" data-options-open={ts.menu || undefined}
      style={{ "--voice-width": `${voiceBubbleWidth(dur.seconds)}px` } as CSSProperties}
    >
      <audio ref={mediaRef} src={source} preload="metadata" hidden aria-label={asset.name || tr("语音消息", "Voice message")} {...mediaEvents} />
      <div className="kulo-voice-row">
        <span className="kulo-voice-options-anchor">
          <Popover isOpen={ts.menu} onOpenChange={(menu) => patchTs({ menu })}>
            <Button isIconOnly variant="ghost" size="sm" aria-label={optsAria} className="kulo-voice-options-trigger">
              <KuloIcon name="more" size={18} />
            </Button>
            <Popover.Content placement="bottom end" className="kulo-voice-options">
              <Popover.Dialog aria-label={optsAria}>
                <div className="kulo-voice-position">
                  <span>{formatMediaTime(pb.time)}</span>
                  <span>{approx}{dur.seconds > 0 ? formatMediaTime(dur.seconds) : "--:--"}</span>
                </div>
                <MediaSlider
                  label={tr("语音播放位置", "Voice playback position")} max={dur.seconds || 1} step={0.1}
                  value={Math.min(pb.time, dur.seconds || 1)} onChange={seek} disabled={!pb.loaded || !dur.seconds} className="kulo-voice-seek"
                />
                {source && <DownloadLink href={source} download={asset.name} className="kulo-voice-download" label={tr("下载语音", "Download voice message")} />}
                {(voice?.snapshot?.asr.enabled || ts.text) && (
                  <Button size="sm" variant="ghost" isDisabled={ts.busy || (!ts.text && !voice?.connected)} onPress={() => void showTranscript()}>
                    {ts.busy && <Spinner size="sm" />}{tsBtn}
                  </Button>
                )}
              </Popover.Dialog>
            </Popover.Content>
          </Popover>
        </span>
        <div className="kulo-voice-surface">
          <Button
            variant="secondary" className="kulo-voice-bubble" aria-pressed={pb.playing} aria-busy={pb.buffering || undefined}
            isDisabled={!source} aria-label={playAria} onPress={toggle} onKeyDown={(e) => handleArrowSeek(e, pb.time, seek)}
          >
            <span className="kulo-voice-duration">{durationLabel(dur.seconds, dur.approximate)}</span>
            <span className="kulo-voice-sound"><KuloIcon name={pb.playing ? "pause" : "speaker"} size={pb.playing ? 20 : 22} /></span>
          </Button>
          {dur.seconds > 0 && (pb.time > 0 || pb.playing) && (
            <ProgressBar
              aria-label={tr("语音播放进度", "Voice playback progress")} size="sm" className="kulo-voice-progress"
              value={Math.min(100, Math.max(0, (pb.time / dur.seconds) * 100))}
              valueLabel={`${formatMediaTime(pb.time)} / ${approx}${formatMediaTime(dur.seconds)}`}
            >
              <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
            </ProgressBar>
          )}
        </div>
      </div>
      {ts.busy && <span className="kulo-voice-status" role="status">{tr("正在转文字", "Transcribing")}</span>}
      {ts.error && (
        <div className="kulo-voice-failure">
          <span role="alert">{ts.error}</span>
          <Button variant="ghost" size="sm" onPress={() => void showTranscript()}>{tr("重试", "Retry")}</Button>
        </div>
      )}
      {ts.open && (
        <div className="kulo-voice-transcript-expanded">
          <p tabIndex={0} aria-label={tr("文字稿", "Transcript")}>{ts.text}</p>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onPress={() => copy(ts.text)}>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</Button>
            <Button size="sm" variant="ghost" onPress={() => patchTs({ open: false })}>{tr("收起", "Collapse")}</Button>
          </div>
        </div>
      )}
      {pb.buffering && !failure && <span className="kulo-voice-status" role="status">{tr("缓冲中", "Buffering")}</span>}
      {failure && (
        <div className="kulo-voice-failure">
          <span role="status">{failure}</span>
          {source && (
            <>
              <Button variant="ghost" size="sm" onPress={() => retry(true)}>{tr("重试", "Retry")}</Button>
              <DownloadLink href={source} download={asset.name} className="kulo-voice-download" label={tr("下载", "Download")} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
