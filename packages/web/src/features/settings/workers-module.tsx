import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Chip, Disclosure, Dropdown, Label, Spinner, Switch, toast } from "@heroui/react";
import {
  BUILTIN_ROLE_TEXTS, areInternalRolesAtDefaults, localizeRolePresets, resolveExternalModelEffortPolicy,
  type EnvNodeDescriptor, type ExternalClientConnection, type KuloSettingsView, type ProjectView, type RolePreset,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { RoleAvatar } from "../../components/role-avatar";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError } from "../../lib/async-hooks";
import { AgentPresetFields, externalEffortLabel, externalServiceTierLabel } from "./agent-preset-fields";
import { deriveExternalClients, externalClientFlags, formatExternalClientTarget, roleExternalClientId } from "./external-agents-view";
import { buildProviderModelGroups, effortLabel, selectedDefaultProvider, type ProviderModelGroup } from "./settings-helpers";
import { SettingsList, SettingsSaveBar, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { useProviderCatalog } from "./use-provider-catalog";
import { commitRoleMutation, rebaseRoleDrafts, type RoleMutation } from "./worker-role-settings";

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
  const matched = client?.models.find((m) => m.id === role.modelId?.trim())
    ?? (!role.modelId?.trim() ? client?.models.find((m) => m.isDefault) : undefined);
  const policy = resolveExternalModelEffortPolicy(matched, client?.kind ?? role.external?.kind, client?.models);
  const tierId = role.serviceTier?.trim();
  const matchedTier = tierId ? (matched?.serviceTiers?.find((x) => x.id === tierId) ?? tierId) : undefined;
  const target = client ? formatExternalClientTarget(client, envs) : role.external ? formatExternalClientTarget(role.external, envs) : undefined;
  return [
    target,
    role.modelId?.trim() || t("客户端默认", "Client default"),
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
  const rolesBlock = settings.blocks.roles;
  const modelBlock = settings.blocks.model;

  const [baseRevision, setBaseRevision] = useState(rolesBlock.revision);
  const [baseRoles, setBaseRoles] = useState<Record<string, RolePreset>>(() => rolesBlock.value);
  const [roles, setRoles] = useState<Record<string, RolePreset>>(() => localizeRolePresets(rolesBlock.value, language));
  const [openRole, setOpenRole] = useState<string | null>(null);
  const { providers, error: catalogError, refresh: refreshProviders } = useProviderCatalog(settings);
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newRole, setNewRole] = useState<RolePreset>(EMPTY_AGENT);
  const [createError, setCreateError] = useState<string>();
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [busy, setBusy] = useState(false);
  const [activeMutation, setActiveMutation] = useState<RoleMutation | null>(null);
  const [failedToggle, setFailedToggle] = useState<{ id: string; enabled: boolean } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string>();

  const refs = useRef({ saving: false, latestBlock: rolesBlock, rows: new Map<string, HTMLDivElement>(), focusId: null as string | null }).current;
  if (rolesBlock.revision >= refs.latestBlock.revision) refs.latestBlock = rolesBlock;
  useSettingsPending(busy);

  const conflictMsg = t("智能体配置已被其他会话修改，本地草稿已保留。", "Agent settings changed in another session. Your draft has been kept.");
  const providerError = catalogError ? formatRedactedError(catalogError, t("读取模型目录失败", "Failed to load model catalog")) : undefined;
  const localizedBase = useMemo(() => localizeRolePresets(baseRoles, language), [baseRoles, language]);
  const externalClients = useMemo(() => deriveExternalClients(roles, settings.externalClients), [roles, settings.externalClients]);
  const externalById = useMemo(() => new Map(externalClients.map((c) => [c.id, c])), [externalClients]);
  const providerGroups = useMemo(() => buildProviderModelGroups(modelBlock.value, providers), [modelBlock.value, providers, t]);
  const atDefaults = useMemo(() => areInternalRolesAtDefaults(
    Object.fromEntries(Object.entries(roles).filter(([id, r]) => Object.hasOwn(BUILTIN_ROLE_TEXTS, id) || (!r.external && !r.externalClientId))),
  ), [roles]);

  const dirty = JSON.stringify(roles) !== JSON.stringify(localizedBase);
  const pageDirty = dirty || (creatingOpen && JSON.stringify(newRole) !== JSON.stringify(EMPTY_AGENT));
  const roleEntries = Object.entries(roles);
  const enabledCount = Object.values(baseRoles).filter((r) => r.enabled !== false).length;

  const syncBlock = (block: KuloSettingsView["blocks"]["roles"], nextDraft?: Record<string, RolePreset>) => {
    refs.latestBlock = block;
    setBaseRevision(block.revision);
    setBaseRoles(block.value);
    setRoles(nextDraft ?? localizeRolePresets(block.value, language));
    setConflict(false);
  };
  const cancelCreate = () => { setCreatingOpen(false); setNewRole(EMPTY_AGENT); setCreateError(undefined); };

  useEffect(() => { setRoles((cur) => localizeRolePresets(cur, language)); }, [language]);
  useEffect(() => {
    if (busy || !refs.focusId) return;
    const row = refs.rows.get(refs.focusId);
    if (document.activeElement === document.body && row?.isConnected) {
      row.querySelector<HTMLElement>('[role="switch"]')?.focus({ preventScroll: true });
    }
    refs.focusId = null;
  }, [busy]);
  useEffect(() => { onDirtyChange?.(pageDirty); return () => onDirtyChange?.(false); }, [pageDirty, onDirtyChange]);
  useEffect(() => {
    if (rolesBlock.revision <= baseRevision) return;
    if (JSON.stringify(rolesBlock.value) === JSON.stringify(baseRoles)) { setBaseRevision(rolesBlock.revision); return; }
    if (!dirty) syncBlock(rolesBlock); else setConflict(true);
  }, [rolesBlock.revision, rolesBlock.value, baseRevision, baseRoles, dirty, language]);

  const withLock = async (work: () => Promise<void>) => {
    if (refs.saving) return;
    refs.saving = true;
    setBusy(true);
    try { await work(); }
    finally { refs.saving = false; setBusy(false); setActiveMutation(null); }
  };

  const applySaved = (next: KuloSettingsView, rebase = false) => {
    if (next.blocks.roles.revision < refs.latestBlock.revision) return;
    const localized = localizeRolePresets(next.blocks.roles.value, language);
    syncBlock(next.blocks.roles, rebase ? rebaseRoleDrafts(localizedBase, roles, localized) : localized);
    onSettingsUpdated(next);
  };

  const handleSaveErr = (err: unknown, mutation?: RoleMutation) => {
    const changed = err instanceof KuloApiError && err.status === 409;
    if (changed) setConflict(true);
    if (mutation?.kind === "enabled" && !changed) setFailedToggle({ id: mutation.id, enabled: mutation.enabled });
    const msg = changed ? conflictMsg : formatRedactedError(err, t("保存智能体配置失败", "Failed to save agent settings"));
    if (mutation?.kind === "create") { setCreateError(msg); if (changed) setError(msg); }
    else setError(msg);
  };

  const persistMutation = async (mutation: RoleMutation): Promise<boolean> => {
    if (refs.saving || conflict) return false;
    const block = refs.latestBlock;
    if (block.revision !== baseRevision) { setConflict(true); setError(conflictMsg); return false; }
    let ok = false;
    await withLock(async () => {
      setActiveMutation(mutation); setFailedToggle(null); setError(undefined);
      if (mutation.kind === "enabled") refs.focusId = mutation.id;
      try {
        const next = await commitRoleMutation(block, mutation, async (rev, val) => (await kuloRest.saveSettingsBlock("roles", rev, val)).settings);
        applySaved(next, mutation.kind !== "restore");
        ok = true;
      } catch (err) { handleSaveErr(err, mutation); }
    });
    return ok;
  };

  const handleCreateRole = async () => {
    if (refs.saving || conflict) return;
    const cleanId = newRole.id.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(cleanId)) {
      setCreateError(t("标识须以小写字母开头，只能包含字母、数字、下划线或连字符，最多 40 字符。", "Use up to 40 letters, numbers, underscores or hyphens, starting with a lowercase letter."));
      return;
    }
    if (roles[cleanId] || rolesBlock.value[cleanId]) {
      setCreateError(t(`智能体「${cleanId}」已存在`, `Agent “${cleanId}” already exists`));
      return;
    }
    if (!newRole.label.trim() || !newRole.whenToUse.trim() || !newRole.prompt.trim()) {
      setCreateError(t("请填写智能体名称、负责任务和系统提示词。", "Enter the agent name, responsibilities and system prompt."));
      return;
    }
    const created: RolePreset = {
      ...newRole, id: cleanId, label: newRole.label.trim(), whenToUse: newRole.whenToUse.trim(), prompt: newRole.prompt.trim(),
      modelId: newRole.modelId?.trim() || undefined, serviceTier: newRole.serviceTier?.trim() || undefined,
    };
    if (await persistMutation({ kind: "create", role: created })) { setOpenRole(cleanId); cancelCreate(); }
  };

  const reloadLatest = () => withLock(async () => {
    try {
      const latest = await kuloRest.getSettings();
      syncBlock(latest.blocks.roles);
      onSettingsUpdated(latest);
      setError(undefined); setFailedToggle(null); cancelCreate();
    } catch (err) { setError(formatRedactedError(err, t("加载最新智能体配置失败", "Failed to load the latest agent settings"))); }
  });

  const saveAll = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || refs.saving || conflict) return;
    if (enabledCount === 0) { setError(t("请至少保留 1 个已启用的智能体。", "Keep at least one agent enabled.")); return; }
    void withLock(async () => {
      setFailedToggle(null); setError(undefined);
      try {
        const res = await kuloRest.saveSettingsBlock("roles", baseRevision, roles);
        applySaved(res.settings);
        toast.success(t("智能体配置已保存", "Agent settings saved"));
      } catch (err) { handleSaveErr(err); }
    });
  };

  const confirmDialogProps = confirm?.kind === "delete" ? {
    title: t("删除智能体？", "Delete agent?"),
    description: t("删除「", "Delete “") + confirm.role.label + t("」及其未保存的编辑？", "” and discard its unsaved edits?"),
    confirmLabel: t("删除智能体", "Delete agent"), status: "danger" as const,
    onConfirm: () => {
      const target = confirm.role; setConfirm(null);
      if (roleEntries.length > 1) void persistMutation({ kind: "delete", id: target.id }).then((ok) => { if (ok && openRole === target.id) setOpenRole(null); });
    },
  } : confirm?.kind === "reset" ? {
    title: t("恢复默认智能体配置？", "Restore default agent settings?"),
    description: t("内置智能体将恢复默认配置与内置引擎，当前草稿将被替换。", "Built-in agents will return to default settings and the built-in engine, and current drafts will be replaced."),
    confirmLabel: t("恢复默认", "Restore defaults"), status: "warning" as const,
    onConfirm: () => {
      setConfirm(null);
      void persistMutation({ kind: "restore", language }).then((ok) => {
        if (ok) { cancelCreate(); setOpenRole(null); toast.success(t("已恢复默认智能体配置", "Default agent settings restored")); }
      });
    },
  } : {
    title: t("放弃智能体草稿并加载最新配置？", "Discard agent drafts and load the latest settings?"),
    description: t("当前未保存的智能体编辑和新建草稿将被替换。", "Unsaved agent edits and new-agent drafts will be replaced."),
    confirmLabel: t("加载最新版本", "Load latest version"), status: "warning" as const,
    onConfirm: () => { setConfirm(null); void reloadLatest(); },
  };

  return (
    <div className="kulo-settings-form" aria-busy={busy}>
      <div inert={busy || undefined} className="flex min-w-0 flex-col gap-6">
        <SettingsSection
          title={t("智能体列表", "Agents")}
          action={(
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" isDisabled={atDefaults || conflict} isPending={activeMutation?.kind === "restore"} onPress={() => setConfirm({ kind: "reset" })}>
                <KuloIcon name="refresh" size={15} />{t("恢复默认", "Restore defaults")}
              </Button>
              <Button size="sm" variant="secondary" isDisabled={creatingOpen} onPress={() => setCreatingOpen(true)}>
                <KuloIcon name="add" size={16} />{t("新建智能体", "New agent")}
              </Button>
            </div>
          )}
        >
          {creatingOpen && (
            <form aria-label={t("新建智能体", "New agent")} className="mb-2 flex flex-col gap-4 rounded-2xl bg-surface-secondary p-4"
              onSubmit={(ev) => { ev.preventDefault(); void handleCreateRole(); }}>
              <AgentPresetFields value={newRole} onChange={(next) => { setNewRole(next); setCreateError(undefined); }}
                groups={providerGroups} defaultModel={modelBlock.value} externalClients={externalClients} envs={envs} isCreating />
              {createError && <StatusAlert status="danger">{createError}</StatusAlert>}
              <div className="flex items-center justify-end gap-2">
                <Button type="button" size="sm" variant="tertiary" onPress={cancelCreate}>{t("取消", "Cancel")}</Button>
                <Button type="submit" size="sm" variant="primary" isPending={activeMutation?.kind === "create"} isDisabled={conflict}>{t("添加智能体", "Add agent")}</Button>
              </div>
            </form>
          )}

          {providerError && (
            <StatusAlert status="warning" className="mb-4 rounded-2xl"
              action={<Button size="sm" variant="secondary" onPress={() => void refreshProviders()}>{t("重试", "Retry")}</Button>}>
              {providerError}
            </StatusAlert>
          )}

          <SettingsList label={t("智能体列表", "Agents")}>
            {roleEntries.map(([id, role]) => {
              const enabled = (baseRoles[id] ?? role).enabled !== false;
              const disableOff = enabled && enabledCount <= 1;
              const cid = roleExternalClientId(role);
              const client = cid ? externalById.get(cid) : undefined;
              const isExt = Boolean(client || role.external || role.externalClientId);
              const flags = externalClientFlags(client ?? role.external, envs);
              const badges: Array<[boolean, string, "warning"?]> = [
                [Boolean(role.readOnly), t("只读", "Read-only")],
                [Boolean(role.allowSubagents), t("子智能体", "Subagents")],
                [isExt && flags.reserved, t("待支持", "Reserved")],
                [isExt && flags.experimental, t("实验", "Experimental"), "warning"],
                [isExt && !flags.reserved && !flags.experimental && !flags.verified, t("待验证", "Unverified")],
                [isExt && flags.offline, t("设备离线", "Device offline")],
                [!enabled, t("已停用", "Disabled")],
              ];

              return (
                <Disclosure key={id} isExpanded={openRole === id} onExpandedChange={(n) => setOpenRole(n ? id : null)} className="flex min-w-0 flex-col">
                  <div className="kulo-settings-list-row" ref={(el) => { if (el) refs.rows.set(id, el); else refs.rows.delete(id); }}
                    aria-busy={activeMutation?.kind === "enabled" && activeMutation.id === id || undefined}>
                    <RoleAvatar roleId={id} label={role.label} size="sm" quiet />
                    <Disclosure.Heading className="min-w-0 flex-1">
                      <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl py-1 text-left">
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5" title={role.whenToUse}>
                            <strong className="kulo-item-title">{role.label}</strong>
                            {badges.filter(([show]) => show).map(([, text, color]) => <Chip key={text} size="sm" variant="soft" color={color}>{text}</Chip>)}
                          </span>
                          <span className="kulo-item-description mt-0.5 block truncate">
                            {buildRoleSubtitle(role, isExt, client, envs, providerGroups, modelBlock.value, t)}
                          </span>
                        </span>
                        <Disclosure.Indicator className="shrink-0 text-muted" />
                      </Disclosure.Trigger>
                    </Disclosure.Heading>
                    {activeMutation?.kind === "enabled" && activeMutation.id === id && (
                      <Spinner size="sm" aria-label={t(`正在保存${role.label}启用状态`, `Saving ${role.label} status`)} />
                    )}
                    <Switch
                      aria-label={t("启用", "Enable ") + role.label} isSelected={enabled}
                      isDisabled={busy || conflict || disableOff || (!enabled && isExt && !flags.ready)}
                      onChange={(next) => { if (next !== enabled) void persistMutation({ kind: "enabled", id, enabled: next }); }}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                    <Dropdown>
                      <Button isIconOnly size="sm" variant="ghost" aria-label={role.label + t("智能体操作", " agent actions")}>
                        <KuloIcon name="more-vert" size={18} />
                      </Button>
                      <Dropdown.Popover placement="bottom end">
                        <Dropdown.Menu aria-label={role.label + t("智能体操作", " agent actions")} onAction={(k) => { if (k === "delete") setConfirm({ kind: "delete", role }); }}>
                          <Dropdown.Item id="delete" textValue={t("删除智能体", "Delete agent")} isDisabled={conflict || roleEntries.length <= 1 || disableOff}>
                            <Label>{t("删除智能体", "Delete agent")}</Label>
                          </Dropdown.Item>
                        </Dropdown.Menu>
                      </Dropdown.Popover>
                    </Dropdown>
                  </div>
                  <Disclosure.Content>
                    <Disclosure.Body className="kulo-list-editor">
                      <AgentPresetFields value={role} onChange={(next) => setRoles((prev) => ({ ...prev, [id]: next }))}
                        groups={providerGroups} defaultModel={modelBlock.value} externalClients={externalClients} envs={envs} />
                    </Disclosure.Body>
                  </Disclosure.Content>
                </Disclosure>
              );
            })}
          </SettingsList>
        </SettingsSection>

        <form className="kulo-form-stack" aria-label={t("智能体配置", "Agent settings")} onSubmit={saveAll}>
          {conflict && (
            <StatusAlert status="warning" className="rounded-2xl p-3"
              action={(
                <Button size="sm" variant="secondary" onPress={() => { if (pageDirty) setConfirm({ kind: "reload" }); else void reloadLatest(); }}>
                  {t("加载最新版本", "Load latest version")}
                </Button>
              )}>
              {error ?? t("智能体配置已更新，当前草稿已保留。", "Agent settings have changed. Your draft has been kept.")}
            </StatusAlert>
          )}
          {error && !conflict && (
            <StatusAlert status="danger" className="rounded-2xl p-3"
              action={failedToggle ? (
                <Button type="button" size="sm" variant="secondary" isDisabled={busy} onPress={() => void persistMutation({ kind: "enabled", ...failedToggle })}>
                  {t("重试", "Retry")}
                </Button>
              ) : undefined}>
              {error}
            </StatusAlert>
          )}
          <SettingsSaveBar
            dirty={dirty} busy={busy} saving={busy && !activeMutation} disabled={conflict}
            scopeLabel={t("智能体配置", "Agent settings")} stateLabel={t("智能体配置未保存", "Agent settings not saved")}
            saveLabel={t("保存智能体配置", "Save agent settings")}
            onDiscard={() => { syncBlock(refs.latestBlock); setError(undefined); setFailedToggle(null); }}
          />
        </form>
      </div>
      <ConfirmDialog open={Boolean(confirm)} {...confirmDialogProps} onCancel={() => setConfirm(null)} />
    </div>
  );
}
