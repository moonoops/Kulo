import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Input, Label, Spinner, Tabs, TextField } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { IdentityDocumentEditor } from "../../identity-document-editor";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useDirtyEffect, useSettingsBlockDraft } from "../../lib/async-hooks";
import { MemorySettingsPanel } from "./builtin-memory-section";
import { RecentWorkPanel, usePersonalityControls } from "./personality-controls";
import { recentWorkUpdateKey, type RecentWorkSource } from "./recent-work-updates";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SettingsList } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn } from "./settings-shared-utils";

type View = "identity" | "relationship" | "preferences" | "memory" | "recent";
type ChildKey = "identity" | "relationship" | "preferences" | "memory";
const conflictMsg = () => t("显示名称已被其他会话更新，本地修改已保留。", "The display name changed in another window. Your draft is preserved.");

export function IdentityModule({
  profileOnly, settings, onSettingsUpdated, onDirtyChange, entryIntent, onIntentHandled, topicId, recentWorkSource, connected = true,
}: {
  profileOnly?: boolean; settings: KuloSettingsView; onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  topicId?: string; recentWorkSource?: RecentWorkSource; connected?: boolean;
}) {
  useI18n();
  const presBlock = settings.blocks.presentation;
  const idBlock = settings.blocks.identity;
  const [view, setView] = useState<View>("identity");
  const recentActive = view === "recent" && connected;
  const recentKey = useMemo(
    () => (recentActive && recentWorkSource ? recentWorkUpdateKey(recentWorkSource, topicId) : undefined),
    [recentActive, topicId, recentWorkSource?.tickets, recentWorkSource?.topics, recentWorkSource?.projects],
  );
  const p = usePersonalityControls(topicId, recentActive, recentKey);
  useEffect(() => {
    if (entryIntent?.module !== "identity") return;
    if (entryIntent.intent === "configure-memory" && !profileOnly) setView("memory");
    else if (entryIntent.intent === "edit-identity") setView("identity");
    else return;
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, onIntentHandled]);

  const pres = useSettingsBlockDraft({
    block: "presentation", serverRevision: presBlock.revision, serverValue: presBlock.value,
    onSettingsUpdated, markConflictOnExternalChange: true,
    equals: (a, b) => a.agentName === b.agentName,
    conflictMessage: conflictMsg(), fallbackError: t("保存失败", "Failed to save"),
  });
  const presRef = useRef(pres);
  presRef.current = pres;
  const [flags, setFlags] = useState<{ d: Partial<Record<ChildKey, boolean>>; b: Partial<Record<ChildKey, boolean>> }>({ d: {}, b: {} });
  const handlers = useMemo(() => {
    const mk = (g: "d" | "b") => Object.fromEntries(
      (["identity", "relationship", "preferences", "memory"] as const).map((k) => [
        k, (v: boolean) => setFlags((c) => (Boolean(c[g][k]) === v ? c : { ...c, [g]: { ...c[g], [k]: v } })),
      ]),
    ) as Record<ChildKey, (v: boolean) => void>;
    return { dirty: mk("d"), busy: mk("b") };
  }, []);
  const tabBusy = Object.values(flags.b).some(Boolean);
  useSettingsPending(p.saving || pres.busy);
  useDirtyEffect(pres.dirty || Object.values(flags.d).some(Boolean), onDirtyChange);

  const savePres = async (retry = false) => {
    const cur = presRef.current;
    if (cur.busy || !cur.dirty) return;
    const name = cur.draft.agentName.trim();
    if (!name || name.length > 80) {
      cur.setError(t("显示名称须为1至80个字符。", "The display name must contain 1 to 80 characters."));
      return;
    }
    const stale = cur.conflict || cur.baseRevision !== presBlock.revision;
    if (stale && !retry) {
      cur.setConflict(true);
      return;
    }
    if (stale) {
      const latest = await kuloRest.getSettings().catch((e) => {
        cur.setError(e instanceof Error && e.message ? e.message : t("保存失败", "Failed to save"));
        return undefined;
      });
      if (!latest) return;
      const b = latest.blocks.presentation;
      if (name === b.value.agentName) {
        cur.syncBase(b.revision, b.value);
        onSettingsUpdated(latest);
        return;
      }
      await cur.saveDraft({ ...b.value, agentName: name }, b.revision);
      return;
    }
    await cur.saveDraft({ ...cur.baseValue, agentName: name });
  };

  const onSaved = () => void p.refresh();
  const panels: ReadonlyArray<[View, string, ReactNode]> = [
    ["identity", t("身份约定", "Identity"), (
      <div className="kulo-settings-form gap-6">
        <div className="kulo-form-stack">
          <SettingsList label={t("显示名称", "Display name")}>
            <TextField
              isRequired maxLength={80} value={pres.draft.agentName} isReadOnly={pres.busy} fullWidth className="kulo-settings-row"
              isInvalid={Boolean(pres.error && !pres.conflict)}
              onChange={(agentName) => pres.setDraft((c) => ({ ...c, agentName }))}
            >
              <Label className="kulo-field-label">
                {t("显示名称", "Display name")}
                {pres.busy && <Spinner size="sm" aria-label={t("正在保存", "Saving")} />}
              </Label>
              <Input
                variant="secondary" onBlur={() => void savePres()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void savePres();
                  }
                }}
              />
            </TextField>
          </SettingsList>
          {(pres.error || pres.conflict) && (
            <StatusAlert
              status={pres.conflict ? "warning" : "danger"}
              action={
                <div className="flex items-center gap-2">
                  {actionBtn(t("重试", "Retry"), () => void savePres(true), { variant: "secondary", isDisabled: pres.busy })}
                  {pres.conflict && <Button size="sm" variant="tertiary" isDisabled={pres.busy} onPress={() => void pres.reloadLatest()}>{t("使用最新值", "Use latest")}</Button>}
                </div>
              }
            >
              {pres.error ?? conflictMsg()}
            </StatusAlert>
          )}
        </div>
        {!p.snapshot && p.error && <StatusAlert status="danger" action={actionBtn(t("重试", "Retry"), onSaved, { variant: "secondary" })}>{p.error}</StatusAlert>}
        <IdentityDocumentEditor
          directoryRevision={idBlock.directoryRevision} file="identity-agreement.md" onSaved={onSaved}
          readFile={kuloRest.readIdentityAgreement} loadPreset={kuloRest.readIdentityPreset}
          identityProposal={p.snapshot?.identityProposal} onDismissProposal={p.dismissProposal}
          onDirtyChange={handlers.dirty.identity} onBusyChange={handlers.busy.identity}
        />
      </div>
    )],
    ["relationship", t("协作关系", "Collaboration"), (
      <div className="kulo-settings-form gap-7">
        <IdentityDocumentEditor
          directoryRevision={idBlock.directoryRevision} file="relationship.md" directSave onSaved={onSaved}
          refreshKey={p.snapshot?.relationshipStatus.lastUpdatedAt ?? undefined}
          onDirtyChange={handlers.dirty.relationship} onBusyChange={handlers.busy.relationship}
        />
      </div>
    )],
    ["preferences", t("主动提醒偏好", "Proactive preferences"), (
      <div className="kulo-settings-form gap-7">
        <IdentityDocumentEditor
          directoryRevision={idBlock.directoryRevision} file="proactive-preferences.md" onSaved={onSaved}
          onDirtyChange={handlers.dirty.preferences} onBusyChange={handlers.busy.preferences}
        />
      </div>
    )],
    ["memory", t("长期记忆", "Long-term memory"), (
      <MemorySettingsPanel connected={connected} settings={settings} topics={recentWorkSource?.topics} onBusyChange={handlers.busy.memory} />
    )],
    ["recent", t("近期工作", "Recent work"), <RecentWorkPanel controls={p} />],
  ];
  const visible = panels.filter(([id]) => !profileOnly || id !== "memory");
  return (
    <Tabs selectedKey={view} onSelectionChange={(k) => setView(String(k) as View)} className="kulo-settings-form kulo-identity-tabs gap-7">
      <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0" inert={tabBusy || undefined} aria-busy={tabBusy || undefined}>
        <Tabs.List aria-label={t("记忆视图", "Memory views")} className="w-max">
          {visible.map(([id, label]) => (
            <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap px-1.5 text-sm sm:px-3">{label}<Tabs.Indicator /></Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      {visible.map(([id, , content]) => <Tabs.Panel key={id} id={id} shouldForceMount className="min-h-0 flex-1 data-[inert=true]:hidden">{content}</Tabs.Panel>)}
    </Tabs>
  );
}
