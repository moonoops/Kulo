import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent, type ComponentProps, type DragEvent, type KeyboardEvent, type ReactNode, type RefObject,
} from "react";
import { Button, Dropdown, Label, ProgressBar, Spinner, TextArea, Tooltip } from "@heroui/react";
import { parseBtwCommand, redactSecrets, type ChatAttachment, type ChatReplyReference, type TopicCollaboration } from "@kulo/protocol";
import { useFocusRing } from "react-aria";
import { AssetImageGallery, AssetPreview, formatAssetSize, resolveImageThumbUrl, type PreviewableImage } from "./features/chat/asset-preview";
import { useComposerMentions } from "./features/chat/composer-mentions";
import type { DraftChange, DraftMention } from "./features/chat/workspace-draft";
import { DirectEffortMenu } from "./features/chat/effort-menu";
import { chooseAIButton, FirstChatAIButton, type FirstChatSetup } from "./features/chat/first-chat-ai";
import { FileIcon } from "./features/chat/file-icon";
import { formatMediaTime, MediaMessage } from "./features/chat/media-message";
import { MessageReply } from "./features/chat/message-actions";
import type { ComposerDeviceJoin } from "./features/chat/use-chat-submission";
import { MicrophoneGlyph, RecordingStopGlyph, RecordingWaveform, useVoiceRecorder, type TranscribeVoice } from "./features/chat/voice-recorder";
import { hasBlockingOverlay, isComposingKeyboardEvent } from "./features/shortcuts/shortcuts";
import { requestSystemPermissionHelp } from "./features/system-permissions/system-permissions";
import { VoiceCallPicker } from "./features/voice/voice-call-picker";
import { callTitle, reselectMessage } from "./features/voice/voice-call-target";
import { CallStatusIcon } from "./features/voice/call-status-icon";
import type { VoiceCallMode, VoiceCallTarget } from "./features/voice/use-voice-call";
import { useVoiceWorkspace } from "./features/voice/voice-context";
import { kuloRest, resolveAssetUrl } from "./kulo-api";
import { useKuloAppearance } from "./kulo-appearance";
import { translate as tr, useI18n } from "./kulo-i18n";
import { KuloIcon } from "./kulo-icon";
import { generateClientId } from "./lib/async-hooks";
import "./features/chat/composer-media.css";
import "./features/chat/chat-ui.css";

export type { PreviewableImage } from "./features/chat/asset-preview";
export type ComposerAction = "stop" | "configure" | "call" | "send";
export interface ComposerActionState { busy: boolean; canStop: boolean; allowBusySend?: boolean; needsConfiguration: boolean; hasPayload: boolean; hasAttachments: boolean; canCall: boolean }
export interface ResolvedComposerActions { primary: ComposerAction; showStop: boolean }
export function resolveComposerActions(s: ComposerActionState): ResolvedComposerActions {
  const { busy, canStop, allowBusySend = true, needsConfiguration, hasPayload, hasAttachments, canCall } = s;
  const hasAny = hasPayload || hasAttachments;
  if (busy) return needsConfiguration ? { primary: canStop ? "stop" : "configure", showStop: false } : allowBusySend && hasAny ? { primary: "send", showStop: canStop } : { primary: canStop ? "stop" : "send", showStop: false };
  return { primary: needsConfiguration ? "configure" : !hasAny && canCall ? "call" : "send", showStop: false };
}
export const resolveComposerAction = (s: ComposerActionState): ComposerAction => resolveComposerActions(s).primary;

interface ComposerKey { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }
export const isMacComposerPlatform = (p: string): boolean => /Mac|iPhone|iPad|iPod/i.test(p);
export function composerEnterAction(e: ComposerKey, platform: string): "send" | "newline" | undefined {
  if (e.key !== "Enter" || e.metaKey) return undefined;
  if (e.shiftKey) return !e.ctrlKey && !e.altKey ? "newline" : undefined;
  if (isMacComposerPlatform(platform) ? e.altKey && !e.ctrlKey : e.ctrlKey && !e.altKey) return "newline";
  return !e.ctrlKey && !e.altKey ? "send" : undefined;
}
export const insertComposerNewline = (text: string, start: number, end: number) => ({ text: `${text.slice(0, start)}\n${text.slice(end)}`, caret: start + 1 });
export function handleComposerEnter(
  e: ComposerKey & { currentTarget: HTMLTextAreaElement; preventDefault(): void }, fallback: string, onNewline: (text: string) => void, onSend: () => void,
): boolean {
  const act = composerEnterAction(e, typeof navigator !== "undefined" ? navigator.platform : "");
  if (!act) return false;
  e.preventDefault();
  if (act === "send") {
    onSend();
    return true;
  }
  const el = e.currentTarget;
  const val = typeof el.value === "string" ? el.value : fallback;
  const next = insertComposerNewline(val, el.selectionStart ?? val.length, el.selectionEnd ?? val.length);
  onNewline(next.text);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => void (el.isConnected && el.value === next.text && el.setSelectionRange(next.caret, next.caret)));
  return true;
}

export const composerPlaceholder = () => tr("描述你的想法，提出你的问题···", "Describe your ideas, ask your questions…");
const RASTER = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const MIME_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg" };
const MIB = 1024 * 1024;
const DEF_LIM = { imageBytes: 25 * MIB, audioBytes: 50 * MIB, videoBytes: 250 * MIB, fileBytes: 25 * MIB, messageBytes: 300 * MIB, maxAttachments: 16 };
type Kind = ChatAttachment["kind"];
export interface DraftAttachment {
  localId: string; status: "uploading" | "ready" | "error"; name: string; mimeType: string; size: number;
  kind: Kind; previewUrl?: string; attachment?: ChatAttachment; progress?: number; duration?: number; error?: string;
}
interface UploadSrc { file: File; topicKey: string; ctrl?: AbortController; gen: number; stopProbe?: () => void; url?: string }

const baseMime = (t?: string) => (t || "").split(";")[0]!.trim().toLowerCase();
export function draftFileKind(file: Pick<File, "type" | "name">): Kind {
  const m = baseMime(file.type);
  if (RASTER.has(m) || (!m && /\.(png|jpe?g|webp|gif)$/i.test(file.name))) return "image";
  if (m.startsWith("audio/") || (!m && /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(file.name))) return "audio";
  if (m.startsWith("video/") || (!m && /\.(mp4|webm|mov|mkv|m4v|ogv)$/i.test(file.name))) return "video";
  return "file";
}
export const formatByteSize = (b: number): string => formatAssetSize(b) || "0 B";

function validateAtt(size: number, kind: Kind, idx: number, prev: number, lim: typeof DEF_LIM): string | undefined {
  if (!size) return tr("文件为空，请选择有内容的文件", "The file is empty. Choose a file with content.");
  const max = lim[`${kind}Bytes`];
  if (idx >= lim.maxAttachments) return tr(`每条消息最多 ${lim.maxAttachments} 个附件`, `Up to ${lim.maxAttachments} attachments per message`);
  if (size > max) return tr(`文件过大，最大支持 ${formatByteSize(max)}`, `File too large. Maximum size: ${formatByteSize(max)}`);
  return prev + size > lim.messageBytes ? tr(`附件总量不能超过 ${formatByteSize(lim.messageBytes)}`, `Total attachment size cannot exceed ${formatByteSize(lim.messageBytes)}`) : undefined;
}
function probeDuration(kind: "audio" | "video", url: string, receive: (s: number) => void): () => void {
  const m = document.createElement(kind);
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    Object.assign(m, { onloadedmetadata: null, onerror: null });
    m.removeAttribute("src");
    m.load();
  };
  const timer = setTimeout(stop, 15_000);
  Object.assign(m, {
    preload: "metadata", onerror: stop, src: url,
    onloadedmetadata: () => {
      if (Number.isFinite(m.duration) && m.duration > 0) receive(m.duration);
      stop();
    },
  });
  m.load();
  return stop;
}
function attStatus(i: DraftAttachment): string | undefined {
  if (i.status === "error") return i.error;
  const pct = i.progress !== undefined ? `${i.progress}%` : "";
  if (i.kind === "image" && i.status === "uploading") return i.progress === 100 ? tr("处理中", "Processing") : pct || tr("上传中", "Uploading");
  const up = i.status === "uploading" ? (i.progress === 100 ? tr("正在处理…", "Processing…") : tr(`上传中${pct ? ` ${pct}` : "…"}`, `Uploading${pct ? ` ${pct}` : "…"}`)) : undefined;
  return [formatByteSize(i.size), i.duration !== undefined ? formatMediaTime(i.duration) : undefined, up].filter(Boolean).join(" · ");
}
function disposeSrc(s?: UploadSrc): void {
  s?.ctrl?.abort();
  s?.stopProbe?.();
  if (s?.url) URL.revokeObjectURL(s.url);
}

type CheckUploadTarget = () => void | { projectId: string; topicId?: string };
export function useTopicAttachments() {
  useI18n();
  const [byTopic, setByTopic] = useState<Record<string, DraftAttachment[]>>({});
  const rt = useRef({ state: byTopic, sources: new Map<string, UploadSrc>(), lim: DEF_LIM, mounted: true });
  useEffect(() => {
    const r = rt.current;
    r.mounted = true;
    return () => {
      r.mounted = false;
      for (const s of r.sources.values()) disposeSrc(s);
      r.sources.clear();
    };
  }, []);
  const ops = useMemo(() => {
    const r = rt.current;
    const setList = (key: string, fn: (list: DraftAttachment[]) => DraftAttachment[] | undefined) => {
      const next = r.mounted ? fn(r.state[key] ?? []) : undefined;
      if (!next) return;
      r.state = { ...r.state, [key]: next };
      setByTopic(r.state);
    };
    const patch = (key: string, id: string, diff: Partial<DraftAttachment>) =>
      setList(key, (l) => (l.some((i) => i.localId === id) ? l.map((i) => (i.localId === id ? { ...i, ...diff } : i)) : undefined));
    const release = (id: string) => {
      disposeSrc(r.sources.get(id));
      r.sources.delete(id);
    };
    const upload = async (id: string, checkTarget?: CheckUploadTarget) => {
      const s = r.sources.get(id);
      const cur = s ? r.state[s.topicKey]?.find((i) => i.localId === id) : undefined;
      if (!s || !cur) return;
      s.ctrl?.abort();
      const ctrl = new AbortController();
      const gen = ++s.gen;
      s.ctrl = ctrl;
      const alive = () => r.sources.get(id) === s && s.gen === gen && !ctrl.signal.aborted;
      patch(s.topicKey, id, { status: "uploading", progress: 0, error: undefined });
      try {
        checkTarget?.();
        if (!s.file.size) throw new Error(validateAtt(0, cur.kind, 0, 0, r.lim));
        const { limits } = await kuloRest.ensureMediaSession();
        if (!alive()) return;
        r.lim = limits;
        const list = r.state[s.topicKey] ?? [];
        const idx = list.findIndex((i) => i.localId === id);
        const prev = list.slice(0, idx).filter((i) => i.status !== "error").reduce((n, i) => n + i.size, 0);
        const err = validateAtt(s.file.size, cur.kind, idx, prev, limits);
        if (err) throw new Error(err);
        checkTarget?.();
        const up = await kuloRest.uploadFile(s.file, cur.name, {
          signal: ctrl.signal, checkTarget,
          onProgress: (n, tot) => void (alive() && patch(s.topicKey, id, { progress: tot > 0 ? Math.min(100, Math.round((n / tot) * 100)) : undefined })),
        });
        if (alive()) patch(s.topicKey, id, { ...up, status: "ready", progress: 100, attachment: up, error: undefined });
      } catch (e) {
        if (alive()) patch(s.topicKey, id, { status: "error", error: e instanceof Error ? e.message : tr("上传失败", "Upload failed") });
      } finally {
        if (s.gen === gen) s.ctrl = undefined;
      }
    };
    return {
      enqueueFiles: (key: string, input: FileList | File[], checkTarget?: CheckUploadTarget) => {
        const files = [...input].filter(Boolean);
        if (!files.length) return;
        const prev = r.state[key] ?? [];
        let total = prev.reduce((n, i) => n + i.size, 0);
        const created = files.map((file, idx): DraftAttachment => {
          const [localId, kind] = [generateClientId("draft"), draftFileKind(file)];
          const previewUrl = kind !== "file" ? URL.createObjectURL(file) : undefined;
          const error = validateAtt(file.size, kind, prev.length + idx, total, r.lim);
          if (!error) total += file.size;
          r.sources.set(localId, { file, topicKey: key, gen: 0, url: previewUrl });
          const mime = baseMime(file.type);
          const ext = MIME_EXT[mime];
          return { localId, status: error ? "error" : "uploading", name: file.name?.trim() || `attachment-${Date.now()}${ext ? `.${ext}` : ""}`, mimeType: mime || "application/octet-stream", size: file.size, kind, previewUrl, progress: 0, error };
        });
        setList(key, (cur) => [...cur, ...created]);
        for (const d of created) {
          if (d.previewUrl && (d.kind === "audio" || d.kind === "video")) r.sources.get(d.localId)!.stopProbe = probeDuration(d.kind, d.previewUrl, (duration) => patch(key, d.localId, { duration }));
          if (d.status === "uploading") void upload(d.localId, checkTarget);
        }
      },
      removeAttachment: (key: string, id: string) => {
        release(id);
        setList(key, (cur) => cur.filter((i) => i.localId !== id));
      },
      cancelAttachment: (key: string, id: string) => {
        const s = r.sources.get(id);
        if (!s || s.topicKey !== key) return;
        s.ctrl?.abort();
        Object.assign(s, { gen: s.gen + 1, ctrl: undefined });
        patch(key, id, { status: "error", error: tr("上传已取消", "Upload cancelled") });
      },
      retryAttachment: (key: string, id: string, checkTarget?: CheckUploadTarget) => void (r.sources.get(id)?.topicKey === key && upload(id, checkTarget)),
      clearAttachments: (key: string) => {
        for (const i of r.state[key] ?? []) release(i.localId);
        setList(key, () => []);
      },
      restoreAttachments: (key: string, items: DraftAttachment[]) => {
        if (!items.length) return;
        setList(key, (cur) => {
          const seen = new Set(cur.map((i) => i.localId));
          return [...cur, ...items.filter((i) => !seen.has(i.localId)).map((i) => ({ ...i, previewUrl: r.sources.get(i.localId)?.url }))];
        });
      },
    };
  }, []);
  const getAttachments = useCallback((key: string): DraftAttachment[] => byTopic[key] ?? [], [byTopic]);
  return { getAttachments, ...ops };
}

export interface KuloComposerProps {
  chatEfforts?: boolean;
  draftText: string; draftRevision?: number; onDraftTextChange: DraftChange;
  draftMentions?: DraftMention[]; mentionGroup?: TopicCollaboration;
  attachments: readonly DraftAttachment[]; onEnqueueFiles: (files: FileList | File[]) => void;
  onRemoveAttachment: (localId: string) => void; onRetryAttachment?: (localId: string) => void;
  onCancelAttachment?: (localId: string) => void; onPreviewImage?: (image: PreviewableImage) => void;
  onSubmit: () => void; onAbort?: () => void; busy?: boolean; connected: boolean; canQueueMessages?: boolean;
  placeholder?: string; textareaRef?: RefObject<HTMLTextAreaElement | null>; allowAttachments?: boolean;
  fileAccept?: string; inputDisabled?: boolean;
  allowVoice?: boolean; isSendDisabled?: boolean;
  firstChat?: FirstChatSetup; onConfigure?: () => void; conversationKey?: string; onTranscribeVoice?: TranscribeVoice;
  voiceCallTarget?: VoiceCallTarget; onResolveVoiceCallTarget?: () => Promise<VoiceCallTarget>;
  voiceScope?: string; checkVoiceTarget?: VoiceCallTarget["checkTarget"];
  onOpenCall?: () => void; onConfigureVoice?: () => void; replyTo?: ChatReplyReference;
  onCancelReply?: () => void; deviceJoin?: ComposerDeviceJoin;
}

const CtrlBtn = ({ className = "kulo-composer-button kulo-composer-control", variant = "tertiary", ...rest }: ComponentProps<typeof Button>) => (
  <Button isIconOnly variant={variant} className={className} {...rest} />
);
const ErrorBar = ({ message, dismissLabel, onDismiss, action, phase }: { message?: string; dismissLabel: string; onDismiss: () => void; action?: ReactNode; phase?: string }) => (
  <div className="kulo-composer-voice-status" data-phase={phase} role={phase ? undefined : "alert"}>
    <span className="text-danger" role={phase ? "alert" : undefined}>{message}</span>
    {action}
    <CtrlBtn size="sm" variant="ghost" className="" aria-label={dismissLabel} onPress={onDismiss}><KuloIcon name="close" size={16} /></CtrlBtn>
  </div>
);

export function KuloComposer(p: KuloComposerProps) {
  useI18n();
  const {
    busy = false, canQueueMessages = p.connected, placeholder = composerPlaceholder(),
    allowAttachments = true, fileAccept, inputDisabled = false, isSendDisabled = false, allowVoice = true,
  } = p;
  const voiceWs = useVoiceWorkspace();
  const [callActive, call] = [Boolean(voiceWs?.call.active), voiceWs?.call.call];
  const fileInputRef = useRef<HTMLInputElement>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  const voiceBtnRef = useRef<HTMLButtonElement>(null);
  const localRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = p.textareaRef ?? localRef;

  const [draft, setDraft] = useState(p.draftText);
  const [draftMentions, setDraftMentions] = useState(p.draftMentions);
  const [ui, setUi] = useState<{ drag: boolean; prep: boolean; err?: string; choosing?: boolean }>({ drag: false, prep: false });
  const rt = useRef({ synced: { t: p.draftText, r: p.draftRevision, k: p.conversationKey }, onChange: p.onDraftTextChange, dragDepth: 0, composing: false, callOp: 0, draft, draftMentions });
  Object.assign(rt.current, { onChange: p.onDraftTextChange, draft, draftMentions });
  if (rt.current.synced.t !== p.draftText || rt.current.synced.r !== p.draftRevision || rt.current.synced.k !== p.conversationKey) {
    const reset = rt.current.synced.r !== p.draftRevision || rt.current.synced.k !== p.conversationKey || draft !== p.draftText;
    rt.current.synced = { t: p.draftText, r: p.draftRevision, k: p.conversationKey };
    if (draft !== p.draftText) setDraft(p.draftText);
    if (reset && draftMentions !== p.draftMentions) setDraftMentions(p.draftMentions);
  }
  const updateDraft: DraftChange = (next, picks) => {
    rt.current.draft = next;
    rt.current.draftMentions = picks?.length ? picks : undefined;
    setDraft(next);
    setDraftMentions(rt.current.draftMentions);
    if (picks?.length) rt.current.onChange(next, picks);
    else rt.current.onChange(next);
  };
  const [shownDraft, joining] = [p.deviceJoin?.preview ?? draft, p.deviceJoin?.phase === "joining"];
  const { chatFontSize } = useKuloAppearance();
  const { focusProps, isFocusVisible } = useFocusRing({ within: true });
  const focusInput = (unblockedOnly = false) => {
    const blocked = () => unblockedOnly && typeof document !== "undefined" && hasBlockingOverlay(document);
    if (!blocked()) requestAnimationFrame(() => void (!blocked() && inputRef.current?.focus({ preventScroll: true })));
  };
  const setChoosing = (choosing: boolean) => {
    setUi((c) => ({ ...c, choosing }));
    if (!choosing) requestAnimationFrame(() => focusInput(true));
  };
  const configure = p.firstChat ? () => setChoosing(true) : p.onConfigure;
  useEffect(() => {
    if (ui.choosing && !p.firstChat) setChoosing(false);
  }, [ui.choosing, p.firstChat]);

  const voice = useVoiceRecorder(p.conversationKey, p.onTranscribeVoice, (text) => {
    const cur = rt.current.draft;
    updateDraft(`${cur}${cur && !/\s$/.test(cur) ? "\n" : ""}${text}`, rt.current.draftMentions);
    focusInput();
  });
  const [isRec, isTrans] = [voice.phase === "recording", voice.phase === "transcribing"];
  const voiceActive = allowVoice && (voice.phase === "requesting" || isRec || isTrans);
  const callCfg = Boolean(voiceWs?.snapshot?.call.enabled && voiceWs.snapshot.call.hasCredential);
  const callDisabled = !callActive && (!p.connected || Boolean(voiceWs?.loading) || Boolean(voiceWs?.recordingActive) || voiceActive || ui.prep || busy);
  const groupRevision = p.voiceCallTarget?.groupRevision;
  const returnLabel = call?.muted ? tr("返回通话（已静音）", "Return to call (muted)") : tr("返回通话", "Return to call");
  const callLabel = callActive ? (call?.target?.callee ? `${returnLabel} · ${callTitle(call.target)}` : returnLabel)
    : callCfg ? tr("语音通话", "Voice call") : tr("设置语音通话", "Set up voice calls");

  const openCall = async (mode: VoiceCallMode = "audio", callee?: VoiceCallTarget["callee"]) => {
    if (!voiceWs || (!p.voiceCallTarget && !p.onResolveVoiceCallTarget) || callDisabled) return;
    if (callActive) {
      voiceWs.call.expand();
      return p.onOpenCall?.();
    }
    if (!callCfg) return p.onConfigureVoice?.();
    const op = ++rt.current.callOp;
    let cancelled = false;
    const onVisibility = () => { if (document.hidden) cancelled = true; };
    const resolvingVideo = mode === "video" && p.onResolveVoiceCallTarget;
    if (resolvingVideo) document.addEventListener("visibilitychange", onVisibility);
    setUi((c) => ({ ...c, prep: true, err: undefined }));
    try {
      const target = p.onResolveVoiceCallTarget ? await p.onResolveVoiceCallTarget() : p.voiceCallTarget!;
      if (cancelled || rt.current.callOp !== op) return;
      if (callee && (target.topicId !== p.voiceCallTarget?.topicId || target.groupRevision !== groupRevision)) throw new Error(reselectMessage());
      p.onOpenCall?.();
      await voiceWs.call.start({ ...target, ...(callee ? { callee } : {}), checkTarget: p.checkVoiceTarget }, mode);
    } catch (e) {
      if (rt.current.callOp === op) setUi((c) => ({ ...c, err: redactSecrets(e instanceof Error ? e.message : tr("无法开始通话，请重试", "Could not start the call. Try again")) }));
    } finally {
      if (resolvingVideo) document.removeEventListener("visibilitychange", onVisibility);
      if (rt.current.callOp === op) setUi((c) => ({ ...c, prep: false }));
    }
  };

  useEffect(() => {
    setUi({ drag: false, prep: false });
    rt.current.dragDepth = 0;
    return () => void rt.current.callOp++;
  }, [p.conversationKey, p.voiceScope, p.voiceCallTarget?.topicId, groupRevision]);
  useEffect(() => {
    if (!p.onTranscribeVoice) return;
    voiceWs?.setRecordingActive(voiceActive);
    return () => voiceWs?.setRecordingActive(false);
  }, [p.onTranscribeVoice, voiceActive, voiceWs?.setRecordingActive]);
  useEffect(() => void (voiceActive && voiceBtnRef.current?.focus({ preventScroll: true })), [voiceActive]);

  const voiceTimeId = useId();
  const chatEfforts = !!p.chatEfforts && !voiceActive && !p.deviceJoin && !configure && !parseBtwCommand(shownDraft).matched;
  const mentions = useComposerMentions(chatEfforts, inputRef, shownDraft, updateDraft, p.conversationKey, draftMentions, p.mentionGroup, p.draftRevision);
  const discardVoice = () => {
    voice.discard();
    requestAnimationFrame(() => micRef.current?.focus({ preventScroll: true }));
  };
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      const s = getComputedStyle(el);
      const minH = parseFloat(s.minHeight);
      const pad = parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth);
      el.style.height = `${Math.min(parseFloat(s.maxHeight), Math.max(minH, el.value ? el.scrollHeight + pad : minH))}px`;
    };
    fit();
    if (typeof ResizeObserver !== "function") return;
    let w = el.clientWidth;
    const obs = new ResizeObserver(() => {
      if (el.clientWidth === w) return;
      w = el.clientWidth;
      fit();
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [mentions.value, chatFontSize, voiceActive, inputRef]);

  const uploading = p.attachments.filter((i) => i.status === "uploading").length;
  const hasPayload = draft.trim().length > 0 || p.attachments.some((i) => i.status === "ready" && i.attachment);
  const canSend = p.deviceJoin
    ? !voiceActive && !inputDisabled && (p.deviceJoin.phase === "preview" || p.deviceJoin.phase === "retry")
    : !inputDisabled && canQueueMessages && !isSendDisabled && !mentions.saving && !configure && !voiceActive && !uploading && !p.attachments.some((i) => i.status === "error") && hasPayload;
  const { primary: action, showStop } = p.deviceJoin ? { primary: "send" as const, showStop: false } : resolveComposerActions({
    busy, canStop: Boolean(p.onAbort), allowBusySend: !isSendDisabled && !mentions.saving, needsConfiguration: Boolean(configure),
    hasPayload, hasAttachments: p.attachments.length > 0, canCall: Boolean(allowVoice && voiceWs && (callCfg || callActive) && (p.voiceCallTarget || p.onResolveVoiceCallTarget)),
  });
  const [stopLbl, addAttLbl] = [tr("停止生成", "Stop generating"), tr("添加附件", "Add attachment")];
  const actionLbl = p.deviceJoin
    ? (joining ? tr("正在接入", "Joining") : p.deviceJoin.phase === "retry" ? tr("重试接入", "Retry joining") : p.deviceJoin.sameHost ? tr("打开主会话", "Open main chat") : tr("接入主 Kulo", "Join host Kulo"))
    : action === "stop" ? stopLbl : action === "call" ? callLabel : tr("发送", "Send");
  const abortBtn = () => {
    p.onAbort?.();
    focusInput(true);
  };
  const cancelJoin = () => {
    p.deviceJoin?.cancel();
    focusInput();
  };

  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (inputDisabled || e.nativeEvent.isComposing || rt.current.composing || e.keyCode === 229 || joining) return;
    if (mentions.handleKey(e, composerEnterAction(e, platform))) return;
    handleComposerEnter(e, shownDraft, updateDraft, () => {
      if (canSend) p.onSubmit();
      else if (configure && !voiceActive && !p.deviceJoin && (hasPayload || p.attachments.length > 0)) configure();
    });
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (inputDisabled) return;
    const cb = e.clipboardData;
    const fromItems = [...(cb.items ?? [])].filter((i) => i.kind === "file").map((i) => i.getAsFile());
    const files = (fromItems.length ? fromItems : [...(cb.files ?? [])]).filter((f): f is File => Boolean(f && f.size > 0));
    if (!files.length) return;
    if (!cb.getData("text/plain")) e.preventDefault();
    p.onEnqueueFiles(files);
  };
  const onDrag = (kind: "enter" | "over" | "leave" | "drop") => (!allowAttachments || inputDisabled) ? undefined : (e: DragEvent<HTMLDivElement>) => {
    if (kind === "drop") {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      rt.current.dragDepth = 0;
      setUi((c) => ({ ...c, drag: false }));
      return p.onEnqueueFiles(e.dataTransfer.files);
    }
    if (![...(e.dataTransfer.types ?? [])].includes("Files")) return;
    e.preventDefault();
    if (kind === "over") e.dataTransfer.dropEffect = "copy";
    rt.current.dragDepth = Math.max(0, rt.current.dragDepth + (kind === "enter" ? 1 : kind === "leave" ? -1 : 0));
    setUi((c) => ({ ...c, drag: kind !== "leave" || rt.current.dragDepth > 0 }));
  };

  const primaryCls = [
    "kulo-composer-button", action === "call" && "kulo-composer-call", action === "send" && "kulo-composer-send",
    (action === "call" || (action === "send" && !canSend)) && "kulo-composer-control",
  ].filter(Boolean).join(" ");

  return (
    <div
      {...focusProps} className="kulo-composer" data-disabled={inputDisabled || undefined} data-drag-active={ui.drag || undefined} data-keyboard-focus={isFocusVisible || undefined}
      onDragEnter={onDrag("enter")} onDragOver={onDrag("over")} onDragLeave={onDrag("leave")} onDrop={onDrag("drop")}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented || rt.current.composing || isComposingKeyboardEvent(e)) return;
        if (!voiceActive && !(p.deviceJoin && !joining) && !(p.replyTo && p.onCancelReply)) return;
        e.preventDefault();
        if (voiceActive) discardVoice();
        else if (p.deviceJoin) cancelJoin();
        else {
          p.onCancelReply?.();
          focusInput();
        }
      }}
    >
      {allowAttachments && !inputDisabled && (
        <input ref={fileInputRef} type="file" multiple accept={fileAccept} hidden onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) p.onEnqueueFiles(files);
        }} />
      )}
      {p.replyTo && (
        <div className="kulo-composer-reply">
          <MessageReply reply={p.replyTo} />
          {p.onCancelReply && (
            <CtrlBtn size="sm" variant="ghost" className="kulo-composer-reply-cancel" aria-label={tr("取消回复", "Cancel reply")} onPress={() => {
              p.onCancelReply!();
              focusInput();
            }}><KuloIcon name="close" size={16} /></CtrlBtn>
          )}
        </div>
      )}
      {allowVoice && allowAttachments && voice.phase === "error" && (
        <ErrorBar
          phase="error" message={voice.error} dismissLabel={tr("丢弃录音", "Discard recording")} onDismiss={discardVoice}
          action={voice.permissionRequired
            ? <Button size="sm" variant="secondary" onPress={() => requestSystemPermissionHelp({ kind: "microphone" })}>{tr("检查权限", "Check permissions")}</Button>
            : <Button size="sm" variant="ghost" isDisabled={!p.connected || (callActive && !voice.canRetry)} onPress={voice.retry}>{voice.canRetry ? tr("重试转写", "Retry transcription") : tr("重试", "Retry")}</Button>}
        />
      )}
      {ui.err && <ErrorBar message={ui.err} dismissLabel={tr("关闭通话错误", "Dismiss call error")} onDismiss={() => setUi((c) => ({ ...c, err: undefined }))} />}
      {p.attachments.length > 0 && (
        <div className="kulo-composer-media-list" role="list" aria-label={tr("待发送附件", "Attachments to send")}>
          {p.attachments.map((i) => {
            const imgSrc = i.kind === "image" ? i.previewUrl || (i.attachment ? resolveAssetUrl(i.attachment.url) : "") : "";
            const cancel = i.status === "uploading" && p.onCancelAttachment;
            return (
              <div key={i.localId} role="listitem" className="kulo-composer-media-item" data-status={i.status} data-kind={i.kind} title={`${i.name}\n${formatByteSize(i.size)}`}>
                {imgSrc ? (
                  <CtrlBtn variant="ghost" className="kulo-composer-thumbnail" aria-label={tr(`预览 ${i.name}`, `Preview ${i.name}`)} onPress={() => p.onPreviewImage?.({ src: imgSrc, name: i.name, size: i.size })}><img src={resolveImageThumbUrl(imgSrc)} alt={i.name} /></CtrlBtn>
                ) : (
                  <span className="kulo-composer-type" aria-hidden="true">
                    <FileIcon file={i} size={32} />
                  </span>
                )}
                <div className="kulo-composer-media-info">
                  <span className="kulo-composer-media-name" title={i.name}>{i.name}</span>
                  <span className="kulo-composer-media-status text-xs text-muted">{attStatus(i)}</span>
                  {i.status === "uploading" && <ProgressBar size="sm" aria-label={tr(`${i.name} 上传进度`, `${i.name} upload progress`)} value={i.progress ?? 0} isIndeterminate={i.progress === undefined}><ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track></ProgressBar>}
                </div>
                {i.status === "error" && p.onRetryAttachment && (
                  <CtrlBtn size="sm" className="kulo-composer-retry-upload" aria-label={tr(`重试上传 ${i.name}`, `Retry upload for ${i.name}`)} onPress={() => p.onRetryAttachment!(i.localId)}><KuloIcon name="refresh" size={17} /></CtrlBtn>
                )}
                <CtrlBtn size="sm" className="kulo-composer-attachment-action" aria-label={cancel ? tr(`取消上传 ${i.name}`, `Cancel upload for ${i.name}`) : tr(`移除 ${i.name}`, `Remove ${i.name}`)} onPress={() => (cancel ? p.onCancelAttachment!(i.localId) : p.onRemoveAttachment(i.localId))}><KuloIcon name={cancel ? "cancel" : "close"} size={17} /></CtrlBtn>
              </div>
            );
          })}
        </div>
      )}
      <div className="kulo-composer-input-row flex w-full items-end gap-2" data-action={action} data-voice-active={voiceActive || undefined}>
        {voiceActive ? (
          <>
            <CtrlBtn aria-label={isTrans ? tr("取消转写", "Cancel transcription") : tr("取消录音", "Cancel recording")} onPress={discardVoice}><KuloIcon name="close" size={20} /></CtrlBtn>
            <RecordingWaveform levels={voice.levels} />
            <span id={voiceTimeId} className="kulo-composer-recording-time" role={isRec ? "timer" : "status"} aria-live={isRec ? "off" : "polite"}>
              {isRec ? formatMediaTime(voice.duration).padStart(5, "0") : isTrans ? (voice.progress !== undefined && voice.progress < 100 ? tr(`上传中 ${voice.progress}%`, `Uploading ${voice.progress}%`) : tr("转写中", "Transcribing")) : tr("连接中", "Connecting")}
            </span>
            <CtrlBtn ref={voiceBtnRef} aria-describedby={voiceTimeId} isPending={!isRec} onPress={voice.stop} aria-label={isRec ? tr("停止录音并转写", "Stop recording and transcribe") : isTrans ? tr("正在转写", "Transcribing") : tr("正在连接麦克风", "Connecting to microphone")}>
              {isRec ? <RecordingStopGlyph /> : <Spinner size="sm" color="current" />}
            </CtrlBtn>
          </>
        ) : (
          <>
            {p.deviceJoin && p.deviceJoin.phase !== "conflict" && <CtrlBtn isDisabled={joining} aria-label={tr("取消接入", "Cancel joining")} onPress={cancelJoin}><KuloIcon name="close" size={18} /></CtrlBtn>}
            {allowAttachments && !p.deviceJoin && (
              <CtrlBtn isDisabled={inputDisabled} aria-label={addAttLbl} onPress={() => fileInputRef.current?.click()}>
                <KuloIcon name="add" size={20} />
              </CtrlBtn>
            )}
            <div className={mentions.active ? "kulo-mention-field relative flex min-w-0 flex-1" : "contents"}>
              <TextArea
                {...mentions.inputProps}
                ref={inputRef} data-kulo-companion-input="" rows={1} aria-label={p.deviceJoin ? tr("接入邀请", "Device invitation") : placeholder}
                aria-keyshortcuts={`${isMacComposerPlatform(platform) ? "Alt+Enter" : "Control+Enter"} Shift+Enter`}
                variant="secondary" className="kulo-composer-input min-w-0 flex-1 resize-none" placeholder={placeholder} value={mentions.value}
                disabled={inputDisabled} readOnly={joining}
                onChange={mentions.onChange} onKeyDown={onKeyDown} onPaste={allowAttachments && !inputDisabled ? onPaste : undefined}
                onCompositionStart={() => { rt.current.composing = true; mentions.startComposition(); }}
                onCompositionEnd={() => { rt.current.composing = false; mentions.endComposition(); }}
              />
              {mentions.layer}
            </div>
            {allowVoice && allowAttachments && !configure && !p.deviceJoin && (
              <div className="kulo-composer-voice-control">
                {chatEfforts && <DirectEffortMenu />}
                <CtrlBtn ref={micRef} aria-label={tr("语音输入", "Voice input")} isDisabled={callActive || !p.connected || isSendDisabled || !p.onTranscribeVoice || voice.canRetry} className="kulo-composer-microphone kulo-composer-button kulo-composer-control" onPress={() => void voice.start()}><MicrophoneGlyph /></CtrlBtn>
              </div>
            )}
            <div className="kulo-composer-actions">
              {showStop && (
                <Tooltip delay={350}>
                  <CtrlBtn aria-label={stopLbl} data-composer-action="stop" onPress={abortBtn}><span className="kulo-composer-action-icon" aria-hidden="true"><KuloIcon name="stop" size={18} fill="currentColor" stroke="none" /></span></CtrlBtn>
                  <Tooltip.Content placement="top">{stopLbl}</Tooltip.Content>
                </Tooltip>
              )}
              {action === "configure" && p.firstChat ? (
                <FirstChatAIButton {...p.firstChat} connected={p.connected} open={!!ui.choosing} onOpenChange={setChoosing} />
              ) : action === "configure" ? chooseAIButton(p.onConfigure)
              : action === "call" && !callActive && callCfg && groupRevision !== undefined && p.voiceCallTarget ? (
                <VoiceCallPicker key={JSON.stringify([p.voiceScope, p.conversationKey, p.voiceCallTarget.topicId, groupRevision])}
                  topicId={p.voiceCallTarget.topicId} revision={groupRevision} connected={p.connected} video={!!voiceWs?.call.canStartVideo} onDial={openCall}>
                  <CtrlBtn aria-label={tr("选择通话对象", "Choose who to call")} data-composer-action="call" className={primaryCls}
                    isDisabled={callDisabled && p.connected} isPending={ui.prep}>
                    <span className="kulo-composer-action-icon" aria-hidden="true">{ui.prep ? <Spinner size="sm" /> : <KuloIcon name="phone" size={20} />}</span>
                  </CtrlBtn>
                </VoiceCallPicker>
              ) : action === "call" && !callActive && callCfg && voiceWs?.call.canStartVideo ? (
                <Dropdown>
                  <CtrlBtn aria-label={tr("选择通话方式", "Choose call type")} data-composer-action="call" className={primaryCls}
                    isDisabled={callDisabled} isPending={ui.prep}>
                    <span className="kulo-composer-action-icon" aria-hidden="true">{ui.prep ? <Spinner size="sm" /> : <KuloIcon name="phone" size={20} />}</span>
                  </CtrlBtn>
                  <Dropdown.Popover placement="top end" className="motion-reduce:animate-none">
                    <Dropdown.Menu aria-label={tr("选择通话方式", "Choose call type")} onAction={(key) => {
                      if (key === "audio" || key === "video") void openCall(key);
                    }}>
                      <Dropdown.Item id="audio" textValue={callLabel}><KuloIcon name="phone" size={20} /><Label>{callLabel}</Label></Dropdown.Item>
                      <Dropdown.Item id="video" textValue={tr("视频通话", "Video call")}><KuloIcon name="video" size={20} /><Label>{tr("视频通话", "Video call")}</Label></Dropdown.Item>
                    </Dropdown.Menu>
                  </Dropdown.Popover>
                </Dropdown>
              ) : (
                <Tooltip key={p.deviceJoin ? "join" : action} delay={350}>
                  <CtrlBtn
                    variant={action === "stop" || (action === "send" && canSend) ? "primary" : "tertiary"}
                    isDisabled={action === "call" ? callDisabled : action === "send" ? !canSend : false}
                    isPending={joining || (action === "call" && ui.prep)} aria-label={actionLbl} data-composer-action={p.deviceJoin ? "join" : action} className={primaryCls}
                    onPress={action === "stop" ? abortBtn : action === "call" ? () => void openCall() : () => {
                      p.onSubmit();
                      if (!p.deviceJoin) focusInput();
                    }}
                  >
                    <span key={action} className="kulo-composer-action-icon" aria-hidden="true">
                      {action === "stop" ? <KuloIcon name="stop" size={18} fill="currentColor" stroke="none" />
                        : action === "call" ? <CallStatusIcon state={ui.prep ? "connecting" : callActive ? call?.state ?? "listening" : "idle"} muted={call?.muted} />
                        : joining || uploading ? <Spinner size="sm" /> : <KuloIcon name="send" size={18} />}
                    </span>
                  </CtrlBtn>
                  <Tooltip.Content placement="top">{actionLbl}</Tooltip.Content>
                </Tooltip>
              )}
            </div>
          </>
        )}
      </div>
      {p.deviceJoin?.message && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 pb-2">
          <span className="min-w-0 break-words text-sm" role="alert">{p.deviceJoin.message}</span>
          {p.deviceJoin.phase === "conflict" && (
            <>
              <Button size="sm" variant="danger" onPress={() => {
                p.deviceJoin!.confirmStop();
                focusInput();
              }}>{tr("停止任务并接入", "Stop tasks and join")}</Button>
              <Button size="sm" variant="ghost" onPress={cancelJoin}>{tr("取消", "Cancel")}</Button>
            </>
          )}
        </div>
      )}
      <span className="sr-only" role="status">{joining ? actionLbl : isRec ? tr("正在录音", "Recording") : ""}</span>
    </div>
  );
}

export function UserAttachmentList({ attachments, onPreviewImage }: { attachments?: readonly ChatAttachment[]; onPreviewImage?: (image: PreviewableImage) => void }) {
  if (!attachments?.length) return null;
  const images = attachments.filter((a) => a.kind === "image");
  return (
    <div className="kulo-composer-legacy-attachments">
      {images.length > 0 && <AssetImageGallery assets={images} onPreviewImage={onPreviewImage} />}
      {attachments.filter((a) => a.kind !== "image").map((asset) => <MediaMessage key={asset.id} asset={asset} onPreviewImage={onPreviewImage} defaultExpanded={false} compact />)}
    </div>
  );
}
export const AttachmentLightbox = ({ image, onClose }: { image: PreviewableImage | null; onClose: () => void }) => <AssetPreview image={image} onClose={onClose} />;
