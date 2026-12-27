import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type SyntheticEvent } from "react";
import { Button, Card, Disclosure, Link, ListBox, Select, Slider } from "@heroui/react";
import { isHtmlArtifact, type ChatAttachment } from "@kulo/protocol";
import { resolveAssetUrl } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { AssetImageGallery, FileMessage, safeContentUrl, type PreviewableImage } from "./asset-preview";
import { FileIcon } from "./file-icon";
import { InlineDiagram } from "./inline-diagram";
import { listenAll } from "./message-motion";
import "./chat-content.css";

export { FileMessage } from "./asset-preview";
export { InlineDiagram } from "./inline-diagram";

const active = new Set<HTMLMediaElement>();
const positions = new Map<string, number>();
const RATES = ["0.5", "0.75", "1", "1.25", "1.5", "2"];

export function pauseOtherMedia(current?: HTMLMediaElement): void {
  for (const m of active) if (m !== current && !m.paused) m.pause();
}
export function registerMedia(m: HTMLMediaElement, key?: string): () => void {
  active.add(m);
  const save = () => {
    if (!key || (m.readyState < 1 && !m.ended)) return;
    positions.delete(key);
    const t = m.currentTime, d = m.duration;
    if (m.ended || !Number.isFinite(t) || t <= 0 || (Number.isFinite(d) && t >= d)) return;
    positions.set(key, t);
    if (positions.size > 128) positions.delete(positions.keys().next().value!);
  };
  const restore = () => {
    if (!key || m.readyState < 1) return;
    const pos = positions.get(key) ?? 0, d = m.duration;
    m.currentTime = Number.isFinite(d) && d > 0 ? Math.min(pos, Math.max(0, d - 0.05)) : pos;
  };
  const unbind = key ? listenAll([[m, "loadedmetadata", restore, true], [m, "timeupdate", save], [m, "pause", save], [m, "ended", save]]) : undefined;
  restore();
  return () => {
    m.pause();
    save();
    active.delete(m);
    unbind?.();
    if (typeof document !== "undefined" && document.pictureInPictureElement === m) {
      void document.exitPictureInPicture().catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === "InvalidStateError")) console.error("Unable to close media picture-in-picture", e);
      });
    }
  };
}
export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor(t / 60), s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m % 60).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
export function handleArrowSeek(e: { key: string; preventDefault(): void }, time: number, seek: (next: number) => void): boolean {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return false;
  e.preventDefault();
  seek(time + (e.key === "ArrowRight" ? 5 : -5));
  return true;
}
export const MediaSlider = ({ label, max = 1, step, value, onChange, disabled, className }: {
  label: string; max?: number; step: number; value: number; onChange: (v: number | number[]) => void; disabled?: boolean; className?: string;
}) => (
  <Slider aria-label={label} minValue={0} maxValue={max} step={step} value={value} onChange={onChange} isDisabled={disabled} className={className}>
    <Slider.Track><Slider.Fill /><Slider.Thumb /></Slider.Track>
  </Slider>
);
export const DownloadLink = ({ href, download, className, label }: { href: string; download?: string; className: string; label: string }) => (
  <Link href={href} download={download} target="_blank" rel="noopener noreferrer" className={className}>{label}</Link>
);
export interface MediaPlaybackState {
  loaded: boolean; playing: boolean; buffering: boolean; time: number;
  nativeDuration?: number; width: number; height: number; error?: string; errorKind: "media" | "action";
}
export function useMediaPlayback<T extends HTMLMediaElement>(
  asset: Pick<ChatAttachment, "id" | "url" | "width" | "height">, convKey: string | undefined,
  opts: { localPreview?: boolean; notAllowedMsg: string; loadErrorMsg: string },
) {
  const source = safeContentUrl(resolveAssetUrl(asset.url), opts.localPreview ?? false);
  const key = JSON.stringify([convKey ?? "", asset.id, source]);
  const mediaRef = useRef<T>(null), req = useRef(0);
  const init = (): MediaPlaybackState => ({ loaded: false, playing: false, buffering: false, time: 0, width: asset.width ?? 0, height: asset.height ?? 0, errorKind: "media" });
  const [pb, setPb] = useState(init);
  const patchPb = (p: Partial<MediaPlaybackState>) => setPb((c) => ({ ...c, ...p }));
  const stop = () => patchPb({ playing: false, buffering: false });
  useLayoutEffect(() => {
    req.current++;
    setPb(init());
  }, [source]);
  useEffect(() => {
    const m = mediaRef.current;
    if (!m) return;
    const release = registerMedia(m, key);
    return () => {
      req.current++;
      release();
    };
  }, [key]);
  const play = async () => {
    const m = mediaRef.current;
    if (!m || !source) return;
    const ticket = ++req.current;
    patchPb({ error: undefined, buffering: m.readyState < 3 });
    pauseOtherMedia(m);
    try { await m.play(); }
    catch (e) {
      if (ticket !== req.current || (e instanceof DOMException && e.name === "AbortError" && m.paused)) return;
      patchPb({ playing: false, buffering: false, errorKind: "media", error: e instanceof DOMException && e.name === "NotAllowedError" ? opts.notAllowedMsg : opts.loadErrorMsg });
    }
  };
  const toggle = () => {
    const m = mediaRef.current;
    if (!m) return;
    if (m.paused) return void play();
    req.current++;
    m.pause();
    stop();
  };
  const seek = (v: number | number[], fallbackEnd = 0) => {
    const m = mediaRef.current, end = m && Number.isFinite(m.duration) && m.duration > 0 ? m.duration : fallbackEnd;
    if (!m || !pb.loaded || end <= 0) return;
    const next = Math.min(end, Math.max(0, Array.isArray(v) ? v[0]! : v));
    m.currentTime = next;
    patchPb({ time: next });
  };
  const retry = (autoplay = false) => {
    patchPb({ error: undefined, loaded: false });
    mediaRef.current?.load();
    if (autoplay) void play();
  };
  const onMeta = ({ currentTarget: m }: SyntheticEvent<HTMLMediaElement>) => {
    const v = m as HTMLVideoElement;
    patchPb({
      time: m.currentTime, loaded: m.readyState >= 1, error: undefined,
      ...(Number.isFinite(m.duration) && m.duration > 0 ? { nativeDuration: m.duration } : {}),
      ...(v.videoWidth > 0 ? { width: v.videoWidth, height: v.videoHeight } : {}),
    });
  };
  const mediaEvents = {
    onLoadedMetadata: onMeta, onDurationChange: onMeta, onPause: stop, onEnded: stop,
    onTimeUpdate: (e: SyntheticEvent<HTMLMediaElement>) => patchPb({ time: e.currentTarget.currentTime }),
    onPlay: (e: SyntheticEvent<HTMLMediaElement>) => {
      pauseOtherMedia(e.currentTarget);
      patchPb({ playing: true, error: undefined });
    },
    onPlaying: () => patchPb({ playing: true, buffering: false, error: undefined }),
    onWaiting: () => patchPb({ buffering: true }),
    onCanPlay: () => patchPb({ buffering: false }),
    onError: () => patchPb({ playing: false, buffering: false, errorKind: "media", error: opts.loadErrorMsg }),
  };
  return { mediaRef, source, pb, patchPb, toggle, seek, retry, mediaEvents };
}

export function MediaMessage({ asset, conversationKey, onPreviewImage, localPreview = false, defaultExpanded = true, compact = false, fallbackText }: {
  asset: ChatAttachment; conversationKey?: string; onPreviewImage?: (image: PreviewableImage) => void;
  localPreview?: boolean; defaultExpanded?: boolean; compact?: boolean; fallbackText?: string;
}) {
  useI18n();
  if (asset.kind === "image") return <AssetImageGallery assets={[asset]} onPreviewImage={onPreviewImage} />;
  if (asset.kind === "file" && asset.presentation === "diagram" && isHtmlArtifact(asset)) return <InlineDiagram asset={asset} fallbackText={fallbackText} />;
  if (asset.kind !== "audio" && asset.kind !== "video") return <FileMessage asset={asset} defaultExpanded={defaultExpanded} compact={compact} onPreviewImage={onPreviewImage} />;
  return <PlayableMedia asset={asset} convKey={conversationKey} localPreview={localPreview} />;
}

const GhostBtn = (p: ComponentProps<typeof Button>) => <Button variant="ghost" size="sm" {...p} />;

function PlayableMedia({ asset, convKey, localPreview }: { asset: ChatAttachment; convKey?: string; localPreview: boolean }) {
  const vid = asset.kind === "video";
  const poster = asset.posterUrl ? safeContentUrl(resolveAssetUrl(asset.posterUrl)) : undefined;
  const captions = (asset.captions ?? []).filter((c) => safeContentUrl(c.url));
  const lastVol = useRef(1);
  const [ui, setUi] = useState({ ok: false, vol: 1, rate: "1", cc: false, native: false, pip: false, inPip: false, fs: false });
  const set = (p: Partial<typeof ui>) => setUi((c) => ({ ...c, ...p }));
  const { mediaRef, source, pb, patchPb, toggle, seek: rawSeek, retry, mediaEvents } = useMediaPlayback<HTMLVideoElement & HTMLAudioElement>(asset, convKey, {
    localPreview, notAllowedMsg: tr("请再次点击播放", "Click play again"),
    loadErrorMsg: tr("无法播放，可重试或下载原文件", "Unable to play. Retry or download the original file."),
  });
  const dur = pb.nativeDuration ?? asset.duration ?? 0;
  const seek = (v: number | number[]) => rawSeek(v, dur);
  const ratio = pb.width > 0 && pb.height > 0 ? pb.width / pb.height : 16 / 9;

  useEffect(() => {
    const m = mediaRef.current;
    if (!m) return set({ ok: true });
    set({ ok: true, pip: vid && Boolean(document.pictureInPictureEnabled && m.requestPictureInPicture), fs: vid && Boolean(document.fullscreenEnabled && m.requestFullscreen) });
    return listenAll([
      [m, "enterpictureinpicture", () => set({ inPip: true })],
      [m, "leavepictureinpicture", () => set({ inPip: false })],
      [document, "fullscreenchange", () => set({ native: document.fullscreenElement === m })],
    ]);
  }, [source, vid]);
  useEffect(() => {
    const tracks = mediaRef.current?.textTracks;
    if (tracks) for (let i = 0; i < tracks.length; i++) tracks[i]!.mode = ui.cc && i === 0 ? "showing" : "disabled";
  }, [ui.cc, pb.loaded, asset.captions]);

  const applyVol = (m: HTMLMediaElement, next?: number, mute = false) => {
    if (mute) {
      const unmute = m.muted || m.volume === 0;
      if (!unmute) lastVol.current = m.volume;
      m.muted = !unmute;
      if (unmute) m.volume = lastVol.current;
    } else if (next !== undefined) m.muted = (m.volume = next) === 0;
    const vol = m.muted ? 0 : m.volume;
    if (vol > 0) lastVol.current = vol;
    set({ vol });
  };
  const evs = {
    ...mediaEvents,
    onVolumeChange: (e: SyntheticEvent<HTMLMediaElement>) => applyVol(e.currentTarget),
    onRateChange: (e: SyntheticEvent<HTMLMediaElement>) => set({ rate: String(e.currentTarget.playbackRate) }),
  };
  const runAction = async (fn: () => Promise<void>, fallback: string, onFail?: () => void) => {
    patchPb({ error: undefined });
    try {
      await fn();
    } catch {
      onFail?.();
      patchPb({ errorKind: "action", error: fallback });
    }
  };
  const rates = [...new Set([...RATES, ui.rate])].sort((a, b) => +a - +b);
  const style = vid ? ({ "--kulo-media-width": `${ratio < 1 ? Math.max(200, Math.round(400 * ratio)) : 480}px` } as CSSProperties) : undefined;
  const speedAria = tr("播放速度", "Playback speed");
  const trn = asset.transcript;
  const togglePip = () => {
    const m = mediaRef.current;
    if (!m) return;
    void runAction(
      () => (document.pictureInPictureElement === m ? document.exitPictureInPicture() : m.requestPictureInPicture().then(() => undefined)),
      tr("画中画暂不可用", "Picture in picture unavailable"),
    );
  };
  const enterFs = () => void runAction(() => {
    set({ native: true });
    return mediaRef.current!.requestFullscreen();
  }, tr("无法进入全屏", "Unable to enter full screen"), () => set({ native: false }));

  return (
    <Card variant="secondary" className={`kulo-chat-media ${vid ? "kulo-chat-video" : "kulo-chat-audio"}`} style={style}>
      {vid && (
        <div className="kulo-chat-video-stage" style={{ aspectRatio: String(ratio) }}>
          <video
            ref={mediaRef} src={source} poster={poster} preload="metadata" playsInline controls={!ui.ok || ui.native} aria-label={asset.name} tabIndex={0} {...evs}
            onKeyDown={(e) => {
              if (ui.ok && !ui.native && !handleArrowSeek(e, pb.time, seek) && (e.key === " " || e.key === "k")) {
                e.preventDefault();
                toggle();
              }
            }}
          >
            {captions.map((c) => <track key={c.url} kind="captions" src={resolveAssetUrl(c.url)} label={c.label} srcLang={c.language} />)}
          </video>
        </div>
      )}
      <Card.Header className="kulo-chat-media-header">
        <FileIcon file={asset} size={36} />
        <div className="kulo-chat-media-heading">
          <span className="kulo-chat-media-kind">{vid ? tr("视频", "Video") : tr("音频", "Audio")}</span>
          <Card.Title className="kulo-chat-media-title kulo-chat-truncate">{asset.name}</Card.Title>
        </div>
        {source && <DownloadLink href={source} download={asset.name} className="kulo-chat-download-link" label={tr("下载", "Download")} />}
      </Card.Header>
      <Card.Content className="kulo-chat-media-content">
        {!vid && <audio ref={mediaRef} src={source} preload="metadata" controls={!ui.ok} hidden={ui.ok} aria-label={asset.name} {...evs} />}
        {ui.ok && (
          <>
            <div className="kulo-chat-playback-row">
              <Button variant="primary" isIconOnly aria-label={pb.playing ? tr("暂停", "Pause") : tr("播放", "Play")} isDisabled={!source} onPress={toggle}>
                <KuloIcon name={pb.playing ? "pause" : "play"} size={22} />
              </Button>
              <div className="kulo-chat-timeline">
                <MediaSlider
                  label={vid ? tr("视频播放位置", "Video playback position") : tr("音频播放位置", "Audio playback position")}
                  max={dur || 1} step={0.1} value={Math.min(pb.time, dur || 1)} onChange={seek} disabled={!pb.loaded || !dur} className="kulo-chat-seek"
                />
                <div className="kulo-chat-time-row">
                  <span>{formatMediaTime(pb.time)}</span>
                  <span role={pb.buffering ? "status" : undefined}>{pb.buffering ? tr("缓冲中", "Buffering") : dur > 0 ? formatMediaTime(dur) : "--:--"}</span>
                </div>
              </div>
            </div>
            <div className="kulo-chat-media-options">
              <Select aria-label={speedAria} value={ui.rate} variant="primary" className="kulo-chat-rate" onChange={(v) => {
                if (v === null) return;
                set({ rate: String(v) });
                if (mediaRef.current) mediaRef.current.playbackRate = Number(v);
              }}>
                <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                <Select.Popover>
                  <ListBox aria-label={speedAria}>
                    {rates.map((v) => <ListBox.Item key={v} id={v} textValue={`${v}×`} className="kulo-chat-rate-option">{v}×<ListBox.ItemIndicator /></ListBox.Item>)}
                  </ListBox>
                </Select.Popover>
              </Select>
              <div className="kulo-chat-volume">
                <GhostBtn aria-label={ui.vol === 0 ? tr("取消静音", "Unmute") : tr("静音", "Mute")} aria-pressed={ui.vol === 0} onPress={() => mediaRef.current && applyVol(mediaRef.current, undefined, true)}>
                  {ui.vol === 0 ? tr("静音", "Mute") : tr("音量", "Volume")}
                </GhostBtn>
                <MediaSlider label={tr("音量", "Volume")} step={0.01} value={ui.vol} onChange={(v) => mediaRef.current && applyVol(mediaRef.current, Array.isArray(v) ? v[0]! : v)} />
              </div>
              {vid && (
                <div className="kulo-chat-actions kulo-chat-video-actions">
                  {captions.length > 0 && <GhostBtn aria-pressed={ui.cc} onPress={() => set({ cc: !ui.cc })}>{tr("字幕", "Captions")}</GhostBtn>}
                  {ui.pip && <GhostBtn isDisabled={!pb.loaded} aria-pressed={ui.inPip} onPress={togglePip}>{ui.inPip ? tr("退出画中画", "Exit picture in picture") : tr("画中画", "Picture in picture")}</GhostBtn>}
                  {ui.fs && <GhostBtn isDisabled={!pb.loaded} onPress={enterFs}>{tr("全屏", "Full screen")}</GhostBtn>}
                </div>
              )}
            </div>
          </>
        )}
        {(!source || pb.error) && (
          <div className="kulo-chat-media-error" role="status">
            <span>{source ? pb.error : tr("媒体地址不可用", "Media URL unavailable")}</span>
            {source && pb.errorKind === "media" && <Button variant="secondary" size="sm" onPress={() => retry()}>{tr("重试", "Retry")}</Button>}
          </div>
        )}
      </Card.Content>
      {trn && (
        <Card.Footer className="kulo-chat-transcript-footer">
          {trn.text ? (
            <Disclosure className="kulo-chat-transcript">
              <Disclosure.Heading><GhostBtn slot="trigger" className="kulo-chat-transcript-trigger"><span>{tr("文字稿", "Transcript")}</span><Disclosure.Indicator /></GhostBtn></Disclosure.Heading>
              <Disclosure.Content>
                <Disclosure.Body className="kulo-chat-transcript-body">
                  {trn.segments?.length
                    ? trn.segments.map((s, i) => <div key={`${s.start}-${i}`} className="kulo-chat-transcript-cue"><GhostBtn isDisabled={!pb.loaded} onPress={() => seek(s.start)}>{formatMediaTime(s.start)}</GhostBtn><span>{s.text}</span></div>)
                    : <p>{trn.text}</p>}
                </Disclosure.Body>
              </Disclosure.Content>
            </Disclosure>
          ) : <span className="kulo-chat-meta" role="status">{trn.status === "processing" ? tr("文字稿生成中", "Preparing transcript") : tr("文字稿不可用", "Transcript unavailable")}</span>}
        </Card.Footer>
      )}
    </Card>
  );
}
