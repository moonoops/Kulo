import { useEffect, useState } from "react";
import { Button } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { isFactoryRoleText, isKuloMainBrainProvider, isPlanServiceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { isCatAppearance } from "../../components/cat-catalog";
import { saveCatPreferences, useCatPreferences } from "../../components/cat-preferences";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { followedModel, specialistRole } from "../collaboration/workspace-agents";
import { AgentModelField } from "./agent-model-field";
import { KuloSoulTab, useKuloSoul } from "./agent-soul-editor";
import { TabStrip } from "./model-selection-fields";
import { distinctLabels } from "./option-labels";
import { SubconsciousModelConfirmation, useSubconsciousModel } from "./subconscious-model";
import { useSettingsPending } from "./settings-save-activity";
import { WorkspaceAvatarPicker } from "./workspace-avatar";
import "./agent-editor.css";

interface AgentEditorProps {
  id?: string;
  initialTab?: "basic" | "soul" | "instructions" | "memory";
  settings: P.KuloSettingsView | null;
  envs: P.EnvNodeDescriptor[];
  topics?: P.TopicSummary[];
  connected: boolean;
  onSettingsUpdated: (settings: P.KuloSettingsView) => void;
  onCreated?: (topicId: string) => void;
  onClose: () => void;
}

const defaultAvatars = ["gameboy-bot", "bunny", "owl", "mini-astro", "fox", "solar-spark", "koala", "panda"];
const normalize = (name: string) => name.trim().normalize("NFKC").toLowerCase();
type LegacyDraft = Pick<P.RolePreset, "id" | "label" | "prompt">;

function customRoles(settings: P.KuloSettingsView | null): LegacyDraft[] {
  return Object.values(settings?.blocks.roles.value ?? {}).flatMap(({ id, label, prompt }) =>
    !label.trim() || (isFactoryRoleText(id, "label", label) && isFactoryRoleText(id, "prompt", prompt))
      ? [] : [{ id, label, prompt }]);
}

function agentDraft(agent?: P.WorkspaceAgent, existing: P.WorkspaceAgent[] = []): P.WorkspaceAgentInput {
  const initial = agent ?? existing.find((a) => a.id === "kulo");
  return {
    ...(agent && { id: agent.id, revision: agent.revision }),
    name: agent?.name ?? "",
    avatar: agent ? agent.avatar ?? null : defaultAvatars.find((id) => !existing.some((a) => a.avatar === id)) ?? defaultAvatars[0],
    assistant: initial?.assistant ?? null,
    thinkingLevelOverride: agent?.thinkingLevelOverride,
    instructions: agent?.instructions ?? "", memory: agent?.memory ?? "",
  };
}

export function AgentEditor({ id: requestedId, initialTab, settings, envs, topics, connected, onSettingsUpdated, onCreated, onClose }: AgentEditorProps) {
  const { t } = useI18n();
  const { agents, editTopic } = useCollaboration();
  const cat = useCatPreferences();
  const id = requestedId && isPlanServiceAgent(agents.find(a => a.id === requestedId) ?? { id: requestedId }) ? "kulo" : requestedId;
  const current = agents.find(agent => agent.id === id);
  const [role, setRole] = useState(() => specialistRole(current));
  const [base, setBase] = useState(() => agentDraft(current, agents));
  const [draft, setDraft] = useState(base);
  const [confirm, setConfirm] = useState<"delete" | "reload" | "model" | "grant" | "pause">();
  const [imported, setImported] = useState<string>();
  const [replacement, setReplacement] = useState<LegacyDraft>();
  const [blocked, setBlocked] = useState<P.TopicSummary>();
  const [stale, setStale] = useState(false);
  const [pendingRefresh, setPendingRefresh] = useState(false);
  const action = useKeyedAction(t("操作失败，请重试。", "Action failed. Please retry."));
  const selected = draft.assistant ?? followedModel(agents, settings);
  const isKulo = id === "kulo";
  const soul = useKuloSoul(isKulo, connected, settings?.blocks.identity.directoryRevision ?? 0);
  const subconscious = useSubconsciousModel({ enabled: isKulo, connected, revision: base.revision, settings, envs,
    primary: draft.assistant, original: base.assistant });
  const busy = Boolean(action.busy) || subconscious.busy || soul.busy;
  useSettingsPending(busy);
  const agentDirty = JSON.stringify(draft) !== JSON.stringify(base);
  const dirty = agentDirty || (isKulo && (soul.dirty || subconscious.dirty));
  const name = draft.name.trim();
  const normalized = normalize(name);
  const duplicate = name && agents.find((a) => a.id !== id && normalize(a.name) === normalized);
  const reserved = normalized.startsWith("@") || ["all", "所有人", "全体成员", "全员"].includes(normalized);
  const missing = Boolean(id && !base.id);
  const title = role === "evolver" ? t("Evolver · 复盘", "Evolver · Review")
    : id ? t("Agent 设置", "Agent settings") : t("新建 Agent", "New Agent");
  const choices = id ? [] : customRoles(settings);
  const labels = distinctLabels(choices, role => role.label, role => role.id);
  const needsModel = Boolean((imported && !draft.assistant)
    || (isKulo && draft.assistant?.mainBrain && !isKuloMainBrainProvider(draft.assistant.mainBrain.provider)));
  const editingPermission = confirm === "grant" || confirm === "pause" || confirm === "model";
  const brain = draft.assistant?.mainBrain;
  const previousBrain = base.assistant?.mainBrain;
  const modelChanged = draft.assistant?.defaultModel !== base.assistant?.defaultModel
    || draft.assistant?.defaultProvider !== base.assistant?.defaultProvider
    || brain?.provider !== previousBrain?.provider || brain?.clientId !== previousBrain?.clientId || brain?.modelId !== previousBrain?.modelId;
  const bindingChanged = modelChanged || draft.assistant?.thinkingLevel !== base.assistant?.thinkingLevel;
  const overrideChanged = !draft.assistant && draft.thinkingLevelOverride !== base.thinkingLevelOverride;
  const soulBlocked = isKulo && soul.dirty && (soul.tooLarge || soul.conflict || soul.loading || !soul.read);
  const onlySubconscious = isKulo && !agentDirty && !soul.dirty && (subconscious.dirty || editingPermission);
  const canSave = !busy && !pendingRefresh && connected && !missing && !stale && !soulBlocked
    && (onlySubconscious || Boolean(name) && !duplicate && !reserved && !needsModel)
    && (!id || dirty || editingPermission) && (!isKulo || (!subconscious.blocked && (!editingPermission || subconscious.ready)));
  const update = (patch: Partial<P.WorkspaceAgentInput>) => {
    if (isKulo && "assistant" in patch) subconscious.freeze();
    setDraft((cur) => ({ ...cur, ...patch }));
    if (!stale) action.setError(undefined);
  };
  function importDraft(role: LegacyDraft) {
    // A legacy role is only a text template. Keep its id and its execution
    // permissions out of the new member, even when the two names match.
    setImported(role.id);
    setReplacement(undefined);
    update({ name: role.label, instructions: role.prompt, assistant: null });
  }
  function applySnapshot(next: P.WorkspaceAgent) {
    const input = agentDraft(next);
    setRole(specialistRole(next));
    setBase(input);
    setDraft(input);
    setStale(false);
  }
  // A chat shortcut can finish saving just as this editor opens. Only advance an untouched form.
  useEffect(() => {
    if (!current || dirty || busy || confirm || stale || pendingRefresh || (base.id && current.revision <= (base.revision ?? 0))) return;
    applySnapshot(current);
  }, [current, dirty, busy, confirm, stale, pendingRefresh, base.id, base.revision]);
  function failure(message: string, cause: unknown) {
    setConfirm(undefined);
    const code = cause instanceof KuloApiError ? cause.code : undefined;
    if (code === "collaboration_changed" || code === "specialist_binding_changed" || code === "settings_changed" || code === "subconscious_model_changed") {
      setStale(true);
      action.setError(t("其他窗口已修改这个 Agent。你的草稿已保留。", "This Agent changed elsewhere. Your draft is preserved."));
    } else if (code === "agent_name_in_use") action.setError(t("名称已使用。", "This name is already in use."));
    else if (code === "last_member") action.setError(t("该 Agent 是话题的唯一成员。请先添加其他成员。", "This Agent is the only member of a topic. Add another member first."));
    else if (code === "collaboration_busy") action.setError(t("Agent 正在工作，请稍后重试。", "This Agent is busy. Please try again later."));
    else action.setError(message);
  }

  function reload() {
    void action.run("reload", async () => {
      if (role || isKulo) onSettingsUpdated(await kuloRest.getSettings());
      const [list] = await Promise.all([
        collaborationApi.listAgents(),
        ...(isKulo ? [soul.reload()] : []),
      ]);
      const next = list.find((a) => a.id === id);
      if (!next) throw new Error(t("找不到这个 Agent。", "Agent not found."));
      return next;
    }, { onSuccess: (next) => { applySnapshot(next); if (isKulo) subconscious.reset(); setConfirm(undefined); }, onError: failure });
  }
  async function refreshKulo() {
    const next = await kuloRest.getSettings();
    onSettingsUpdated(next);
    const appearance = next.blocks.presentation.value.avatar;
    if (isCatAppearance(appearance) && !saveCatPreferences({ appearance })) {
      throw new Error(t("头像偏好无法保存。", "Unable to save the avatar preference."));
    }
  }
  function save(consent?: "grant" | "pause") {
    if (!canSave) return;
    if (isKulo && subconscious.needsDecision && !consent) {
      subconscious.freeze();
      return setConfirm("model");
    }
    const subconsciousModel = isKulo ? subconscious.input(consent) : undefined;
    if (consent && !subconsciousModel) return;
    setConfirm(undefined);
    void action.run("save", async () => {
      let saved = current;
      if (!id || agentDirty || subconsciousModel) {
        const change: P.WorkspaceAgentInput | P.KuloSubconsciousEdit = role ? {
          id, revision: base.revision, name, avatar: draft.avatar,
          ...(bindingChanged && { assistant: draft.assistant }),
          ...(overrideChanged && { thinkingLevelOverride: draft.thinkingLevelOverride ?? null }),
          ...((bindingChanged || overrideChanged) && { expectedModelRevision: settings?.blocks.model.revision }),
          ...(brain && bindingChanged && { expectedRolesRevision: settings?.blocks.roles.revision }),
        } : subconsciousModel && !agentDirty && base.revision !== undefined ? { id: "kulo", revision: base.revision, subconsciousModel }
          : { ...draft, name, ...(subconsciousModel && { subconsciousModel }) };
        saved = await collaborationApi.saveAgent(change);
        if (isKulo) {
          applySnapshot(saved);
          setPendingRefresh(true);
          if (subconsciousModel || bindingChanged) subconscious.reset();
          await refreshKulo();
          setPendingRefresh(false);
        }
      }
      if (isKulo && soul.dirty) {
        const res = await soul.save();
        if (!res.ok) return null;
      }
      return saved!;
    }, { onSuccess: (saved) => {
      if (!saved) return;
      onClose();
      if (!id) onCreated?.(saved.topicId);
    }, onError: failure });
  }
  function confirmRemove() {
    const topic = topics?.find((t) => !t.deletedAt && t.collaboration && t.collaboration.kind !== "direct"
      && t.collaboration.members.length === 1 && t.collaboration.members[0] === id);
    if (!topic) return setConfirm("delete");
    if (topic.archived) return action.setError(t(
      `「${topic.title}」只有 ${base.name} 一位成员。请先还原它并添加其他成员。`,
      `${base.name} is the only member of “${topic.title}”. Restore it and add another member first.`,
    ));
    setBlocked(topic);
  }
  function remove() {
    if (busy || !connected || !id || isKulo || role || base.revision === undefined) return;
    const revision = base.revision;
    void action.run("delete", () => collaborationApi.deleteAgent(id, revision), { onSuccess: onClose, onError: failure });
  }
  const note = (key: "instructions" | "memory", label: string) => (
    <FormField ariaLabel={label} multiline rows={12} value={draft[key] ?? ""} maxLength={32_000}
      isReadOnly={busy} inputClassName="kulo-agent-document" onChange={(text) => update({ [key]: text })} />
  );
  const general = (
    <div className="kulo-form-stack items-center">
      <WorkspaceAvatarPicker name={draft.name} avatar={draft.avatar ?? (isKulo ? cat.appearance : "gameboy-bot")}
        size={64} disabled={busy || !connected} settings={settings}
        onChange={(avatar) => update({ avatar: avatar ?? null })} />
      <FormField label={t("名称", "Name")} value={draft.name} isReadOnly={busy} maxLength={80}
        errorMessage={duplicate && isPlanServiceAgent(duplicate) ? t("名称已保留", "This name is reserved") : duplicate ? t("名称已使用", "This name is already in use")
          : reserved ? t("请更换 Agent 名称", "Choose a different Agent name") : undefined}
        autoFocus={!id} onChange={(name) => update({ name })} />
      <AgentModelField primary={isKulo} purpose={isKulo ? "primary" : undefined} settings={settings} envs={envs} value={role ? selected : draft.assistant} disabled={busy || !connected} specialist={!!role}
        onSettingsUpdated={onSettingsUpdated}
        following={!!role && !draft.assistant} override={draft.thinkingLevelOverride}
        initialChoice={!id && draft.assistant === base.assistant}
        onChange={(assistant, thinkingLevelOverride) => update({ assistant, thinkingLevelOverride })} />
      {subconscious.fields({ disabled: busy || stale, otherDirty: agentDirty || soul.dirty, onConfirm: setConfirm,
        onReload: () => dirty ? setConfirm("reload") : reload(), onSettingsUpdated })}
      {choices.length > 0 && (
        <div className="w-full">
          <FoldSection title={t("从旧角色导入", "Import from a previous role")}>
            <SelectField label={t("选择角色", "Choose a role")} value={imported ?? null}
              isDisabled={busy || !connected} options={choices.map(r => ({ value: r.id, label: labels.get(r.id)! }))}
              description={needsModel ? t("请重新选择模型。", "Choose a model for this Agent.") : undefined}
              onChange={key => {
                const role = choices.find(r => r.id === key);
                if (!role) return;
                if ((name && name !== role.label) || (draft.instructions && draft.instructions !== role.prompt)
                  || (draft.assistant && draft.assistant !== base.assistant)) setReplacement(role);
                else importDraft(role);
              }} />
          </FoldSection>
        </div>
      )}
    </div>
  );
  return (
    <>
      <AppModal open title={title} onClose={onClose} busy={busy} size={role ? "md" : "lg"} dialogClassName={role ? undefined : "kulo-agent-editor"}
        bodyClassName="flex min-h-0 flex-1 flex-col gap-3" isDirty={dirty} confirmDiscardWhenDirty
        footer={<>
          {id && !isKulo && !role && !missing && (
            <Button variant="ghost" className="me-auto" onPress={confirmRemove}
              isDisabled={busy || !connected || stale}>{t("删除", "Delete")}</Button>
          )}
          <Button variant="ghost" isDisabled={busy} onPress={onClose}>{t("取消", "Cancel")}</Button>
          <Button variant="primary" isDisabled={!canSave} isPending={action.busy === "save"} onPress={() => save()}>
            {id ? t("保存", "Save") : t("创建", "Create")}
          </Button>
        </>}>
        {pendingRefresh && !busy ? (
          <StatusAlert status="warning" action={<Button size="sm" variant="ghost" isDisabled={!connected}
            onPress={() => void action.run("refresh", refreshKulo, { onSuccess: () => {
              setPendingRefresh(false);
              if (!soul.dirty) onClose();
            } })}>{t("重试", "Retry")}</Button>}>
            {t("已保存 Agent，但未能同步本机设置。", "Agent saved, but local settings could not be synced.")}
          </StatusAlert>
        ) : (
          <>
            {(missing || action.error || (isKulo && soul.error) || !connected) && (
              <StatusAlert status="danger" action={(missing || stale || (isKulo && soul.conflict)) ? (
                <Button variant="ghost" size="sm" isDisabled={busy || !connected}
                  onPress={() => dirty ? setConfirm("reload") : reload()}>{t("重新加载", "Reload")}</Button>
              ) : (isKulo && connected && !soul.read && !soul.loading && soul.error) ? (
                <Button variant="ghost" size="sm" isDisabled={busy}
                  onPress={() => void soul.reload()}>{t("重试", "Retry")}</Button>
              ) : undefined}>
                {action.error ?? (isKulo ? soul.error : undefined) ?? (!connected ? t("连接已断开。", "Disconnected.") : t("找不到这个 Agent。", "Agent not found."))}
              </StatusAlert>
            )}
            {!missing && (role ? general :
              <TabStrip ariaLabel={title} defaultSelectedKey={initialTab && (initialTab !== "soul" || isKulo) ? initialTab : "basic"}
                rootClass="flex min-h-0 min-w-0 flex-1 flex-col"
                panelClass="scrollbar min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 pt-4"
                items={[
                  { id: "basic", label: t("基本信息", "General"), content: general },
                  ...(isKulo ? [{ id: "soul", label: "SOUL.md", content: <KuloSoulTab soul={soul} busy={busy} connected={connected} /> }] : []),
                  { id: "instructions", label: "AGENT.md", content: note("instructions", "AGENT.md") },
                  { id: "memory", label: "MEMORY.md", content: note("memory", "MEMORY.md") },
                ]} />
            )}
          </>
        )}
      </AppModal>
      {editingPermission && <SubconsciousModelConfirmation {...subconscious.confirmation} mode={confirm}
        disabled={!canSave} onCancel={() => setConfirm(undefined)} onSave={save} />}
      {replacement && <ConfirmDialog open status="warning" isConfirmDisabled={busy || !connected}
        title={t("替换当前草稿？", "Replace the current draft?")}
        description={t("将替换名称和 AGENT.md，并清空模型选择。", "This replaces the name and AGENT.md and clears the selected model.")}
        confirmLabel={t("导入", "Import")} onConfirm={() => importDraft(replacement)} onCancel={() => setReplacement(undefined)} />}
      <ConfirmDialog open={confirm === "delete"} title={t(`删除 ${base.name}？`, `Delete ${base.name}?`)}
        description={t("会从所有话题中移除该 Agent，并归档与它的对话。历史消息将保留。", "This removes the Agent from all topics and archives its conversation. Message history is kept.")}
        isPending={busy} isConfirmDisabled={!connected} confirmLabel={t("删除", "Delete")} onConfirm={remove} onCancel={() => setConfirm(undefined)} />
      <ConfirmDialog open={confirm === "reload"} status="warning" isPending={busy} isConfirmDisabled={!connected}
        title={t("放弃草稿并加载最新设置？", "Discard your draft and reload the latest settings?")}
        confirmLabel={t("重新加载", "Reload")} onConfirm={reload} onCancel={() => setConfirm(undefined)} />
      {blocked && <ConfirmDialog open status="warning" title={t("请先添加其他成员", "Add another member first")}
        description={t(`「${blocked.title}」只有 ${base.name} 一位成员。`, `${base.name} is the only member of “${blocked.title}”.`)}
        confirmLabel={dirty ? t("放弃草稿并查看", "Discard draft and view") : t("去查看", "View")}
        isConfirmDisabled={!connected} onCancel={() => setBlocked(undefined)}
        onConfirm={() => { onClose(); editTopic(blocked.id); }} />}
    </>
  );
}
