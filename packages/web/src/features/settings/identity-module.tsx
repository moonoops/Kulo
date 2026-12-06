import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Input, Label, Spinner, Tabs, TextField } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { IdentityDocumentEditor } from "../../identity-document-editor";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { memoryEvents, requestMemoryConnectionFocus } from "./memory-service-events";
import { MemoryServicePanel } from "./memory-service-panel";
import { RecentWorkPanel, RelationshipUpdateControls, usePersonalityControls } from "./personality-controls";
import { recentWorkUpdateKey, type RecentWorkSource } from "./recent-work-updates";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SettingsList } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, useDirtyEffect, useKeyedAction } from "./settings-shared-utils";

type View = "identity" | "relationship" | "memory" | "recent";
type ChildKey = "identity" | "relationship" | "memory";
const conflictMsg = () => t("显示名称已被其他会话更新，本地修改已保留。", "The display name changed in another window. Your draft is preserved.");

export function IdentityModule({
  settings, onSettingsUpdated, onDirtyChange, entryIntent, onIntentHandled, topicId, recentWorkSource, connected = true,
}: {
  settings: KuloSettingsView; onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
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
  useEffect(() => memoryEvents.on("focus", () => setView("memory")), []);
  useEffect(() => {
    if (entryIntent?.module !== "identity") return;
    if (entryIntent.intent === "configure-memory") {
      setView("memory");
      requestMemoryConnectionFocus();
    } else if (entryIntent.intent === "edit-identity") setView("identity");
    else return;
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, onIntentHandled]);

  const [pres, setPres] = useState(() => ({ rev: presBlock.revision, value: presBlock.value, name: presBlock.value.agentName, conflict: false }));
  const [flags, setFlags] = useState<{ d: Partial<Record<ChildKey, boolean>>; b: Partial<Record<ChildKey, boolean>> }>({ d: {}, b: {} });
  const presAct = useKeyedAction(t("保存失败", "Failed to save"));
  const presRef = useRef(pres);
  presRef.current = pres;
  const handlers = useMemo(() => {
    const mk = (g: "d" | "b") => Object.fromEntries(
      (["identity", "relationship", "memory"] as const).map((k) => [
        k, (v: boolean) => setFlags((c) => (Boolean(c[g][k]) === v ? c : { ...c, [g]: { ...c[g], [k]: v } })),
      ]),
    ) as Record<ChildKey, (v: boolean) => void>;
    return { dirty: mk("d"), busy: mk("b") };
  }, []);
  const busy = Boolean(presAct.busy);
  const tabBusy = Object.values(flags.b).some(Boolean);
  useSettingsPending(p.saving || busy);
  useDirtyEffect(pres.name !== pres.value.agentName || Object.values(flags.d).some(Boolean) || p.dirty, onDirtyChange);
  useEffect(() => {
    if (presBlock.revision === pres.rev) return;
    setPres((cur) => (cur.name !== cur.value.agentName
      ? { ...cur, conflict: true } : { rev: presBlock.revision, value: presBlock.value, name: presBlock.value.agentName, conflict: false }));
  }, [presBlock.revision, presBlock.value, pres.rev]);

  const patchPres = (next: typeof pres) => {
    presRef.current = next;
    setPres(next);
  };
  const acceptPres = (next: KuloSettingsView, replaceName: boolean, clearConflict = false) => {
    const b = next.blocks.presentation;
    patchPres({ rev: b.revision, value: b.value, name: replaceName ? b.value.agentName : presRef.current.name, conflict: clearConflict ? false : presRef.current.conflict });
    onSettingsUpdated(next);
  };
  const reloadLatest = () => presAct.run("reload", async () => acceptPres(await kuloRest.getSettings(), true, true), {
    onError: (msg) => presAct.setError(msg || t("加载最新配置失败", "Failed to load the latest settings")),
  });
  const savePres = async (retry = false) => {
    const { lockRef, setBusy, setError, mounted } = presAct;
    const cur = presRef.current;
    if (lockRef.current || cur.name === cur.value.agentName) return;
    const name = cur.name.trim();
    if (!name || name.length > 80) return setError(t("显示名称须为1至80个字符。", "The display name must contain 1 to 80 characters."));
    const conflict = cur.conflict || cur.rev !== presBlock.revision;
    if (conflict && !retry) return setPres((s) => ({ ...s, conflict: true }));
    lockRef.current = true;
    setBusy("save");
    setError(undefined);
    try {
      let base = cur;
      if (conflict) {
        acceptPres(await kuloRest.getSettings(), false);
        base = presRef.current;
      }
      if (name === base.value.agentName) patchPres({ ...base, name, conflict: false });
      else acceptPres((await kuloRest.saveSettingsBlock("presentation", base.rev, { ...base.value, agentName: name })).settings, true, true);
    } catch (err) {
      if (mounted.current) {
        if (err instanceof KuloApiError && err.status === 409) {
          setPres((s) => ({ ...s, conflict: true }));
          setError(conflictMsg());
        } else setError(err instanceof Error && err.message ? err.message : t("保存失败", "Failed to save"));
      }
    } finally {
      lockRef.current = false;
      if (mounted.current) setBusy(undefined);
    }
  };

  const onSaved = () => void p.refresh();
  const panels: ReadonlyArray<[View, string, ReactNode]> = [
    ["identity", t("身份约定", "Identity"), (
      <div className="kulo-settings-form gap-6">
        <div className="kulo-form-stack">
          <SettingsList label={t("显示名称", "Display name")}>
            <TextField
              isRequired maxLength={80} value={pres.name} isReadOnly={busy} fullWidth className="kulo-settings-row"
              isInvalid={Boolean(presAct.error && !pres.conflict)} onChange={(name) => patchPres({ ...presRef.current, name })}
            >
              <Label className="kulo-field-label">{t("显示名称", "Display name")}{busy && <Spinner size="sm" aria-label={t("正在保存", "Saving")} />}</Label>
              <Input
                variant="secondary" onBlur={() => savePres()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void savePres();
                  }
                }}
              />
            </TextField>
          </SettingsList>
          {(presAct.error || pres.conflict) && (
            <StatusAlert status={pres.conflict ? "warning" : "danger"} action={
              <div className="flex items-center gap-2">
                {actionBtn(t("重试", "Retry"), () => savePres(true), { variant: "secondary", isDisabled: busy })}
                {pres.conflict && <Button size="sm" variant="tertiary" isDisabled={busy} onPress={reloadLatest}>{t("使用最新值", "Use latest")}</Button>}
              </div>
            }>{presAct.error ?? conflictMsg()}</StatusAlert>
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
        <RelationshipUpdateControls controls={p} />
        <IdentityDocumentEditor
          directoryRevision={idBlock.directoryRevision} file="relationship.md" directSave onSaved={onSaved}
          refreshKey={p.snapshot?.relationshipStatus.lastUpdatedAt ?? undefined}
          onDirtyChange={handlers.dirty.relationship} onBusyChange={handlers.busy.relationship}
        />
      </div>
    )],
    ["memory", t("长期记忆", "Long-term memory"), (
      <MemoryServicePanel
        settings={settings} connected={connected} onSettingsUpdated={onSettingsUpdated}
        onDirtyChange={handlers.dirty.memory} onBusyChange={handlers.busy.memory}
      />
    )],
    ["recent", t("近期工作", "Recent work"), <RecentWorkPanel controls={p} />],
  ];
  return (
    <Tabs selectedKey={view} onSelectionChange={(k) => setView(String(k) as View)} className="kulo-settings-form kulo-identity-tabs gap-7">
      <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0" inert={tabBusy || undefined} aria-busy={tabBusy || undefined}>
        <Tabs.List aria-label={t("记忆视图", "Memory views")} className="w-max">
          {panels.map(([id, label]) => (
            <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap px-1.5 text-sm sm:px-3">{label}<Tabs.Indicator /></Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      {panels.map(([id, , content]) => <Tabs.Panel key={id} id={id} shouldForceMount className="min-h-0 flex-1 data-[inert=true]:hidden">{content}</Tabs.Panel>)}
    </Tabs>
  );
}
