import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Disclosure, Input, Label, Spinner, TextField } from "@heroui/react";
import type { KuloSettingsView, MemoryPreferenceChange, MemoryPreferencesView, MemoryPreferenceView, PreferenceSourceView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { ReviewDiffView } from "../../identity-document-editor";
import { KuloApiError, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, is409, useDirtyEffect } from "../../lib/async-hooks";
import { subscribeBuiltinMemoryState } from "./builtin-memory-section";
import { SettingsList, SettingsSection } from "./settings-layout";

const path = "/api/builtin-memory/preferences";

function Source({ source }: { source: PreferenceSourceView }) {
  return <div className="min-w-0 break-words">
    <p className="kulo-item-description">{source.title} · {new Date(source.createdAt).toLocaleString()}</p>
    <blockquote className="text-sm">{source.quote}</blockquote>
  </div>;
}

function Versions({ entry }: { entry: MemoryPreferenceView }) {
  const { t } = useI18n();
  return <Disclosure>
    <Disclosure.Heading level={3}>
      <Disclosure.Trigger className="flex w-full min-w-0 items-center justify-between gap-2 text-left">
        <span className="min-w-0 break-words">
          <span className="kulo-item-title block">{entry.text}</span>
          <span className="kulo-item-description">{entry.projectName ?? t("个人", "Personal")} · {t("查看出处", "Sources")}</span>
        </span>
        <Disclosure.Indicator />
      </Disclosure.Trigger>
    </Disclosure.Heading>
    <Disclosure.Content>
      <Disclosure.Body className="flex flex-col gap-2">
        {entry.edited && <p className="kulo-item-description">{t("手动纠正", "Edited")} · {new Date(entry.updatedAt).toLocaleString()}</p>}
        {entry.sources.map(s => <Source key={s.entryId} source={s} />)}
        {entry.previous.length > 0 && <div className="text-xs text-muted">
          <p>{t("旧版本", "Earlier versions")}</p>
          {entry.previous.map((v, i) => <p key={i} className="break-words">{new Date(v.updatedAt).toLocaleDateString()} · {v.text}</p>)}
        </div>}
      </Disclosure.Body>
    </Disclosure.Content>
  </Disclosure>;
}

export function MemoryPreferences({ connected, onDirtyChange }: {
  settings: KuloSettingsView; connected: boolean; onSettingsUpdated: (settings: KuloSettingsView) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<MemoryPreferencesView>();
  const [edit, setEdit] = useState<{ id: string; draft: string; revision: string }>();
  const [forget, setForget] = useState<MemoryPreferenceView>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const flight = useRef(false), generation = useRef(0);
  const load = useCallback(async () => {
    if (!connected) return;
    const n = ++generation.current;
    try {
      const next = await rest.get<MemoryPreferencesView>(path);
      if (n !== generation.current) return;
      setView(next);
      setUnavailable(false);
      setError(undefined);
    } catch (e) {
      if (n !== generation.current) return;
      setView(undefined);
      if (e instanceof KuloApiError && e.status === 404) setUnavailable(true);
      else setError(formatRedactedError(e, t("无法加载偏好", "Could not load preferences")));
    }
  }, [connected, t]);

  useEffect(() => {
    if (!connected) {
      setView(undefined);
      setForget(undefined);
      return;
    }
    void load();
    const off = subscribeBuiltinMemoryState(() => {
      setView(undefined);
      setForget(undefined);
      setEdit(undefined);
      void load();
    });
    return () => { generation.current++; off(); };
  }, [connected, load]);

  const editing = view?.entries.find(e => e.id === edit?.id);
  const conflict = !!edit && edit.revision !== view?.revision;
  useDirtyEffect(!!pending || (!!edit && edit.draft !== editing?.text), onDirtyChange);

  const save = async (change: MemoryPreferenceChange) => {
    if (flight.current || !connected || !view) return;
    flight.current = true;
    const n = ++generation.current;
    setPending("id" in change ? change.id : "cleanup");
    setError(undefined);
    try {
      const result = await rest.post<MemoryPreferencesView>(path, change);
      if (n !== generation.current) return;
      setView(result);
      setEdit(undefined);
    } catch (e) {
      if (n !== generation.current) return;
      if (is409(e)) {
        await load();
        setError(t("内容已更新，请核对后再操作。", "This changed elsewhere. Check the latest version first."));
      } else setError(formatRedactedError(e, t("未能保存，请重试。", "Could not save. Try again.")));
    } finally {
      flight.current = false;
      setPending(undefined);
      setForget(undefined);
    }
  };

  if (unavailable) return null;
  const title = t("长期偏好", "Preferences");
  const locked = !connected || !!pending || !!edit;
  const revision = view?.revision ?? "";
  return <SettingsSection title={title}>
    {error && <StatusAlert status="danger" action={!view && <Button size="sm" variant="secondary" isDisabled={!connected} onPress={() => void load()}>{t("重试", "Retry")}</Button>}>{error}</StatusAlert>}
    {!connected ? <p role="status" className="text-sm text-muted">{t("连接后可查看偏好", "Reconnect to view preferences")}</p>
      : !view && !error ? <Spinner size="sm" aria-label={t("加载偏好", "Loading preferences")} />
        : view && !view.enabled ? <p role="status" className="text-sm text-muted">{t("内置记忆未启用", "Built-in memory is inactive")}</p>
          : view && !view.entries.length && !view.proposals.length && <p className="text-sm text-muted">{t("还没有保存的偏好", "No saved preferences")}</p>}
    {view?.cleanupPending && <StatusAlert status="warning" action={<Button variant="secondary" size="sm" isDisabled={locked}
      onPress={() => void save({ action: "cleanup", expectedRevision: revision })}>{t("重试清理", "Retry cleanup")}</Button>}>
      {t("已停止使用这条偏好，清理尚未完成。", "This preference is no longer used. Cleanup is incomplete.")}
    </StatusAlert>}
    {!!view?.proposals.length && <SettingsList label={t("待确认偏好", "Suggested preferences")}>
      {view.proposals.map(proposal => <div className="flex min-w-0 flex-col gap-2 p-4" key={proposal.id}>
        <p className="kulo-group-title">{proposal.projectName ?? t("个人", "Personal")} · {t("待确认", "For review")}</p>
        {proposal.current && <ReviewDiffView value={proposal.current} other={proposal.text} />}
        <ReviewDiffView value={proposal.text} other={proposal.current ?? ""} added />
        <Source source={proposal.source} />
        <div className="flex flex-wrap gap-2">
          {(["accept", "once", "dismiss"] as const).map(action => <Button key={action} size="sm" variant={action === "accept" ? "primary" : "tertiary"}
            isDisabled={locked} onPress={() => void save({ action, id: proposal.id, expectedRevision: revision })}>
            {action === "accept" ? t("采用", "Accept") : action === "once" ? t("仅这次", "Just this time") : t("保留原值", "Keep current")}
          </Button>)}
        </div>
      </div>)}
    </SettingsList>}
    {!!view?.entries.length && <SettingsList label={title}>
      {view.entries.map(e => <div key={e.id} className="flex min-w-0 flex-col gap-3 p-4">
        <Versions entry={e} />
        {edit?.id === e.id ? <div className="kulo-form-stack">
          <TextField className="kulo-form-field" variant="primary" value={edit.draft} onChange={draft => setEdit({ ...edit, draft })} isDisabled={!!pending}>
            <Label>{t("纠正偏好", "Edit preference")}</Label>
            <Input autoFocus />
          </TextField>
          {edit.draft !== e.text && <div className="flex min-w-0 flex-col gap-1">
            <ReviewDiffView value={e.text} other={edit.draft} />
            <ReviewDiffView value={edit.draft} other={e.text} added />
          </div>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" isDisabled={!!pending} onPress={() => setEdit(undefined)}>{t("取消", "Cancel")}</Button>
            {conflict ? <Button variant="secondary" size="sm" onPress={() => { setEdit({ ...edit, revision }); setError(undefined); }}>{t("已核对最新版本", "Use latest version")}</Button>
              : <Button variant="primary" size="sm" isPending={pending === e.id}
                isDisabled={!!pending || edit.draft.trim() === e.text || [...edit.draft.trim()].length < 2 || [...edit.draft.trim()].length > 120}
                onPress={() => void save({ action: "edit", id: e.id, expectedRevision: revision, text: edit.draft })}>{t("保存", "Save")}</Button>}
          </div>
        </div> : <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" isDisabled={locked} aria-label={t("纠正", "Edit") + " " + e.text}
            onPress={() => setEdit({ id: e.id, revision, draft: e.text })}>{t("纠正", "Edit")}</Button>
          <Button variant="ghost" size="sm" isDisabled={locked} aria-label={t("忘记", "Forget") + " " + e.text}
            onPress={() => setForget(e)}>{t("忘记", "Forget")}</Button>
        </div>}
      </div>)}
    </SettingsList>}
    {view && edit && !editing && <Button size="sm" variant="ghost" onPress={() => setEdit(undefined)}>{t("放弃失效的修改", "Discard outdated edit")}</Button>}
    <ConfirmDialog open={!!forget} title={t("忘记这条偏好？", "Forget this preference?")}
      description={<><p className="break-words">{forget?.text}</p><p>{t("将撤销所有版本和相关依据，暂停依赖它的计划。聊天记录仍保留，第三方已收到的内容不会远程删除。", "All versions and their sources will be excluded and dependent plans paused. Chats and third-party copies remain.")}</p></>}
      confirmLabel={t("忘记", "Forget")} isPending={!!pending} isConfirmDisabled={!connected}
      onCancel={() => setForget(undefined)} onConfirm={() => forget && void save({ action: "forget", id: forget.id, confirm: true, expectedRevision: revision })} />
  </SettingsSection>;
}
