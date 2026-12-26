import { useMemo, useRef, useState } from "react";
import { Button, Spinner, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { errMsg } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { ActionMenu } from "../settings/model-selection-fields";
import { useSettingsPending } from "../settings/settings-save-activity";
import { SettingsList, SettingsSaveBar, SettingsSection } from "../settings/settings-layout";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import { PersonalBotIconPicker } from "./personal-bot-identity-editor";
import {
  buildMuseSetupPrompt,
  buildPersonalBotWakeupPrompt,
  PERSONAL_BOT_CATALOG,
  personalBotCatalogItem,
  personalBotDeliveryModeLabel,
  personalBotDisplayName,
  personalBotStatusText,
  personalBotSubtitle,
} from "./personal-bot-catalog";
import type { PersonalBotsController } from "./use-personal-bots";
import "./personal-bots.css";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function connectionGuide(bot: P.PersonalBridgeAccountView): P.PersonalBotConnectGuide {
  const item = personalBotCatalogItem(bot.agentKind);
  const name = personalBotDisplayName(bot);
  const { accountId, agentKind, mcpUrl } = bot;
  return {
    accountId, agentKind, mcpUrl, oauthReady: Boolean(mcpUrl),
    setupPrompt: mcpUrl && item.usesPromptSetup ? buildMuseSetupPrompt(mcpUrl, name) : undefined,
    wakeupPrompt: mcpUrl ? buildPersonalBotWakeupPrompt(agentKind, name) : undefined,
    platformSettingsUrl: item.platformUrl,
    transport: bot.transport ?? "remote_bridge",
  };
}

export function PersonalBotsModule({
  connected,
  controller,
  settings,
  onOpenPersonalBot,
}: {
  connected: boolean;
  controller: PersonalBotsController;
  settings?: P.KuloSettingsView;
  onOpenPersonalBot?: (accountId: string) => void;
}) {
  const { t, language } = useI18n();
  const { bots, ingress, loading, error, refresh, connectBot, updateBot, deleteBot, configureIngress } = controller;

  const addBtnRef = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addKind, setAddKind] = useState<P.PersonalExternalAgentKind>("dots");
  const [addName, setAddName] = useState("");
  const [addNameTouched, setAddNameTouched] = useState(false);
  const [addAvatar, setAddAvatar] = useState("");
  const [addBio, setAddBio] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [activeGuide, setActiveGuide] = useState<P.PersonalBotConnectGuide | null>(null);

  const [editingBot, setEditingBot] = useState<P.PersonalBridgeAccountView | null>(null);
  const [editName, setEditName] = useState("");
  const [editAvatar, setEditAvatar] = useState("");
  const [editEnabled, setEditEnabled] = useState(false);
  const [editBio, setEditBio] = useState("");
  const [editWebhookUrl, setEditWebhookUrl] = useState("");
  const [editWebhookSecret, setEditWebhookSecret] = useState("");
  const [editClearWebhook, setEditClearWebhook] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [removingBot, setRemovingBot] = useState<P.PersonalBridgeAccountView | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const savedUrl = ingress?.mode === "custom_https" || ingress?.mode === "cloudflare_tunnel" ? ingress.publicBaseUrl ?? "" : "";
  const [urlDraft, setUrlDraft] = useState<string>();
  const [networkOpen, setNetworkOpen] = useState(false);
  const network = useKeyedAction(t("网络配置保存失败", "Could not save network settings"));
  const netDirty = urlDraft !== undefined && urlDraft.trim() !== savedUrl;
  const netBusy = Boolean(network.busy);
  const busy = connectBusy || netBusy;
  const networkReady = connected && !!ingress && !error && !busy;
  const canConnect = networkReady && !netDirty && !!addName.trim();

  useSettingsPending(busy || editBusy || removeBusy);
  const editDirty = Boolean(editingBot && (
    editName.trim() !== personalBotDisplayName(editingBot) || editAvatar !== (editingBot.avatarUrl ?? "") ||
    editBio.trim() !== (editingBot.bio ?? "") || editEnabled !== editingBot.enabled ||
    editClearWebhook || editWebhookUrl.trim() !== (editingBot.webhookUrl ?? "") || editWebhookSecret.trim()
  ));

  const discardNetwork = () => {
    setUrlDraft(undefined);
    network.setError(undefined);
  };
  const closeConnection = () => {
    if (busy) return;
    discardNetwork();
    setNetworkOpen(false);
    setAddOpen(false);
    setActiveGuide(null);
  };

  const defaultNameForKind = (kind: P.PersonalExternalAgentKind) => {
    const item = personalBotCatalogItem(kind);
    const existingCount = bots.filter((b) => b.agentKind === kind).length;
    return existingCount > 0 ? `${item.name} ${existingCount + 1}` : item.name;
  };

  const catalogOptions = useMemo<readonly SelectOption<P.PersonalExternalAgentKind>[]>(
    () => PERSONAL_BOT_CATALOG.map((item) => ({
      value: item.kind,
      label: item.name,
      description: `${item.vendor} · ${language === "en" ? item.enSummary : item.zhSummary}`,
      textValue: `${item.name} ${item.vendor}`,
    })),
    [language],
  );

  const liveGuideBot = activeGuide ? bots.find((b) => b.accountId === activeGuide.accountId) : undefined;
  const guide = liveGuideBot && liveGuideBot.mcpUrl !== activeGuide?.mcpUrl ? connectionGuide(liveGuideBot) : activeGuide;
  const guideConnected = Boolean(liveGuideBot?.connected || liveGuideBot?.lastSeenAt);
  const guideNeedsWakeup = Boolean(
    guideConnected && !liveGuideBot?.hasEventSubscription && !liveGuideBot?.hasWebhook,
  );

  const openAddModal = () => {
    const initialKind = PERSONAL_BOT_CATALOG[0]!.kind;
    setConnectError(null);
    setAddKind(initialKind);
    setAddName(defaultNameForKind(initialKind));
    setAddNameTouched(false);
    setAddAvatar("");
    setAddBio("");
    setAddOpen(true);
  };

  const handleSelectAddKind = (kind: P.PersonalExternalAgentKind) => {
    setAddKind(kind);
    if (!addNameTouched) {
      setAddName(defaultNameForKind(kind));
    }
  };

  const startConnect = async () => {
    if (!canConnect) return;
    setConnectBusy(true);
    setConnectError(null);
    try {
      const res = await connectBot({
        agentKind: addKind,
        enableOfficialRelay: !ingress || ingress.mode === "none",
        displayName: addName.trim(),
        ...(addAvatar.trim() ? { avatarUrl: addAvatar.trim() } : {}),
        ...(addBio.trim() ? { bio: addBio.trim() } : {}),
      });
      discardNetwork();
      setNetworkOpen(false);
      setAddOpen(false);
      setActiveGuide(res.guide);
    } catch (e) {
      setConnectError(errMsg(e, "添加失败，请稍后重试", "Could not add this Personal Agent"));
    } finally {
      setConnectBusy(false);
    }
  };

  const openGuideForBot = (bot: P.PersonalBridgeAccountView) => setActiveGuide(connectionGuide(bot));

  const openEdit = (bot: P.PersonalBridgeAccountView) => {
    setEditingBot(bot);
    setEditName(personalBotDisplayName(bot));
    setEditEnabled(bot.enabled);
    setEditAvatar(bot.avatarUrl ?? "");
    setEditBio(bot.bio ?? "");
    setEditWebhookUrl(bot.webhookUrl ?? "");
    setEditWebhookSecret("");
    setEditClearWebhook(false);
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editingBot || !connected || editBusy || !editDirty || !editName.trim()) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const nextUrl = editWebhookUrl.trim();
      const nextSecret = editWebhookSecret.trim();
      const webhookChanged = editClearWebhook || nextUrl !== (editingBot.webhookUrl ?? "") || Boolean(nextSecret);
      const nextAvatar = editAvatar.trim();
      const avatarChanged = nextAvatar !== (editingBot.avatarUrl ?? "");
      await updateBot(editingBot.accountId, {
        ...(editName.trim() !== personalBotDisplayName(editingBot) && { displayName: editName.trim() }),
        ...(editBio.trim() !== (editingBot.bio ?? "") && { bio: editBio.trim() }),
        ...(editEnabled !== editingBot.enabled && { enabled: editEnabled }),
        ...(avatarChanged ? { avatarUrl: nextAvatar } : {}),
        ...(editClearWebhook
          ? { clearWebhook: true }
          : webhookChanged
            ? { webhookUrl: nextUrl, ...(nextSecret ? { webhookSecret: nextSecret } : {}) }
            : {}),
      });
      setEditingBot(null);
      toast.success(t("已保存配置", "Saved changes"));
    } catch (e) {
      setEditError(errMsg(e, "保存失败", "Could not save changes"));
    } finally {
      setEditBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!removingBot || !connected || removeBusy) return;
    setRemoveBusy(true);
    try {
      await deleteBot(removingBot.accountId);
      setRemovingBot(null);
      toast.success(t("已移除 Personal Agent", "Removed Personal Agent"));
    } catch (e) {
      toast.danger(errMsg(e, "移除失败", "Could not remove Personal Agent"));
    } finally {
      setRemoveBusy(false);
    }
  };

  const saveCustomDomain = () => {
    if (!networkReady || !netDirty) return;
    const clean = urlDraft.trim();
    void network.run("ingress", () => configureIngress(clean
      ? { mode: "custom_https", publicBaseUrl: clean }
      : { mode: "official_relay", officialRelayOptIn: true }), {
      onSuccess: () => {
        discardNetwork();
        toast.success(clean ? t("已保存自定义公网地址", "Saved custom HTTPS address")
          : t("已切回自动安全中继", "Switched back to automatic secure relay"));
      },
    });
  };

  const guideItem = activeGuide ? personalBotCatalogItem(activeGuide.agentKind) : null;
  const copyPayload = guide?.setupPrompt || guide?.mcpUrl || "";

  const handlePrimaryGuideAction = async () => {
    if (!activeGuide || !guideItem) return;
    if (copyPayload) {
      const ok = await copyText(copyPayload);
      if (ok) {
        toast.success(guideItem.usesPromptSetup
          ? t("已复制配置语，请粘贴到对话发送", "Copied setup message")
          : t("已复制连接地址", "Copied connection link"));
      }
    }
    const targetUrl = activeGuide.platformSettingsUrl || guideItem.platformUrl;
    if (targetUrl) window.open(targetUrl, "_blank", "noopener,noreferrer");
  };

  const loadError = error && (
    <StatusAlert status="danger" action={
      <Button size="sm" variant="tertiary" isDisabled={!connected} onPress={() => void refresh()}>{t("重试", "Retry")}</Button>
    }>{error}</StatusAlert>
  );
  const networkOptions = (
    <FoldSection title={t("高级网络选项", "Advanced network options")} isExpanded={networkOpen || netDirty} onExpandedChange={setNetworkOpen}>
      <FormField
        label={t("自定义公网 HTTPS 地址（可选）", "Custom public HTTPS URL (optional)")}
        value={urlDraft ?? savedUrl}
        onChange={(value) => { setUrlDraft(value === savedUrl ? undefined : value); network.setError(undefined); }}
        type="url"
        code
        placeholder="https://kulo.example.com"
        description={t("所有第三方 Agent 共用此配置。留空保存可切回自动安全中继。", "Shared by all third-party Agents. Clear and save to use the automatic secure relay.")}
        errorMessage={network.error}
        isDisabled={!networkReady}
      />
      <SettingsSaveBar dirty={netDirty || netBusy} busy={netBusy} disabled={!networkReady}
        saveLabel={t("保存网络配置", "Save network")} onDiscard={discardNetwork} onSave={saveCustomDomain} />
    </FoldSection>
  );

  return (
    <>
      {!addOpen && !activeGuide && loadError}

      <SettingsSection
        title={t("第三方 Agent", "Third-party Agents")}
        status={loading && !bots.length ? <Spinner size="sm" aria-label={t("加载中", "Loading")} /> : undefined}
        action={(
          <Button
            ref={addBtnRef}
            size="sm"
            variant="secondary"
            isDisabled={!networkReady}
            onPress={openAddModal}
          >
            <KuloIcon name="add" size={16} />
            {t("连接", "Connect")}
          </Button>
        )}
      >
        {bots.length > 0 ? (
          <SettingsList label={t("第三方 Personal Agent", "Personal Agents")}>
            {bots.map((bot) => {
              const name = personalBotDisplayName(bot);
              const status = personalBotStatusText(bot);
              const deliveryLabel = personalBotDeliveryModeLabel(bot);
              const subtitle = personalBotSubtitle(bot);
              return (
                <div key={bot.accountId} className="kulo-settings-list-row">
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={32} />
                    <span className="min-w-0 truncate">{name}</span>
                    <span className="kulo-personal-bot-dot" data-tone={status.tone}
                      title={[status.label, deliveryLabel].filter(Boolean).join(" · ")} />
                    <span className="sr-only">{status.label}</span>
                  </div>
                  <div className="flex min-w-0 max-w-[50%] items-center gap-1">
                    <span className="truncate text-muted" title={subtitle}>{personalBotCatalogItem(bot.agentKind).name}</span>
                    <ActionMenu ariaLabel={t(`管理 ${name}`, `Manage ${name}`)}
                      items={[
                        ...(bot.enabled && onOpenPersonalBot ? [{ id: "chat", label: t("对话", "Chat") }] : []),
                        { id: "connect", label: bot.connected ? t("连接信息", "Connection") : t("去连接", "Link"), disabled: !bot.enabled },
                        { id: "edit", label: t("编辑", "Edit") },
                        { id: "remove", label: t("移除", "Remove"), disabled: !connected, separatorBefore: true },
                      ]}
                      onAction={(key) => {
                        if (key === "chat") onOpenPersonalBot?.(bot.accountId);
                        if (key === "connect") openGuideForBot(bot);
                        if (key === "edit") openEdit(bot);
                        if (key === "remove") setRemovingBot(bot);
                      }} />
                  </div>
                </div>
              );
            })}
          </SettingsList>
        ) : (
          <div className="kulo-list-surface px-4 py-3 text-sm text-muted">
            {loading
              ? t("正在读取列表…", "Loading…")
              : t("尚未连接第三方 Agent。", "No third-party Agents connected.")}
          </div>
        )}
      </SettingsSection>

      <AppModal
        open={addOpen}
        onClose={closeConnection}
        returnFocusTo={addBtnRef}
        title={t("连接第三方 Agent", "Connect third-party Agent")}
        isDirty={Boolean(addNameTouched || addAvatar || addBio || netDirty)} confirmDiscardWhenDirty
        busy={busy}
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={busy} slot="close">
              {t("取消", "Cancel")}
            </Button>
            <Button
              variant="primary"
              isPending={connectBusy}
              isDisabled={!canConnect}
              onPress={() => void startConnect()}
            >
              {!ingress || ingress.mode === "none" ? t("开启并继续", "Enable & continue") : t("添加并连接", "Add & link")}
            </Button>
          </>
        )}
      >
        <div className="kulo-form-stack">
          <PersonalBotIconPicker
            kind={addKind} name={addName.trim() || personalBotCatalogItem(addKind).name}
            value={addAvatar} onChange={setAddAvatar} disabled={!connected || connectBusy} settings={settings}
          />
          <SelectField
            label={t("类型", "Type")}
            value={addKind}
            valueText={`${personalBotCatalogItem(addKind).name} (${personalBotCatalogItem(addKind).vendor})`}
            options={catalogOptions}
            onChange={handleSelectAddKind}
            isRequired
            isDisabled={connectBusy}
          />
          <FormField
            label={t("显示名称", "Display name")}
            value={addName}
            onChange={(value) => {
              setAddName(value);
              setAddNameTouched(true);
            }}
            maxLength={80}
            isRequired
            isDisabled={connectBusy}
            onEnter={() => void startConnect()}
          />
          <FormField
            label={t("简介（可选）", "Bio (optional)")}
            value={addBio}
            onChange={setAddBio}
            maxLength={400}
            placeholder={t("例如：负责早间邮件汇总与日程提醒", "e.g. Daily email & calendar briefing")}
            isDisabled={connectBusy}
          />
          {(!ingress || ingress.mode === "none") && (
            <p className="kulo-item-description m-0">
              {t(
                "首次添加将自动建立加密中继通道（不落盘日志），免配置公网 IP 或端口。",
                "First addition enables Kulo's zero-log encrypted relay with no port setup.",
              )}
            </p>
          )}
          {networkOptions}
          {loadError}
          {connectError && <StatusAlert status="danger">{connectError}</StatusAlert>}
        </div>
      </AppModal>

      <AppModal
        open={Boolean(activeGuide)}
        onClose={closeConnection}
        busy={netBusy} isDirty={netDirty} confirmDiscardWhenDirty
        title={guideItem ? t(`${guideItem.name} 连接配置`, `${guideItem.name} setup`) : ""}
        size="md"
        footer={(
          <>
            <Button variant="tertiary" slot="close" isDisabled={netBusy}>
              {t("完成", "Done")}
            </Button>
            {activeGuide && onOpenPersonalBot && (
              <Button
                variant="primary"
                isDisabled={netBusy || netDirty}
                onPress={() => {
                  const id = activeGuide.accountId;
                  closeConnection();
                  onOpenPersonalBot(id);
                }}
              >
                {t("进入对话", "Open chat")}
              </Button>
            )}
          </>
        )}
      >
        {activeGuide && guideItem && (
          <div className="kulo-form-stack">
            <StatusAlert
              status={guideConnected ? "success" : "default"}
              title={guideConnected
                ? t("已完成连接握手", "Connected")
                : t("等待对方完成授权…", "Waiting for authorization…")}
            >
              {guideConnected
                ? t(`已同步为「${personalBotDisplayName(liveGuideBot!)}」，现在可以直接在首页与它对话。`,
                  `Synced as “${personalBotDisplayName(liveGuideBot!)}”. You can chat with it on the Home sidebar now.`)
                : (
                  <ol className="m-0 list-decimal pl-4 text-xs">
                    {(language === "en" ? guideItem.enSteps : guideItem.zhSteps).map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                )}
            </StatusAlert>

            {loadError || (copyPayload ? (
              <>
                <div className="kulo-personal-bot-codebox">{copyPayload}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" isDisabled={netBusy || netDirty} onPress={() => void handlePrimaryGuideAction()}>
                    <KuloIcon name="copy" size={16} />
                    {language === "en" ? guideItem.enPrimaryCta : guideItem.zhPrimaryCta}
                  </Button>
                  <Button
                    variant="secondary"
                    isDisabled={netBusy || netDirty}
                    onPress={async () => {
                      if (await copyText(copyPayload)) toast.success(t("已复制", "Copied"));
                    }}
                  >
                    {t("仅复制", "Copy only")}
                  </Button>
                </div>
              </>
            ) : (
              <StatusAlert status="warning">
                {t(
                  "安全中继正在建立连接，请稍等几秒后重试，或在「高级网络选项」填写你自己的 HTTPS 公网地址。",
                  "The secure relay is still connecting. Wait a moment or set a custom HTTPS URL under Advanced network options.",
                )}
              </StatusAlert>
            ))}

            {guide?.wakeupPrompt && (
              <FoldSection
                key={`${activeGuide.accountId}:${guideNeedsWakeup ? "open" : "closed"}`}
                defaultExpanded={guideNeedsWakeup}
                title={t("让对方自动查收并回复 Kulo 消息", "Let this agent auto-receive & reply to Kulo messages")}
              >
                <div className="kulo-personal-bot-codebox">{guide.wakeupPrompt}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={async () => {
                      if (await copyText(guide.wakeupPrompt!)) {
                        toast.success(t("已复制配置指令，请发送给对方 Agent", "Copied trigger instruction"));
                      }
                    }}
                  >
                    <KuloIcon name="copy" size={16} />
                    {t("复制配置指令", "Copy instruction")}
                  </Button>
                </div>
              </FoldSection>
            )}

            {activeGuide.bearerToken && (
              <FoldSection title={t("备用静态令牌（通常无需使用）", "Fallback static token (rarely needed)")}>
                <div className="kulo-personal-bot-codebox">{activeGuide.bearerToken}</div>
              </FoldSection>
            )}
            {activeGuide.transport !== "local_cdp" && networkOptions}
          </div>
        )}
      </AppModal>

      <AppModal
        open={Boolean(editingBot)}
        onClose={() => { if (!editBusy) setEditingBot(null); }}
        title={editingBot ? t(`编辑 ${personalBotDisplayName(editingBot)}`, `Edit ${personalBotDisplayName(editingBot)}`) : ""}
        busy={editBusy} isDirty={editDirty} confirmDiscardWhenDirty
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={editBusy} onPress={() => setEditingBot(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button variant="primary" isPending={editBusy} isDisabled={!connected || !editName.trim() || !editDirty || editBusy} onPress={() => void saveEdit()}>
              {t("保存", "Save")}
            </Button>
          </>
        )}
      >
        {editingBot && (
          <div className="kulo-form-stack">
            <PersonalBotIconPicker
              kind={editingBot.agentKind} name={editName.trim() || personalBotDisplayName(editingBot)}
              value={editAvatar} onChange={setEditAvatar} disabled={!connected || editBusy} settings={settings}
            />
            <FormField
              label={t("显示名称", "Display name")}
              value={editName}
              onChange={setEditName}
              maxLength={80}
              isDisabled={editBusy}
            />
            <FormField
              label={t("简介", "Bio")}
              value={editBio}
              onChange={setEditBio}
              multiline
              rows={3}
              maxLength={400}
              isDisabled={editBusy}
            />
            <SwitchRow
              ariaLabel={t("启用 Agent", "Enable Agent")}
              label={t("启用 Agent", "Enable Agent")}
              isSelected={editEnabled}
              isDisabled={editBusy}
              onChange={setEditEnabled}
            />
            <FoldSection title={t("消息推送 Webhook（可选）", "Outbound webhook (optional)")}>
              <FormField
                label={t("Webhook 地址", "Webhook URL")}
                value={editWebhookUrl}
                onChange={(v) => { setEditWebhookUrl(v); setEditClearWebhook(false); }}
                type="url"
                code
                placeholder="https://example.com/webhook"
                isDisabled={editBusy}
              />
              <FormField
                label={t("签名密钥（可选）", "Signing secret (optional)")}
                value={editWebhookSecret}
                onChange={(v) => { setEditWebhookSecret(v); setEditClearWebhook(false); }}
                type="password"
                code
                placeholder={editingBot.hasWebhook ? t("留空保留现有密钥", "Leave blank to keep existing") : "whsec_..."}
                isDisabled={editBusy}
              />
              {editingBot.hasWebhook && !editClearWebhook && (
                <div className="flex justify-start">
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={editBusy}
                    onPress={() => { setEditWebhookUrl(""); setEditWebhookSecret(""); setEditClearWebhook(true); }}
                  >
                    {t("清除 Webhook", "Clear webhook")}
                  </Button>
                </div>
              )}
            </FoldSection>
            <div className="flex justify-start">
              <Button size="sm" variant="tertiary" isDisabled={editBusy} onPress={() => openGuideForBot(editingBot)}>
                {t("查看连接信息", "View connection setup")}
              </Button>
            </div>
            {editError && <StatusAlert status="danger">{editError}</StatusAlert>}
          </div>
        )}
      </AppModal>

      <ConfirmDialog
        open={Boolean(removingBot)}
        title={t("移除第三方 Personal Agent？", "Remove Personal Agent?")}
        description={removingBot
          ? t(`将断开「${personalBotDisplayName(removingBot)}」的连接并清除本地对话记录。`,
            `Disconnect “${personalBotDisplayName(removingBot)}” and remove its local conversation history.`)
          : undefined}
        confirmLabel={t("移除", "Remove")}
        isPending={removeBusy} isConfirmDisabled={!connected}
        onCancel={() => { if (!removeBusy) setRemovingBot(null); }}
        onConfirm={() => void confirmRemove()}
      />
    </>
  );
}
