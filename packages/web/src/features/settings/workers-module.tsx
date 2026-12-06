import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner, Switch, toast } from "@heroui/react";
import {
  BUILTIN_ROLE_TEXTS, areInternalRolesAtDefaults, deriveConnectedExternalClients,
  localizeRolePresets, resolveExternalModelEffortPolicy, type EnvNodeDescriptor,
  type ExternalClientConnection, type KuloSettingsView, type ProjectView, type RolePreset,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, useDirtyEffect, useKeyedAction, useSettingsBlockDraft } from "../../lib/async-hooks";
import { AgentPresetFields, externalEffortLabel, externalServiceTierLabel } from "./agent-preset-fields";
import { ActionMenu, ExpandableRow } from "./model-selection-fields";
import { buildProviderModelGroups, effortLabel, selectedDefaultProvider, type ProviderModelGroup } from "./settings-helpers";
import { SettingsList, SettingsSaveBar, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, bindMapRef, is409, onSubmitForm, statusChip } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";
import {
  commitRoleMutation, externalClientFlags, findExternalModel, formatExternalClientTarget,
  rebaseRoleDrafts, roleExternalClientId, type RoleMutation,
} from "./worker-role-settings";

const EMPTY_AGENT: RolePreset = {
  id: "", label: "", whenToUse: "", prompt: "", readOnly: false, allowSubagents: false, thinkingLevel: "auto", enabled: true,
};
type ConfirmState = { kind: "delete"; role: RolePreset } | { kind: "reset" } | { kind: "reload" } | null;

function buildRoleSubtitle(
  role: RolePreset, isExternal: boolean, client: ExternalClientConnection | undefined,
  envs: readonly EnvNodeDescriptor[], groups: readonly ProviderModelGroup[],
  mv: KuloSettingsView["blocks"]["model"]["value"], t: (zh: string, en: string) => string,
): string {
  if (!isExternal) {
    const prov = role.provider?.trim() || selectedDefaultProvider(mv);
    const meta = groups.find((g) => g.providerId === prov)?.models.find((m) => m.id === (role.modelId?.trim() || mv.defaultModel));
    return [role.modelId?.trim() || t("默认模型", "Default model"), effortLabel(role.thinkingLevel, meta)].filter(Boolean).join(" · ");
  }
  const matched = findExternalModel(client?.models, role.modelId);
  const policy = resolveExternalModelEffortPolicy(matched, client?.kind ?? role.external?.kind, client?.models);
  const tierId = role.serviceTier?.trim(), matchedTier = tierId ? (matched?.serviceTiers?.find((x) => x.id === tierId) ?? tierId) : undefined;
  const target = client ? formatExternalClientTarget(client, envs) : role.external ? formatExternalClientTarget(role.external, envs) : undefined;
  return [
    target, role.modelId?.trim() || t("客户端默认", "Client default"),
    policy.showSelector ? externalEffortLabel(role.thinkingLevel ?? "auto", t) : "",
    matchedTier ? externalServiceTierLabel(matchedTier, t) : "",
  ].filter(Boolean).join(" · ");
}

export function WorkersModule({ settings, envs = [], onSettingsUpdated, onDirtyChange }: {
  settings: KuloSettingsView; envs?: EnvNodeDescriptor[]; projects?: Pick<ProjectView, "id" | "name">[];
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t, language: activeLanguage } = useI18n();
  const language = activeLanguage === "en" ? "en" : "zh-CN";
  const { roles: rolesBlock, model: modelBlock } = settings.blocks;
  const localizedServer = useMemo(() => localizeRolePresets(rolesBlock.value, language), [rolesBlock.value, language]);
  const conflictMsg = t("智能体配置已被其他会话修改，本地草稿已保留。", "Agent settings changed in another session. Your draft has been kept.");
  const saveErr = t("保存智能体配置失败", "Failed to save agent settings");

  const blockDraft = useSettingsBlockDraft({
    block: "roles", serverRevision: rolesBlock.revision, serverValue: localizedServer,
    onSettingsUpdated, markConflictOnExternalChange: true, conflictMessage: conflictMsg, fallbackError: saveErr,
    extract: (saved) => ({ revision: saved.blocks.roles.revision, value: localizeRolePresets(saved.blocks.roles.value, language) }),
  });
  const { draft: roles, setDraft: setRoles, baseRevision, baseValue: localizedBase, dirty, conflict, error, setError, syncBase } = blockDraft;
  const mut = useKeyedAction(saveErr);
  const { providers, error: catalogError, refresh: refreshProviders } = useProviderCatalog(settings);

  const [openRole, setOpenRole] = useState<string | null>(null);
  const [create, setCreate] = useState<{ open: boolean; role: RolePreset; err?: string }>({ open: false, role: EMPTY_AGENT });
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [failedToggle, setFailedToggle] = useState<{ id: string; enabled: boolean } | null>(null);

  const refs = useRef({ latestBlock: rolesBlock, rows: new Map<string, HTMLDivElement>(), focusId: null as string | null }).current;
  if (rolesBlock.revision >= refs.latestBlock.revision) refs.latestBlock = rolesBlock;
  const busy = blockDraft.busy || Boolean(mut.busy);
  useSettingsPending(busy);

  const providerError = catalogError ? formatRedactedError(catalogError, t("读取模型目录失败", "Failed to load model catalog")) : undefined;
  const externalClients = useMemo(() => deriveConnectedExternalClients(roles, settings.externalClients), [roles, settings.externalClients]);
  const externalById = useMemo(() => new Map(externalClients.map((c) => [c.id, c])), [externalClients]);
  const providerGroups = useMemo(() => buildProviderModelGroups(modelBlock.value, providers), [modelBlock.value, providers, t]);
  const atDefaults = useMemo(() => areInternalRolesAtDefaults(
    Object.fromEntries(Object.entries(roles).filter(([id, r]) => Object.hasOwn(BUILTIN_ROLE_TEXTS, id) || (!r.external && !r.externalClientId))),
  ), [roles]);

  const pageDirty = dirty || (create.open && JSON.stringify(create.role) !== JSON.stringify(EMPTY_AGENT));
  const roleEntries = Object.entries(roles), enabledCount = Object.values(localizedBase).filter((r) => r.enabled !== false).length;
  const cancelCreate = () => setCreate({ open: false, role: EMPTY_AGENT });

  useEffect(() => { setRoles((cur) => localizeRolePresets(cur, language)); }, [language, setRoles]);
  useEffect(() => {
    if (busy || !refs.focusId) return;
    const row = refs.rows.get(refs.focusId);
    if (document.activeElement === document.body && row?.isConnected) row.querySelector<HTMLElement>('[role="switch"]')?.focus({ preventScroll: true });
    refs.focusId = null;
  }, [busy, refs]);
  useDirtyEffect(pageDirty, onDirtyChange);

  const applySaved = (next: KuloSettingsView, rebase = false) => {
    if (next.blocks.roles.revision < refs.latestBlock.revision) return;
    refs.latestBlock = next.blocks.roles;
    const localized = localizeRolePresets(next.blocks.roles.value, language);
    syncBase(next.blocks.roles.revision, localized, rebase ? rebaseRoleDrafts(localizedBase, roles, localized) : localized);
    onSettingsUpdated(next);
  };

  const persistMutation = async (mutation: RoleMutation): Promise<boolean> => {
    if (conflict || blockDraft.busy) return false;
    const block = refs.latestBlock;
    if (block.revision !== baseRevision) {
      blockDraft.setConflict(true);
      setError(conflictMsg);
      return false;
    }
    setFailedToggle(null);
    setError(null);
    if (mutation.kind === "enabled") refs.focusId = mutation.id;
    const opKey = mutation.kind === "enabled" ? `enabled:${mutation.id}` : mutation.kind;
    const res = await mut.run(opKey, async () => {
      const next = await commitRoleMutation(block, mutation, async (rev, val) => (await kuloRest.saveSettingsBlock("roles", rev, val)).settings);
      applySaved(next, mutation.kind !== "restore");
      return true;
    }, {
      keepError: true,
      onError: (msg, err) => {
        const changed = is409(err), text = changed ? conflictMsg : msg;
        if (changed) blockDraft.setConflict(true);
        if (mutation.kind === "enabled" && !changed) setFailedToggle({ id: mutation.id, enabled: mutation.enabled });
        if (mutation.kind === "create") {
          setCreate((c) => ({ ...c, err: text }));
          if (changed) setError(text);
        } else setError(text);
      },
    });
    return Boolean(res);
  };

  const handleCreateRole = async () => {
    if (busy || conflict) return;
    const nr = create.role, cleanId = nr.id.trim().toLowerCase();
    const err = !/^[a-z][a-z0-9_-]{0,39}$/.test(cleanId)
      ? t("标识须以小写字母开头，只能包含字母、数字、下划线或连字符，最多 40 字符。", "Use up to 40 letters, numbers, underscores or hyphens, starting with a lowercase letter.")
      : roles[cleanId] || rolesBlock.value[cleanId] ? t(`智能体「${cleanId}」已存在`, `Agent “${cleanId}” already exists`)
        : !nr.label.trim() || !nr.whenToUse.trim() || !nr.prompt.trim() ? t("请填写智能体名称、负责任务和系统提示词。", "Enter the agent name, responsibilities and system prompt.") : undefined;
    if (err) return setCreate((c) => ({ ...c, err }));
    const created: RolePreset = {
      ...nr, id: cleanId, label: nr.label.trim(), whenToUse: nr.whenToUse.trim(), prompt: nr.prompt.trim(),
      modelId: nr.modelId?.trim() || undefined, serviceTier: nr.serviceTier?.trim() || undefined,
    };
    if (await persistMutation({ kind: "create", role: created })) {
      setOpenRole(cleanId);
      cancelCreate();
    }
  };

  const reloadLatest = async () => {
    const latest = await blockDraft.reloadLatest();
    if (latest) {
      refs.latestBlock = latest.blocks.roles;
      cancelCreate();
    }
  };

  const saveAll = async () => {
    if (!dirty || busy || conflict) return;
    if (enabledCount === 0) return setError(t("请至少保留 1 个已启用的智能体。", "Keep at least one agent enabled."));
    setFailedToggle(null);
    const saved = await blockDraft.saveDraft(roles, baseRevision);
    if (saved) {
      refs.latestBlock = saved.blocks.roles;
      toast.success(t("智能体配置已保存", "Agent settings saved"));
    }
  };

  const confirmProps = confirm?.kind === "delete" ? {
    title: t("删除智能体？", "Delete agent?"), confirmLabel: t("删除智能体", "Delete agent"), status: "danger" as const,
    description: t(`删除「${confirm.role.label}」及其未保存的编辑？`, `Delete “${confirm.role.label}” and discard its unsaved edits?`),
    onConfirm: () => {
      const target = confirm.role;
      setConfirm(null);
      if (roleEntries.length > 1) void persistMutation({ kind: "delete", id: target.id }).then((ok) => { if (ok && openRole === target.id) setOpenRole(null); });
    },
  } : confirm?.kind === "reset" ? {
    title: t("恢复默认智能体配置？", "Restore default agent settings?"), confirmLabel: t("恢复默认", "Restore defaults"), status: "warning" as const,
    description: t("内置智能体将恢复默认配置与内置引擎，当前草稿将被替换。", "Built-in agents will return to default settings and the built-in engine, and current drafts will be replaced."),
    onConfirm: () => {
      setConfirm(null);
      void persistMutation({ kind: "restore", language }).then((ok) => {
        if (!ok) return;
        cancelCreate();
        setOpenRole(null);
        toast.success(t("已恢复默认智能体配置", "Default agent settings restored"));
      });
    },
  } : {
    title: t("放弃智能体草稿并加载最新配置？", "Discard agent drafts and load the latest settings?"), confirmLabel: t("加载最新版本", "Load latest version"), status: "warning" as const,
    description: t("当前未保存的智能体编辑和新建草稿将被替换。", "Unsaved agent edits and new-agent drafts will be replaced."),
    onConfirm: () => {
      setConfirm(null);
      void reloadLatest();
    },
  };

  return (
    <div className="kulo-settings-form" aria-busy={busy}>
      <div inert={busy || undefined} className="flex min-w-0 flex-col gap-6">
        <SettingsSection
          title={t("智能体列表", "Agents")}
          action={
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" isDisabled={atDefaults || conflict} isPending={mut.busy === "restore"} onPress={() => setConfirm({ kind: "reset" })}>
                <KuloIcon name="refresh" size={15} />{t("恢复默认", "Restore defaults")}
              </Button>
              <Button size="sm" variant="secondary" isDisabled={create.open} onPress={() => setCreate((c) => ({ ...c, open: true }))}>
                <KuloIcon name="add" size={16} />{t("新建智能体", "New agent")}
              </Button>
            </div>
          }
        >
          {create.open && (
            <form aria-label={t("新建智能体", "New agent")} className="mb-2 flex flex-col gap-4 rounded-2xl bg-surface-secondary p-4" onSubmit={onSubmitForm(handleCreateRole)}>
              <AgentPresetFields
                value={create.role} onChange={(role) => setCreate({ open: true, role })}
                groups={providerGroups} defaultModel={modelBlock.value} externalClients={externalClients} envs={envs} isCreating
              />
              {create.err && <StatusAlert status="danger">{create.err}</StatusAlert>}
              <div className="flex items-center justify-end gap-2">
                <Button type="button" size="sm" variant="tertiary" onPress={cancelCreate}>{t("取消", "Cancel")}</Button>
                <Button type="submit" size="sm" variant="primary" isPending={mut.busy === "create"} isDisabled={conflict}>{t("添加智能体", "Add agent")}</Button>
              </div>
            </form>
          )}
          {providerError && (
            <StatusAlert status="warning" className="mb-4 rounded-2xl" action={actionBtn(t("重试", "Retry"), () => void refreshProviders(), { variant: "secondary" })}>{providerError}</StatusAlert>
          )}
          <SettingsList label={t("智能体列表", "Agents")}>
            {roleEntries.map(([id, role]) => {
              const enabled = (localizedBase[id] ?? role).enabled !== false, disableOff = enabled && enabledCount <= 1;
              const cid = roleExternalClientId(role), client = cid ? externalById.get(cid) : undefined;
              const isExt = Boolean(client || role.external || role.externalClientId), f = externalClientFlags(client ?? role.external, envs);
              const badges: Array<[boolean, string, "warning"?]> = [
                [Boolean(role.readOnly), t("只读", "Read-only")], [Boolean(role.allowSubagents), t("子智能体", "Subagents")],
                [isExt && f.reserved, t("待支持", "Reserved")], [isExt && f.experimental, t("实验", "Experimental"), "warning"],
                [isExt && !f.reserved && !f.experimental && !f.verified, t("待验证", "Unverified")],
                [isExt && f.offline, t("设备离线", "Device offline")], [!enabled, t("已停用", "Disabled")],
              ];
              return (
                <ExpandableRow
                  key={id} open={openRole === id} onOpenChange={(n) => setOpenRole(n ? id : null)}
                  rowRef={bindMapRef({ current: refs.rows }, id)} busy={mut.busy === `enabled:${id}`}
                  avatarId={id} avatarLabel={role.label} title={role.label} titleTip={role.whenToUse}
                  subtitle={buildRoleSubtitle(role, isExt, client, envs, providerGroups, modelBlock.value, t)}
                  badges={badges.filter(([show]) => show).map(([, text, color]) => <span key={text}>{statusChip(text, color, "")}</span>)}
                  controls={
                    <>
                      {mut.busy === `enabled:${id}` && <Spinner size="sm" aria-label={t(`正在保存${role.label}启用状态`, `Saving ${role.label} status`)} />}
                      <Switch aria-label={t("启用", "Enable ") + role.label} isSelected={enabled} isDisabled={busy || conflict || disableOff || (!enabled && isExt && !f.ready)}
                        onChange={(next) => { if (next !== enabled) void persistMutation({ kind: "enabled", id, enabled: next }); }}>
                        <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                      </Switch>
                      <ActionMenu
                        ariaLabel={role.label + t("智能体操作", " agent actions")}
                        items={[{ id: "delete", label: t("删除智能体", "Delete agent"), disabled: conflict || roleEntries.length <= 1 || disableOff }]}
                        onAction={(k) => { if (k === "delete") setConfirm({ kind: "delete", role }); }}
                      />
                    </>
                  }
                >
                  <AgentPresetFields
                    value={role} onChange={(next) => setRoles((prev) => ({ ...prev, [id]: next }))}
                    groups={providerGroups} defaultModel={modelBlock.value} externalClients={externalClients} envs={envs}
                  />
                </ExpandableRow>
              );
            })}
          </SettingsList>
        </SettingsSection>
        <form className="kulo-form-stack" aria-label={t("智能体配置", "Agent settings")} onSubmit={onSubmitForm(saveAll)}>
          {conflict && (
            <StatusAlert status="warning" className="rounded-2xl p-3" action={actionBtn(t("加载最新版本", "Load latest version"), () => { if (pageDirty) setConfirm({ kind: "reload" }); else void reloadLatest(); }, { variant: "secondary" })}>
              {error ?? t("智能体配置已更新，当前草稿已保留。", "Agent settings have changed. Your draft has been kept.")}
            </StatusAlert>
          )}
          {error && !conflict && (
            <StatusAlert status="danger" className="rounded-2xl p-3" action={failedToggle ? actionBtn(t("重试", "Retry"), () => void persistMutation({ kind: "enabled", ...failedToggle }), { variant: "secondary", isDisabled: busy }) : undefined}>
              {error}
            </StatusAlert>
          )}
          <SettingsSaveBar
            dirty={dirty} busy={busy} saving={blockDraft.saving} disabled={conflict}
            scopeLabel={t("智能体配置", "Agent settings")} stateLabel={t("智能体配置未保存", "Agent settings not saved")}
            saveLabel={t("保存智能体配置", "Save agent settings")}
            onDiscard={() => {
              syncBase(refs.latestBlock.revision, localizeRolePresets(refs.latestBlock.value, language));
              setError(null);
              setFailedToggle(null);
            }}
          />
        </form>
      </div>
      <ConfirmDialog open={Boolean(confirm)} {...confirmProps} onCancel={() => setConfirm(null)} />
    </div>
  );
}
