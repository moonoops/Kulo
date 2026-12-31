import { useEffect, useMemo, useRef, useState } from "react";
import { Button, FieldError, Input, Label, Popover, Spinner, Tabs, TextField } from "@heroui/react";
import {
  findLiveVoiceEntry, getLiveModelAdaptation, hasStaticLiveVoicePreview, isValidLiveVoiceToken,
  liveVoiceCatalogForModel, staticPreviewPackForVoiceAdapter,
  type LiveVoiceCatalogEntry, type ModelProtocolAdapter, type VoiceLiveProvider,
} from "@kulo/protocol";
import { SelectField, StatusAlert, type SelectOption } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { pauseOtherMedia } from "../chat/media-message";
import { voiceApi } from "../voice/voice-api";

type PickerTab = "female" | "male" | "custom";
type ActiveAudio = { key: string; ctrl: AbortController; audio?: HTMLAudioElement; url?: string };

const staticBlobCache = new Map<string, Blob>();

function entrySubtitle(entry: LiveVoiceCatalogEntry, zh: boolean): string {
  const lang = zh ? entry.languageZh : entry.language;
  const region = zh ? entry.regionZh : entry.region;
  const primary = !region || region === lang ? lang : `${lang} · ${region}`;
  return primary ? `${primary} · ${entry.id}` : entry.id;
}

export function formatLiveVoiceTriggerText(
  adapter: ModelProtocolAdapter | undefined,
  modelId: string,
  voice: string,
  zh: boolean,
): string {
  const clean = voice.trim();
  if (!clean) return "";
  const entry = findLiveVoiceEntry(adapter, modelId, clean);
  if (!entry) return zh ? `自定义 · ${clean}` : `Custom · ${clean}`;
  if (!entry.gender) return zh ? `${entry.languageZh} (${entry.id})` : `${entry.language} (${entry.id})`;
  const genderLabel = entry.gender === "female" ? (zh ? "女" : "Female") : (zh ? "男" : "Male");
  const region = zh ? (entry.regionZh ?? entry.languageZh) : (entry.region ?? entry.language);
  return `${entry.name} · ${region} · ${genderLabel}`;
}

export function LiveVoicePicker(p: {
  label: string;
  placeholder: string;
  provider?: VoiceLiveProvider;
  providerId?: string;
  adapter?: ModelProtocolAdapter;
  modelId: string;
  voice: string;
  isDisabled?: boolean;
  onChange: (voice: string) => void;
}) {
  const { language } = useI18n();
  const zh = language !== "en";
  const previewLang: "zh" | "en" = zh ? "zh" : "en";

  const adaptation = useMemo(() => getLiveModelAdaptation(p.adapter, p.modelId), [p.adapter, p.modelId]);
  const previewPack = useMemo(() => staticPreviewPackForVoiceAdapter(p.adapter, p.modelId), [p.adapter, p.modelId]);
  const isCatalogReady = adaptation.adapted || p.adapter === "gemini-tts";
  const catalog = useMemo(() => liveVoiceCatalogForModel(p.adapter, p.modelId), [p.adapter, p.modelId]);
  const femaleVoices = useMemo(() => catalog.filter((v) => v.gender === "female"), [catalog]);
  const maleVoices = useMemo(() => catalog.filter((v) => v.gender === "male"), [catalog]);
  const activeEntry = useMemo(() => findLiveVoiceEntry(p.adapter, p.modelId, p.voice), [p.adapter, p.modelId, p.voice]);
  const isCustomSelected = Boolean(p.voice.trim() && !activeEntry);

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>("female");
  const [customDraft, setCustomDraft] = useState("");
  const [customErr, setCustomErr] = useState<string | undefined>();
  const [previewErr, setPreviewErr] = useState<string | undefined>();
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  const audioRef = useRef<ActiveAudio | null>(null);
  const mountedRef = useRef(true);

  const stopPreview = () => {
    const cur = audioRef.current;
    audioRef.current = null;
    cur?.ctrl.abort();
    if (cur?.audio) {
      cur.audio.onended = cur.audio.onerror = null;
      cur.audio.pause();
      cur.audio.removeAttribute("src");
      cur.audio.load();
    }
    if (cur?.url) URL.revokeObjectURL(cur.url);
    if (mountedRef.current) {
      setLoadingKey(null);
      setPlayingKey(null);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPreview();
    };
  }, []);

  useEffect(() => {
    stopPreview();
    setPreviewErr(undefined);
  }, [p.modelId, p.providerId, p.provider, previewLang]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      stopPreview();
      setPreviewErr(undefined);
      setCustomErr(undefined);
    } else {
      if (isCustomSelected && adaptation.supportsCustomVoice) {
        setTab("custom");
        setCustomDraft(p.voice.trim());
      } else {
        setTab(activeEntry?.gender === "male" ? "male" : "female");
        setCustomDraft(isCustomSelected ? p.voice.trim() : "");
      }
      setPreviewErr(undefined);
      setCustomErr(undefined);
    }
    setOpen(next);
  };

  const togglePreview = async (voiceId: string, useStatic: boolean) => {
    const clean = voiceId.trim();
    if (!clean) return;
    const key = `${previewLang}:${clean}`;
    if (playingKey === key || loadingKey === key) {
      stopPreview();
      return;
    }
    stopPreview();
    setPreviewErr(undefined);
    const ctrl = new AbortController();
    const handle: ActiveAudio = { key, ctrl };
    audioRef.current = handle;
    setLoadingKey(key);
    try {
      const staticPack = useStatic && hasStaticLiveVoicePreview(p.adapter, p.modelId, clean) ? previewPack : undefined;
      let blob = staticPack ? staticBlobCache.get(`${staticPack}:${previewLang}:${clean.toLowerCase()}`) : undefined;
      if (!blob) {
        blob = await voiceApi.previewCallVoice(
          {
            provider: p.provider,
            providerId: p.providerId,
            modelId: p.modelId,
            voice: clean,
            lang: previewLang,
            staticPack,
          },
          ctrl.signal,
        );
        if (staticPack) staticBlobCache.set(`${staticPack}:${previewLang}:${clean.toLowerCase()}`, blob);
      }
      if (!mountedRef.current || audioRef.current !== handle) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      handle.url = url;
      handle.audio = audio;
      audio.onended = () => {
        if (audioRef.current === handle) stopPreview();
      };
      audio.onerror = () => {
        if (audioRef.current === handle) {
          stopPreview();
          if (mountedRef.current) setPreviewErr(t("试听音频无法播放", "Unable to play preview audio"));
        }
      };
      pauseOtherMedia(audio);
      await audio.play();
      if (mountedRef.current && audioRef.current === handle) {
        setLoadingKey(null);
        setPlayingKey(key);
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (audioRef.current === handle) stopPreview();
      if (mountedRef.current) {
        setPreviewErr(err instanceof Error && err.message ? err.message : t("试听音色失败", "Voice preview failed"));
      }
    }
  };

  if (adaptation.voiceMode === "simple") {
    const simpleOptions: SelectOption[] = catalog.map((entry) => ({
      value: entry.id,
      label: zh ? `${entry.languageZh} (${entry.id})` : `${entry.language} (${entry.id})`,
    }));
    const activeSimple = simpleOptions.some((o) => o.value === p.voice) ? p.voice : null;
    return (
      <SelectField
        label={p.label}
        value={activeSimple}
        options={simpleOptions}
        placeholder={p.placeholder}
        isDisabled={p.isDisabled || !adaptation.adapted || !simpleOptions.length}
        onChange={p.onChange}
      />
    );
  }

  const triggerText = formatLiveVoiceTriggerText(p.adapter, p.modelId, p.voice, zh);
  const customClean = customDraft.trim();
  const customValid = Boolean(customClean && isValidLiveVoiceToken(customClean));
  const customKey = `${previewLang}:${customClean}`;
  const customLoading = loadingKey === customKey;
  const customPlaying = playingKey === customKey;
  const visibleVoices = tab === "male" ? maleVoices : femaleVoices;

  const applyCustomVoice = () => {
    if (!customClean) {
      setCustomErr(t("请输入自定义音色 ID", "Enter a custom voice ID"));
      return;
    }
    if (!isValidLiveVoiceToken(customClean)) {
      setCustomErr(t("音色 ID 仅支持字母、数字及 ._:- 字符", "Voice ID may only contain letters, digits, and ._:-"));
      return;
    }
    setCustomErr(undefined);
    stopPreview();
    p.onChange(customClean);
    setOpen(false);
  };

  const renderVoiceRow = (entry: LiveVoiceCatalogEntry) => {
    const selected = entry.id === p.voice;
    const key = `${previewLang}:${entry.id}`;
    const isLoading = loadingKey === key;
    const isPlaying = playingKey === key;
    const canPreview = hasStaticLiveVoicePreview(p.adapter, p.modelId, entry.id);
    return (
      <div key={entry.id} className="kulo-voice-picker-row">
        <button
          type="button"
          className="kulo-voice-picker-select"
          aria-pressed={selected}
          onClick={() => {
            p.onChange(entry.id);
            setOpen(false);
          }}
        >
          <span className="kulo-voice-picker-info">
            <span className="kulo-voice-picker-name">{entry.name}</span>
            <span className="kulo-voice-picker-meta">{entrySubtitle(entry, zh)}</span>
          </span>
          {selected && <KuloIcon name="check" size={16} className="shrink-0" />}
        </button>
        {canPreview && (
          <Button
            size="sm"
            variant="ghost"
            isIconOnly
            isPending={isLoading}
            aria-label={isPlaying ? t(`停止试听 ${entry.name}`, `Stop previewing ${entry.name}`) : t(`试听 ${entry.name}`, `Preview ${entry.name}`)}
            onPress={() => void togglePreview(entry.id, true)}
          >
            {isLoading ? <Spinner size="sm" color="current" /> : <KuloIcon name={isPlaying ? "stop" : "play"} size={15} />}
          </Button>
        )}
      </div>
    );
  };

  return (
    <div className="kulo-form-field">
      <Label>{p.label}</Label>
      <Popover isOpen={open} onOpenChange={handleOpenChange}>
        <Button
          variant="secondary"
          fullWidth
          isDisabled={p.isDisabled || !isCatalogReady}
          aria-label={triggerText ? `${p.label}：${triggerText}` : p.label}
          className="kulo-voice-picker-trigger min-w-0 justify-between"
        >
          <span className={triggerText ? "truncate" : "truncate text-muted"}>{triggerText || p.placeholder}</span>
          <KuloIcon name="chevron-down" size={16} className="shrink-0 text-muted" />
        </Button>
        <Popover.Content placement="bottom start" className="w-[min(420px,calc(100vw-24px))]">
          <Popover.Dialog className="flex max-h-[inherit] flex-col gap-3" aria-label={p.label}>
            <Tabs
              selectedKey={tab}
              className="flex min-w-0 flex-col gap-3"
              onSelectionChange={(k) => {
                if (k === "female" || k === "male" || k === "custom") {
                  stopPreview();
                  setPreviewErr(undefined);
                  setTab(k);
                }
              }}
            >
              <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
                <Tabs.List aria-label={t("音色分类", "Voice categories")} className="w-max">
                  <Tabs.Tab id="female" className="w-auto shrink-0 whitespace-nowrap">
                    {t(`女声 (${femaleVoices.length})`, `Female (${femaleVoices.length})`)}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="male" className="w-auto shrink-0 whitespace-nowrap">
                    {t(`男声 (${maleVoices.length})`, `Male (${maleVoices.length})`)}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  {adaptation.supportsCustomVoice && (
                    <Tabs.Tab id="custom" className="w-auto shrink-0 whitespace-nowrap">
                      {t("自定义", "Custom")}
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  )}
                </Tabs.List>
              </Tabs.ListContainer>

              <Tabs.Panel id="female" className="mt-0 p-0">
                <div className="kulo-voice-picker-list kulo-list-surface">
                  {femaleVoices.map(renderVoiceRow)}
                </div>
              </Tabs.Panel>

              <Tabs.Panel id="male" className="mt-0 p-0">
                <div className="kulo-voice-picker-list kulo-list-surface">
                  {maleVoices.map(renderVoiceRow)}
                </div>
              </Tabs.Panel>

              {adaptation.supportsCustomVoice && (
                <Tabs.Panel id="custom" className="mt-0 p-0">
                  <div className="kulo-voice-picker-custom kulo-form-stack">
                    <TextField
                      className="kulo-form-field"
                      variant="secondary"
                      value={customDraft}
                      isDisabled={p.isDisabled}
                      isInvalid={Boolean(customErr)}
                      onChange={(val) => {
                        setCustomDraft(val);
                        if (customErr) setCustomErr(undefined);
                        if (previewErr) setPreviewErr(undefined);
                      }}
                    >
                      <Label>{t("自定义音色 ID", "Custom voice ID")}</Label>
                      <Input
                        placeholder="voice_..."
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            applyCustomVoice();
                          }
                        }}
                      />
                      {customErr && <FieldError>{customErr}</FieldError>}
                    </TextField>
                    <div className="kulo-field-action-row">
                      <Button
                        size="sm"
                        variant="secondary"
                        isDisabled={p.isDisabled || !customValid}
                        isPending={customLoading}
                        onPress={() => void togglePreview(customClean, false)}
                      >
                        {customLoading ? <Spinner size="sm" color="current" /> : <KuloIcon name={customPlaying ? "stop" : "play"} size={15} />}
                        {customPlaying ? t("停止试听", "Stop preview") : t("试听音色", "Preview voice")}
                      </Button>
                      <Button size="sm" variant="primary" isDisabled={p.isDisabled || !customValid} onPress={applyCustomVoice}>
                        {t("使用此音色", "Use voice")}
                      </Button>
                    </div>
                  </div>
                </Tabs.Panel>
              )}
            </Tabs>

            {previewErr && <StatusAlert status="danger">{previewErr}</StatusAlert>}
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    </div>
  );
}
