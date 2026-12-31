import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Spinner } from "@heroui/react";
import {
  adapterForLiveProvider, defaultVoicesForAdapter as defVoices, getLiveModelAdaptation, isAdaptedLiveModel,
  type KuloSettingsView, type ModelProtocolAdapter as Adapter,
  type VoiceLiveProvider as LiveProv, type VoiceSettingsInput as Inp, type VoiceSnapshot as Snap,
  type VoiceSpeed, type VoiceTtsProvider as TtsProv,
} from "@kulo/protocol";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction as useAct, useSettingsBlockDraft } from "../../lib/async-hooks";
import { pauseOtherMedia } from "../chat/media-message";
import { voiceApi } from "../voice/voice-api";
import { useVoiceWorkspace } from "../voice/voice-context";
import "../voice/voice.css";
import { LiveVoicePicker } from "./live-voice-picker";
import { buildConfiguredModelsForPurpose as buildModels, type ConfiguredPurposeModelOption as Opt } from "./settings-helpers";
import { SettingsSaveBar, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn as btn, loadingRow, onSubmitForm as onForm, srSwitch, statusChip as chip } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";
import {
  buildVoiceTurnInput, turnDraftFromSnapshot, validateVoiceTurnDraft, voiceTurnDirty,
  VoiceTurnSettingsSection, type CallTurnDraft,
} from "./voice-turn-settings";

export type { CallTurnDraft } from "./voice-turn-settings";
export type VoiceFormScope = "tts" | "call";
export type VoiceToggleScope = "asr" | VoiceFormScope;
export interface CallDraft { provider?: LiveProv; providerId?: string; modelId: string; voice: string; turn?: CallTurnDraft }
export interface TtsDraft extends Omit<CallDraft, "provider"> { provider?: TtsProv; speed: VoiceSpeed }
export interface VoiceSettingsDraft { tts: TtsDraft; call: CallDraft }
export interface VoiceSettingsEditorState { base: Snap; draft: VoiceSettingsDraft; conflicts: Record<VoiceFormScope, boolean> }
type Scope = VoiceFormScope;
type TScope = VoiceToggleScope;
type Prev = { ctrl: AbortController; audio?: HTMLAudioElement; url?: string };
type ModProps = { settings?: KuloSettingsView | null; disabled?: boolean; onDirtyChange?: (d: boolean) => void; onOpenModels?: () => void };

const LEGACY_KEY = "__legacy__";
const LOCAL_ASR = "__local__";
const ADAPTERS: Record<Scope, Partial<Record<string, Adapter>>> = {
  tts: { gemini: "gemini-tts", "fish-audio": "fish-tts", openai: "openai-speech", "minimax-cn": "minimax-t2a", "minimax-global": "minimax-t2a" },
  call: { openai: "openai-realtime", gemini: "gemini-live", vertex: "vertex-live", minicpmo: "minicpmo-realtime" },
};
const LOCAL_ASR_LBL: Record<Snap["asr"]["status"], readonly [string, string]> = {
  unprepared: ["待准备", "Not prepared"], preparing: ["准备中", "Preparing"],
  ready: ["本地可用", "Ready locally"], error: ["准备失败", "Preparation failed"],
};
const CALL_LBL: Record<Snap["call"]["status"], readonly [string, string]> = {
  ready: ["通话可用", "Calls ready"], error: ["连接失败", "Connection failed"], unverified: ["待验证", "Unverified"],
};
const SEC_TEXT: Record<Scope, ReadonlyArray<readonly [string, string]>> = {
  tts: [
    ["语音合成", "Speech synthesis"], ["语音合成配置", "Speech synthesis configuration"], ["启用语音合成", "Enable speech synthesis"],
    ["添加 TTS 模型", "Add TTS model"], ["TTS 模型", "TTS model"], ["合成音色", "Voice"],
  ],
  call: [
    ["音视频通话", "Voice & video calls"], ["音视频通话配置", "Voice & video call configuration"], ["启用音视频通话", "Enable voice & video calls"],
    ["添加 Live 模型", "Add Live model"], ["Live 模型", "Live model"], ["通话音色", "Call voice"],
  ],
};
const mKey = (pid?: string, mid?: string) => (pid && mid ? `${pid}::${mid}` : "");
const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v)) as Partial<T>;
const voiceStatus = (on: boolean, cred: boolean, ready: string) => (!on ? t("已关闭", "Off") : cred ? ready : t("待连接", "Not connected"));
const statusColor = (on: boolean, ok: boolean, err?: boolean) => (on && ok ? "success" : on && err ? "danger" : "default");

export const ttsProviderForAdapter = (ad?: Adapter, preset?: string): TtsProv =>
  ad === "gemini-tts" ? "gemini" : ad === "fish-tts" ? "fish-audio"
    : ad === "minimax-t2a" ? (preset === "minimax" ? "minimax-global" : "minimax-cn") : "openai";
export const liveProviderForAdapter = (ad?: Adapter): LiveProv =>
  ad === "minicpmo-realtime" ? "minicpmo" : ad === "gemini-live" ? "gemini" : ad === "vertex-live" ? "vertex" : "openai";
const pickFields = <T extends { provider?: unknown; providerId?: string; modelId: string; voice: string }>(s: T) => ({
  ...defined({ provider: s.provider, providerId: s.providerId }), modelId: s.modelId, voice: s.voice,
});
export const voiceSettingsDraft = (s: Snap): VoiceSettingsDraft => {
  const turn = turnDraftFromSnapshot(s.call.turn);
  return {
    tts: { ...pickFields(s.tts), speed: s.tts.speed } as TtsDraft,
    call: { ...pickFields(s.call), ...(turn ? { turn } : {}) } as CallDraft,
  };
};
function scopePayload(snap: Snap, sc: Scope, enabled: boolean, src: TtsDraft | CallDraft): Inp {
  const pid = src.providerId !== undefined ? { providerId: src.providerId } : snap[sc].providerId ? { providerId: "" } : {};
  const turn = sc === "call" ? buildVoiceTurnInput((src as CallDraft).turn, snap.call.turn) : undefined;
  const body = {
    enabled, ...defined({ provider: src.provider }), ...pid, modelId: src.modelId.trim(),
    voice: src.voice.trim(), ...(sc === "tts" ? { speed: (src as TtsDraft).speed } : {}),
    ...(turn !== undefined ? { turn } : {}),
  };
  return { expectedRevision: snap.revision, [sc]: body } as Inp;
}
export const voiceSettingsInput = (d: VoiceSettingsDraft, s: Snap, sc: Scope): Inp => scopePayload(s, sc, s[sc].enabled, d[sc]);
export function voiceToggleInput(s: Snap, sc: TScope, enabled: boolean): Inp {
  if (sc !== "asr") return scopePayload(s, sc, enabled, voiceSettingsDraft(s)[sc]);
  const { source, providerId, modelId } = s.asr;
  return { expectedRevision: s.revision, asr: { enabled, ...defined({ source, providerId, modelId }) } };
}
export function voiceCallAutoAttachInput(s: Snap, autoAttachFrame: boolean): Inp {
  const base = scopePayload(s, "call", s.call.enabled, voiceSettingsDraft(s).call);
  return { ...base, call: { ...base.call!, autoAttachFrame } };
}
export const voiceAsrSourceInput = (s: Snap, opt?: Pick<Opt, "providerId" | "modelId">): Inp => ({
  expectedRevision: s.revision,
  asr: opt
    ? { enabled: s.asr.enabled, source: "provider", providerId: opt.providerId, modelId: opt.modelId }
    : { enabled: s.asr.enabled, source: "local", providerId: "", modelId: "" },
});
export function voiceFormDirty(d: VoiceSettingsDraft, s: Snap, sc: Scope): boolean {
  const a = d[sc];
  const b = s[sc];
  return (a.providerId ?? "") !== (b.providerId ?? "") || a.provider !== b.provider
    || a.modelId !== b.modelId || a.voice !== b.voice || (sc === "tts" && d.tts.speed !== s.tts.speed)
    || (sc === "call" && voiceTurnDirty(d.call.turn, s.call.turn));
}
export const createVoiceSettingsEditor = (s: Snap): VoiceSettingsEditorState => ({ base: s, draft: voiceSettingsDraft(s), conflicts: { tts: false, call: false } });
export function acceptVoiceSettings(ed: VoiceSettingsEditorState, next: Snap, own?: { expectedRevision: number; savedScope?: Scope }): VoiceSettingsEditorState {
  if (next.revision < ed.base.revision) return ed;
  const fresh = voiceSettingsDraft(next), ext = next.revision !== ed.base.revision && own?.expectedRevision !== ed.base.revision;
  const dirty = (k: Scope) => voiceFormDirty(ed.draft, ed.base, k);
  const keep = (k: Scope) => dirty(k) && own?.savedScope !== k;
  const conf = (k: Scope) => own?.savedScope !== k && (ed.conflicts[k] || (ext && dirty(k)));
  return {
    base: next,
    draft: { tts: keep("tts") ? ed.draft.tts : fresh.tts, call: keep("call") ? ed.draft.call : fresh.call },
    conflicts: { tts: conf("tts"), call: conf("call") },
  };
}
export function discardVoiceSettingsScope(ed: VoiceSettingsEditorState, snap: Snap, sc: Scope): VoiceSettingsEditorState {
  const next = acceptVoiceSettings(ed, snap);
  return { ...next, draft: { ...next.draft, [sc]: voiceSettingsDraft(next.base)[sc] }, conflicts: { ...next.conflicts, [sc]: false } };
}
const applyModel = <T extends { voice: string }, P>(d: T, o: Pick<Opt, "providerId" | "modelId" | "voices">, provider: P) => ({
  ...d, provider, providerId: o.providerId, modelId: o.modelId, voice: o.voices.includes(d.voice) ? d.voice : (o.voices[0] ?? d.voice),
});
export const selectTtsModelOption = (d: TtsDraft, o: Pick<Opt, "providerId" | "modelId" | "protocolAdapter" | "preset" | "voices">): TtsDraft =>
  applyModel(d, o, ttsProviderForAdapter(o.protocolAdapter, o.preset));
export const selectCallModelOption = (d: CallDraft, o: Pick<Opt, "providerId" | "modelId" | "protocolAdapter" | "voices">): CallDraft =>
  applyModel(d, o, liveProviderForAdapter(o.protocolAdapter));
export const voiceTtsStatusLabel = (s: Snap): string => voiceStatus(s.tts.enabled, s.tts.hasCredential, t("已配置", "Configured"));
function modelOpts(
  models: readonly Opt[], extraKey: string | null, extraLabel: string, head?: SelectOption,
  annotate?: (opt: Opt) => Partial<Pick<SelectOption, "disabled" | "description">>,
): SelectOption[] {
  const opts: SelectOption[] = [
    ...(head ? [head] : []),
    ...models.map((o) => ({ value: o.selectionKey, label: o.label, ...(annotate?.(o) ?? {}) })),
  ];
  if (extraKey && !opts.some((o) => o.value === extraKey)) opts.push({ value: extraKey, label: extraLabel });
  return opts;
}
function choiceState(
  d: { providerId?: string; modelId: string; voice: string }, hasCred: boolean, models: readonly Opt[], fallback: string[],
  fmt: (v: string) => string = (v) => v,
  annotateModel?: (opt: Opt) => Partial<Pick<SelectOption, "disabled" | "description">>,
) {
  const key = mKey(d.providerId, d.modelId) || (d.modelId ? LEGACY_KEY : null), hit = key ? models.find((o) => o.selectionKey === key) : undefined;
  const keepLegacy = !hit && d.modelId && (d.providerId || hasCred) ? key : null;
  const opts = modelOpts(models, keepLegacy, d.providerId ? `${d.modelId} · ${d.providerId}` : d.modelId, undefined, annotateModel);
  const activeKey = key && opts.some((o) => o.value === key) ? key : null;
  const raw = hit?.voices.length ? hit.voices : activeKey ? fallback : [];
  const voices: SelectOption[] = [...new Set([...raw, ...(activeKey ? [d.voice] : [])])].filter(Boolean).map((v) => ({ value: v, label: fmt(v) }));
  return { opts, hit, activeKey, voices, activeVoice: activeKey && voices.some((o) => o.value === d.voice) ? d.voice : null };
}
const enableSwitch = (label: string, on: boolean, onChange: (v: boolean) => void, o: { disabled?: boolean; busy?: boolean; pending?: boolean }) => (
  <div className="flex items-center gap-2">
    {o.pending && <Spinner size="sm" aria-label={t("正在保存", "Saving")} />}
    {srSwitch({ label, isSelected: on, onChange, isReadOnly: o.busy, isDisabled: o.disabled })}
  </div>
);
export function VoiceSettingsFields(p: {
  snapshot: Snap; draft: VoiceSettingsDraft; ttsModels?: readonly Opt[]; liveModels?: readonly Opt[];
  onChange: (n: VoiceSettingsDraft) => void; onToggle: (sc: Scope, on: boolean) => void; onToggleAutoAttachFrame?: (on: boolean) => void;
  onSubmit?: (sc: Scope) => void; onOpenModels?: () => void; disabled?: boolean; busy?: boolean;
  switching?: Scope; autoAttachPending?: boolean; togglesDisabled?: boolean; callTurnError?: string;
} & Partial<Record<`${Scope}${"Status" | "Action" | "Feedback" | "Footer"}`, ReactNode>>) {
  useI18n();
  const { snapshot: snap, draft, onChange, onToggle, disabled = false, busy = false, togglesDisabled = disabled } = p;
  const none = t("未选择", "Not selected");
  const speeds: SelectOption<VoiceSpeed>[] = [
    { value: "slow", label: t("慢", "Slow") }, { value: "normal", label: t("自然", "Natural") }, { value: "fast", label: t("快", "Fast") },
  ];
  return (
    <>
      {(["tts", "call"] as const).map((sc) => {
        const isTts = sc === "tts", cur = snap[sc], curD = draft[sc], models = (isTts ? p.ttsModels : p.liveModels) ?? [];
        const ad = ADAPTERS[sc][curD.provider ?? ""];
        const voiceFmt = isTts ? (v: string) => (v === "default" ? t("默认音色", "Default") : v) : undefined;
        const annotateLive = !isTts
          ? (o: Opt) => {
              const adapted = o.liveAdaptation?.adapted ?? isAdaptedLiveModel(o.protocolAdapter, o.modelId);
              return adapted ? {} : { disabled: true, description: t("暂未适配", "Not yet supported") };
            }
          : undefined;
        const ch = choiceState(curD, cur.hasCredential, models, ad ? defVoices(ad, curD.modelId) : [], voiceFmt, annotateLive);
        const ttsAdapter = isTts ? (ch.hit?.protocolAdapter ?? ad) : undefined;
        const callAdapter = !isTts ? (ch.hit?.protocolAdapter ?? ad ?? adapterForLiveProvider((curD as CallDraft).provider)) : undefined;
        const callAdaptation = !isTts ? getLiveModelAdaptation(callAdapter, curD.modelId) : undefined;
        const unadaptedSelected = !isTts && Boolean(curD.modelId.trim()) && !callAdaptation?.adapted;
        const disabledModelKeys = !isTts ? ch.opts.filter((o) => o.disabled).map((o) => o.value) : undefined;
        const [title, formLbl, swLbl, addLbl, modLbl, vLbl] = SEC_TEXT[sc].map(([z, e]) => t(z, e));
        const slot = (k: "Status" | "Action" | "Feedback" | "Footer") => p[`${sc}${k}`];
        const setDraft = (patch: Partial<TtsDraft> | Partial<CallDraft>) => onChange({ ...draft, [sc]: { ...curD, ...patch } });
        const vSel = isTts && ttsAdapter !== "gemini-tts"
          ? <SelectField label={vLbl} value={ch.activeVoice} options={ch.voices} placeholder={none} isDisabled={disabled || !ch.activeKey || !ch.voices.length} onChange={(voice) => setDraft({ voice })} />
          : (
            <LiveVoicePicker
              label={vLbl!}
              placeholder={none}
              provider={isTts ? undefined : (curD as CallDraft).provider}
              providerId={curD.providerId}
              adapter={isTts ? ttsAdapter : callAdapter}
              modelId={curD.modelId}
              voice={curD.voice}
              isDisabled={disabled || !ch.activeKey || (!isTts && unadaptedSelected)}
              onChange={(voice) => setDraft({ voice })}
            />
          );
        const headAct = (
          <div className="kulo-voice-settings-header-actions">
            {!models.length && p.onOpenModels && btn(addLbl, p.onOpenModels, { isDisabled: disabled })}
            {slot("Action")}
            {enableSwitch(swLbl!, cur.enabled, (on) => onToggle(sc, on), {
              disabled: togglesDisabled || (!cur.enabled && (!cur.modelId || (!isTts && !isAdaptedLiveModel(adapterForLiveProvider(snap.call.provider), snap.call.modelId)))),
              busy, pending: p.switching === sc,
            })}
          </div>
        );
        return (
          <SettingsSection key={sc} title={title!} status={slot("Status")} action={headAct}>
            {slot("Feedback")}
            {unadaptedSelected && (
              <StatusAlert status="warning">{t("当前 Live 模型暂未适配，请切换为已适配的模型。", "The selected Live model is not yet supported. Switch to a supported model.")}</StatusAlert>
            )}
            <form className="kulo-form-stack" aria-label={formLbl} onSubmit={onForm(() => p.onSubmit?.(sc))}>
              <div className="kulo-form-grid" inert={busy || undefined}>
                <SelectField
                  label={modLbl} value={ch.activeKey} options={ch.opts} disabledKeys={disabledModelKeys} placeholder={none} isDisabled={disabled || !ch.opts.length}
                  onChange={(key) => {
                    const o = models.find((i) => i.selectionKey === key);
                    if (!o) return;
                    if (!isTts && !(o.liveAdaptation?.adapted ?? isAdaptedLiveModel(o.protocolAdapter, o.modelId))) return;
                    onChange({ ...draft, [sc]: isTts ? selectTtsModelOption(draft.tts, o) : selectCallModelOption(draft.call, o) });
                  }}
                />
                {vSel}
                {isTts && (
                  <SelectField label={t("语速", "Speaking rate")} value={draft.tts.speed} options={speeds} isDisabled={disabled} onChange={(speed) => setDraft({ speed })} />
                )}
              </div>
              {!isTts && (
                <div inert={busy || undefined}>
                  <VoiceTurnSettingsSection
                    saved={snap.call.turn}
                    draft={draft.call.turn}
                    disabled={disabled}
                    error={p.callTurnError}
                    onChange={(turn) => setDraft({ turn })}
                  />
                </div>
              )}
              {slot("Footer")}
            </form>
            {!isTts && p.onToggleAutoAttachFrame && (
              <SwitchRow
                layout="form"
                label={t("视频任务自动附带画面", "Auto-attach frame for video tasks")}
                isSelected={snap.call.autoAttachFrame !== false}
                isDisabled={togglesDisabled}
                isReadOnly={busy}
                isPending={p.autoAttachPending}
                onChange={p.onToggleAutoAttachFrame}
              />
            )}
          </SettingsSection>
        );
      })}
    </>
  );
}

function VoiceSettingsEditor({ snapshot, settings, disabled = false, onDirtyChange, onOpenModels }: ModProps & { snapshot: Snap }) {
  useI18n();
  const ws = useVoiceWorkspace()!;
  const act = useAct(t("语音设置操作失败", "Voice settings action failed"));
  const m = act.mounted;
  const { providers } = useProviderCatalog(settings ?? null);
  const mv = settings?.blocks.model.value;
  const gk = !!settings?.blocks.model.hasApiKey;
  const [asrModels, ttsModels, liveModels] = useMemo(
    () => (["asr", "tts", "live"] as const).map((p) => (mv ? buildModels(mv, providers, p, gk) : [])),
    [mv, providers, gk],
  );
  const edState = useSettingsBlockDraft<VoiceSettingsEditorState, Snap>({
    serverRevision: snapshot.revision,
    serverValue: createVoiceSettingsEditor(snapshot),
    onDirtyChange,
    equals: (a) => !voiceFormDirty(a.draft, a.base, "tts") && !voiceFormDirty(a.draft, a.base, "call"),
    extract: (next) => ({ revision: next.revision, value: createVoiceSettingsEditor(next) }),
  });
  const ed = edState.draft;
  const edRef = useRef(ed);
  edRef.current = ed;
  const [errs, setErrs] = useState<Partial<Record<TScope, { msg: string; retry?: boolean }>>>({});
  const [turnError, setTurnError] = useState<string>();
  const [previewing, setPreviewing] = useState(false);
  const prevRef = useRef<Prev | null>(null);
  const [bKind, bScope] = act.busy?.split(":") ?? [];
  const busy = !!act.busy;
  const dis = (k: string, extra?: boolean) => disabled || !!(act.busy && bKind !== k) || !!extra;
  const { draft, conflicts } = ed;
  const latest = () => (snapshot.revision >= edRef.current.base.revision ? snapshot : edRef.current.base);
  const saved = latest();
  const { asr, tts, call } = saved;
  const callOn = ws.call.active;
  const recOn = ws.recordingActive;
  const isDirty = (sc: Scope, e = edRef.current) => voiceFormDirty(e.draft, e.base, sc);
  const dirty = { tts: isDirty("tts", ed), call: isDirty("call", ed) };
  useSettingsPending(bKind === "toggle" || bKind === "auto-frame" || bKind === "save" || bKind === "asr-source");

  const updEd = (fn: (cur: VoiceSettingsEditorState) => VoiceSettingsEditorState) => {
    const next = fn(edRef.current);
    edRef.current = next;
    if (m.current) edState.setDraft(next);
  };
  const clrErr = (sc: TScope) => setErrs((p) => ({ ...p, [sc]: undefined }));
  const locked = (sc: TScope) => disabled || act.lockRef.current || (sc === "asr" ? recOn : callOn);
  const stopPreview = () => {
    const c = prevRef.current;
    prevRef.current = null;
    c?.ctrl.abort();
    if (c?.audio) {
      c.audio.onended = c.audio.onerror = null;
      c.audio.pause();
      c.audio.removeAttribute("src");
      c.audio.load();
    }
    if (c?.url) URL.revokeObjectURL(c.url);
    if (m.current) setPreviewing(false);
  };
  useEffect(() => { updEd((c) => acceptVoiceSettings(c, snapshot)); }, [snapshot]);
  useEffect(() => stopPreview, [snapshot.revision]);

  const runOp = (kind: string, sc: TScope, work: () => Promise<void>, retry?: boolean) =>
    void act.run(`${kind}:${sc}`, async () => {
      clrErr(sc);
      await work();
    }, {
      keepError: true,
      onError: (msg, cause) => {
        setErrs((p) => ({ ...p, [sc]: { msg, retry } }));
        if (cause instanceof KuloApiError && cause.code === "voice_revision_conflict") {
          if (sc !== "asr" && isDirty(sc)) updEd((c) => ({ ...c, conflicts: { ...c.conflicts, [sc]: true } }));
          void ws.refresh();
        }
        if (kind === "preview") stopPreview();
      },
    });
  const runSnap = (kind: string, sc: TScope, load: () => Promise<Snap>, own?: { expectedRevision: number; savedScope?: Scope }, retry?: boolean) =>
    runOp(kind, sc, async () => {
      const next = await load();
      updEd((p) => acceptVoiceSettings(p, next, own));
    }, retry);

  const toggle = (sc: TScope, on: boolean) => {
    if (locked(sc)) return;
    const cur = latest();
    if (cur[sc].enabled === on) return clrErr(sc);
    stopPreview();
    runSnap("toggle", sc, () => ws.save(voiceToggleInput(cur, sc, on)), { expectedRevision: cur.revision }, on);
  };
  const toggleAutoAttachFrame = (on: boolean) => {
    if (locked("call")) return;
    const cur = latest();
    if ((cur.call.autoAttachFrame !== false) === on) return clrErr("call");
    runSnap("auto-frame", "call", () => ws.save(voiceCallAutoAttachInput(cur, on)), { expectedRevision: cur.revision });
  };
  const changeAsr = (key: string) => {
    if (locked("asr")) return;
    const cur = latest();
    const chosen = key === LOCAL_ASR ? undefined : asrModels!.find((o) => o.selectionKey === key);
    const curKey = cur.asr.source === "provider" ? mKey(cur.asr.providerId, cur.asr.modelId) || LOCAL_ASR : LOCAL_ASR;
    if ((!chosen && key !== LOCAL_ASR) || key === curKey) return;
    runSnap("asr-source", "asr", () => ws.save(voiceAsrSourceInput(cur, chosen)), { expectedRevision: cur.revision });
  };
  const save = (sc: Scope) => {
    const cur = edRef.current;
    if (locked(sc) || cur.conflicts[sc] || !isDirty(sc, cur)) return;
    if (sc === "call") {
      if (cur.draft.call.modelId.trim()) {
        const hit = liveModels.find((m) => m.selectionKey === mKey(cur.draft.call.providerId, cur.draft.call.modelId));
        const ad = hit?.protocolAdapter ?? adapterForLiveProvider(cur.draft.call.provider);
        if (!isAdaptedLiveModel(ad, cur.draft.call.modelId)) return;
      }
      const turnValidation = validateVoiceTurnDraft(cur.draft.call.turn, cur.base.call.turn);
      if (turnValidation.urlsError) {
        setTurnError(turnValidation.urlsError);
        return;
      }
      setTurnError(undefined);
    }
    if (latest().revision !== cur.base.revision) return updEd((p) => acceptVoiceSettings(p, latest()));
    stopPreview();
    runSnap("save", sc, () => ws.save(voiceSettingsInput(cur.draft, cur.base, sc)), { expectedRevision: cur.base.revision, savedScope: sc });
  };
  const discard = (sc: Scope) => {
    if (act.lockRef.current) return;
    stopPreview();
    updEd((c) => discardVoiceSettingsScope(c, latest(), sc));
    clrErr(sc);
    if (sc === "call") setTurnError(undefined);
  };
  const runCheck = (kind: "prepare" | "probe") => {
    const sc: TScope = kind === "prepare" ? "asr" : "call";
    if (locked(sc) || (sc === "call" && isDirty("call"))) return;
    runSnap(kind, sc, () => (kind === "prepare" ? ws.prepare() : ws.probe()));
  };
  const runPreview = () => {
    if (previewing) return stopPreview();
    if (locked("tts") || isDirty("tts")) return;
    runOp("preview", "tts", async () => {
      if (!latest().tts.hasCredential) throw new Error(t("请先连接所选 TTS 模型的服务密钥", "Connect an API key for the selected TTS model first"));
      stopPreview();
      const c: Prev = { ctrl: new AbortController() };
      prevRef.current = c;
      const blob = await voiceApi.synthesize(t("你好，我是 Kulo。我们可以开始聊了。", "Hello, I'm Kulo. Let's have a chat."), ws.clientId, c.ctrl.signal, true);
      if (!m.current || prevRef.current !== c) return;
      c.url = URL.createObjectURL(blob);
      const audio = new Audio(c.url);
      c.audio = audio;
      audio.onended = stopPreview;
      audio.onerror = () => {
        if (m.current) setErrs((p) => ({ ...p, tts: { msg: t("试听语音无法播放", "Unable to play the voice preview") } }));
        stopPreview();
      };
      pauseOtherMedia(audio);
      await audio.play();
      if (m.current) setPreviewing(true);
    });
  };

  const feedback = (sc: TScope, extra?: string) => {
    const err = errs[sc];
    const conf = sc !== "asr" && conflicts[sc];
    if (!err && !conf && !extra) return null;
    const actBtns = (
      <>
        {err?.retry !== undefined && btn(t("重试", "Retry"), () => toggle(sc, err.retry!), { variant: "secondary", isDisabled: disabled || busy || (sc === "asr" ? recOn : callOn) })}
        {sc !== "asr" && conf && btn(t("载入最新配置", "Load latest configuration"), () => discard(sc), { variant: "secondary", isDisabled: busy })}
      </>
    );
    return (
      <>
        {extra && <p className="text-sm text-danger" role="alert">{extra}</p>}
        {(err || conf) && <StatusAlert status={conf ? "warning" : "danger"} action={actBtns}>{err?.msg ?? t("配置已更新", "Configuration changed")}</StatusAlert>}
      </>
    );
  };
  const callDraftAdapted = !draft.call.modelId.trim() || (() => {
    const hit = liveModels.find((m) => m.selectionKey === mKey(draft.call.providerId, draft.call.modelId));
    return isAdaptedLiveModel(hit?.protocolAdapter ?? adapterForLiveProvider(draft.call.provider), draft.call.modelId);
  })();
  const callSavedAdapted = !call.modelId.trim() || (() => {
    const hit = liveModels.find((m) => m.selectionKey === mKey(call.providerId, call.modelId));
    return isAdaptedLiveModel(hit?.protocolAdapter ?? adapterForLiveProvider(call.provider), call.modelId);
  })();
  const footer = (sc: Scope) => (
    <SettingsSaveBar
      scopeLabel={sc === "tts" ? t("语音合成配置", "Speech configuration") : t("通话配置", "Call configuration")}
      dirty={dirty[sc]} busy={busy} saving={bKind === "save" && bScope === sc}
      disabled={disabled || callOn || conflicts[sc] || (sc === "call" && !callDraftAdapted)} onDiscard={() => discard(sc)} onSave={() => save(sc)}
    />
  );

  const cloudAsr = asr.source === "provider";
  const asrLbl = cloudAsr ? voiceStatus(asr.enabled, asr.hasCredential !== false, t("云端可用", "Cloud ready")) : asr.enabled ? t(...LOCAL_ASR_LBL[asr.status]) : t("已关闭", "Off");
  const asrKey = (cloudAsr && mKey(asr.providerId, asr.modelId)) || LOCAL_ASR;
  const asrOpts = modelOpts(asrModels!, asrKey !== LOCAL_ASR ? asrKey : null, `${asr.modelId} · ${asr.providerId}`, { value: LOCAL_ASR, label: t("本机离线 · SenseVoice", "Local offline · SenseVoice") });
  const callLbl = voiceStatus(call.enabled, call.hasCredential, t(...CALL_LBL[call.status]));
  const asrPct = !cloudAsr && asr.enabled && asr.status === "preparing" && asr.progress !== undefined ? ` ${Math.round(asr.progress <= 1 ? asr.progress * 100 : asr.progress)}%` : "";
  const asrColor = statusColor(asr.enabled, asr.status === "ready" && (!cloudAsr || asr.hasCredential !== false));
  const callColor = statusColor(call.enabled, call.hasCredential && call.status === "ready", call.status === "error");
  const prepErr = asr.status === "error";
  const prevBusy = bKind === "preview";
  const probing = bKind === "probe";
  const asrAct = (
    <div className="kulo-voice-settings-header-actions">
      {!cloudAsr && asr.enabled && (asr.status === "unprepared" || prepErr) && btn(
        prepErr ? t("重试", "Retry") : t("准备本地模型", "Prepare local model"), () => runCheck("prepare"),
        { isDisabled: dis("prepare", recOn), isPending: bKind === "prepare" },
      )}
      {enableSwitch(t("语音转文本", "Speech to text"), asr.enabled, (v) => toggle("asr", v), {
        disabled: disabled || recOn, busy, pending: (bKind === "toggle" || bKind === "asr-source") && bScope === "asr",
      })}
    </div>
  );
  const ttsAct = btn(
    <>{prevBusy ? <Spinner size="sm" color="current" /> : <KuloIcon name="speaker" size={17} />}{previewing ? t("停止试听", "Stop preview") : t("试听音色", "Preview voice")}</>,
    runPreview, { isDisabled: dis("preview", callOn || dirty.tts || !tts.hasCredential), isPending: prevBusy },
  );
  const callAct = (
    <Button
      size="sm" variant="ghost" className="relative" aria-label={t("测试通话", "Test call")}
      isDisabled={dis("probe", callOn || dirty.call || !call.hasCredential || !callSavedAdapted)} isPending={probing} onPress={() => runCheck("probe")}
    >
      <span className={probing ? "invisible" : undefined}>{t("测试通话", "Test call")}</span>
      {probing && <Spinner size="sm" color="current" className="absolute" aria-label={t("正在测试通话", "Testing call")} />}
    </Button>
  );

  return (
    <div className="kulo-voice-settings" aria-busy={busy || undefined}>
      <SettingsSection
        title={t("语音转文本", "Speech to text")} action={asrAct}
        status={<>{chip(`${asrLbl}${asrPct}`, asrColor)}{!cloudAsr && asr.enabled && asr.status === "preparing" && <Spinner size="sm" />}</>}
      >
        {(asrModels!.length > 0 || cloudAsr) && (
          <div className="kulo-form-grid" inert={busy || undefined}>
            <SelectField label={t("识别模型", "Recognition model")} value={asrKey} options={asrOpts} isDisabled={disabled || recOn} onChange={changeAsr} />
          </div>
        )}
        {feedback("asr", asr.enabled ? asr.error : undefined)}
      </SettingsSection>
      <VoiceSettingsFields
        snapshot={saved} draft={draft} ttsModels={ttsModels} liveModels={liveModels} onOpenModels={onOpenModels}
        onToggle={toggle} onToggleAutoAttachFrame={toggleAutoAttachFrame} onSubmit={save} disabled={disabled}
        togglesDisabled={disabled || callOn} busy={busy}
        switching={bKind === "toggle" && bScope !== "asr" ? (bScope as Scope) : undefined}
        autoAttachPending={bKind === "auto-frame" && bScope === "call"}
        callTurnError={turnError}
        onChange={(next) => {
          if (act.lockRef.current) return;
          stopPreview();
          if (next.tts !== draft.tts) clrErr("tts");
          if (next.call !== draft.call) {
            clrErr("call");
            setTurnError(undefined);
          }
          updEd((c) => ({ ...c, draft: next }));
        }}
        ttsStatus={chip(voiceTtsStatusLabel(saved))} callStatus={chip(callLbl, callColor)}
        ttsAction={ttsAct} callAction={callAct} ttsFeedback={feedback("tts")}
        callFeedback={feedback("call", call.error)} ttsFooter={footer("tts")} callFooter={footer("call")}
      />
    </div>
  );
}

export function VoiceModule({ connected, settings, disabled = false, onDirtyChange, onOpenModels }: ModProps & { connected: boolean }) {
  useI18n();
  const ws = useVoiceWorkspace();
  if (!ws) return <p className="text-sm text-muted" role="status">{t("语音配置正在加载", "Loading voice settings")}</p>;
  const err = ws.error && (
    <StatusAlert status="danger" action={btn(t("重试", "Retry"), () => void ws.refresh(), { variant: "secondary", isDisabled: !connected || ws.loading })}>{ws.error}</StatusAlert>
  );
  if (!ws.snapshot) return err || loadingRow(t("加载中…", "Loading…"));
  return (
    <>
      {err}
      <VoiceSettingsEditor snapshot={ws.snapshot} settings={settings} disabled={!connected || disabled} onDirtyChange={onDirtyChange} onOpenModels={onOpenModels} />
    </>
  );
}
