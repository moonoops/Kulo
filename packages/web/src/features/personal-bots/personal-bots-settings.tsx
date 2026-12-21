import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { errMsg } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { SettingsList, SettingsSection } from "../settings/settings-layout";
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

export function PersonalBotsModule({
  connected,
  controller,
  onOpenPersonalBot,
}: {
  connected: boolean;
  controller: PersonalBotsController;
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
  const [addUploading, setAddUploading] = useState(false);
  const [addBio, setAddBio] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [activeGuide, setActiveGuide] = useState<{
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    guide: P.PersonalBotConnectGuide;
  } | null>(null);

  const [editingBot, setEditingBot] = useState<P.PersonalBridgeAccountView | null>(null);
  const [editName, setEditName] = useState("");
  const [editAvatar, setEditAvatar] = useState("");
  const [editUploading, setEditUploading] = useState(false);
  const [editBio, setEditBio] = useState("");
  const [editWebhookUrl, setEditWebhookUrl] = useState("");
  const [editWebhookSecret, setEditWebhookSecret] = useState("");
  const [editClearWebhook, setEditClearWebhook] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [removingBot, setRemovingBot] = useState<P.PersonalBridgeAccountView | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const [customUrl, setCustomUrl] = useState("");
  const [netBusy, setNetBusy] = useState(false);
  const [netError, setNetError] = useState<string | null>(null);

  useEffect(() => {
    if (ingress?.mode === "custom_https" || ingress?.mode === "cloudflare_tunnel") {
      setCustomUrl(ingress.publicBaseUrl ?? "");
    }
  }, [ingress?.mode, ingress?.publicBaseUrl]);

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
    if (!connected || connectBusy || !addName.trim()) return;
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
      setAddOpen(false);
      setActiveGuide({ accountId: res.bot.accountId, agentKind: addKind, guide: res.guide });
    } catch (e) {
      setConnectError(errMsg(e, "添加失败，请稍后重试", "Could not add this Personal Agent"));
    } finally {
      setConnectBusy(false);
    }
  };

  const openGuideForBot = (bot: P.PersonalBridgeAccountView) => {
    const item = personalBotCatalogItem(bot.agentKind);
    const name = personalBotDisplayName(bot);
    const mcpUrl = bot.mcpUrl;
    setActiveGuide({
      accountId: bot.accountId,
      agentKind: bot.agentKind,
      guide: {
        accountId: bot.accountId,
        agentKind: bot.agentKind,
        mcpUrl,
        oauthReady: Boolean(mcpUrl),
        setupPrompt: mcpUrl && item.usesPromptSetup ? buildMuseSetupPrompt(mcpUrl, name) : undefined,
        wakeupPrompt: mcpUrl ? buildPersonalBotWakeupPrompt(bot.agentKind, name) : undefined,
        platformSettingsUrl: item.platformUrl,
        transport: bot.transport ?? "remote_bridge",
      },
    });
  };

  const openEdit = (bot: P.PersonalBridgeAccountView) => {
    setEditingBot(bot);
    setEditName(personalBotDisplayName(bot));
    setEditAvatar(bot.avatarUrl ?? "");
    setEditBio(bot.bio ?? "");
    setEditWebhookUrl(bot.webhookUrl ?? "");
    setEditWebhookSecret("");
    setEditClearWebhook(false);
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editingBot) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const nextUrl = editWebhookUrl.trim();
      const nextSecret = editWebhookSecret.trim();
      const webhookChanged = editClearWebhook || nextUrl !== (editingBot.webhookUrl ?? "") || Boolean(nextSecret);
      const nextAvatar = editAvatar.trim();
      const avatarChanged = nextAvatar !== (editingBot.avatarUrl ?? "");
      await updateBot(editingBot.accountId, {
        displayName: editName.trim(),
        bio: editBio.trim(),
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
    if (!removingBot) return;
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

  const saveCustomDomain = async () => {
    const clean = customUrl.trim();
    setNetBusy(true);
    setNetError(null);
    try {
      if (!clean) {
        await configureIngress({ mode: "official_relay", officialRelayOptIn: true });
        toast.success(t("已切回自动安全中继", "Switched back to automatic secure relay"));
      } else {
        await configureIngress({ mode: "custom_https", publicBaseUrl: clean });
        toast.success(t("已保存自定义公网地址", "Saved custom HTTPS address"));
      }
    } catch (e) {
      setNetError(errMsg(e, "网络配置保存失败", "Could not save network settings"));
    } finally {
      setNetBusy(false);
    }
  };

  const guideItem = activeGuide ? personalBotCatalogItem(activeGuide.agentKind) : null;
  const copyPayload = activeGuide
    ? (activeGuide.guide.setupPrompt || activeGuide.guide.mcpUrl || "")
    : "";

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
    const targetUrl = activeGuide.guide.platformSettingsUrl || guideItem.platformUrl;
    if (targetUrl) window.open(targetUrl, "_blank", "noopener,noreferrer");
  };

  return (
    <>
      {error && (
        <StatusAlert
          status="danger"
          action={<Button size="sm" variant="tertiary" onPress={() => void refresh()}>{t("重试", "Retry")}</Button>}
        >
          {error}
        </StatusAlert>
      )}

      <SettingsSection
        title={t("Personal Agent 列表", "Personal Agents")}
        status={loading && !bots.length ? <Spinner size="sm" aria-label={t("加载中", "Loading")} /> : undefined}
        action={(
          <Button
            ref={addBtnRef}
            size="sm"
            variant="secondary"
            isDisabled={!connected || connectBusy}
            onPress={openAddModal}
          >
            <KuloIcon name="add" size={16} />
            {t("添加", "Add")}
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
                <div key={bot.accountId} className="kulo-personal-bot-row">
                  <div className="kulo-personal-bot-identity">
                    <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="kulo-item-title truncate">{name}</span>
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                          <span className="kulo-personal-bot-dot" data-tone={status.tone} />
                          <span className="kulo-item-description">
                            {deliveryLabel ? `${status.label} · ${deliveryLabel}` : status.label}
                          </span>
                        </span>
                      </div>
                      <p className="kulo-item-description m-0 truncate">{subtitle}</p>
                    </div>
                  </div>
                  <div className="kulo-personal-bot-actions">
                    {bot.enabled && onOpenPersonalBot && (
                      <Button size="sm" variant="secondary" onPress={() => onOpenPersonalBot(bot.accountId)}>
                        {t("对话", "Chat")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={bot.connected ? "ghost" : "tertiary"}
                      aria-label={bot.connected ? t(`查看 ${name} 连接信息`, `Connection details for ${name}`) : t(`连接 ${name}`, `Link ${name}`)}
                      onPress={() => openGuideForBot(bot)}
                    >
                      {bot.connected ? t("连接信息", "Connection") : t("去连接", "Link")}
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={t(`编辑 ${name}`, `Edit ${name}`)} onPress={() => openEdit(bot)}>
                      {t("编辑", "Edit")}
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={t(`移除 ${name}`, `Remove ${name}`)} onPress={() => setRemovingBot(bot)}>
                      {t("移除", "Remove")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </SettingsList>
        ) : (
          <div className="kulo-list-surface px-4 py-3 text-sm text-muted">
            {loading
              ? t("正在读取列表…", "Loading…")
              : t("暂无已添加的第三方 Personal Agent。", "No third-party Personal Agents added yet.")}
          </div>
        )}
      </SettingsSection>

      <FoldSection title={t("高级网络选项", "Advanced network options")}>
        <p className="kulo-item-description m-0">
          {ingress?.mode === "official_relay"
            ? t("当前使用 Kulo 自动安全中继，免配置公网 IP。", "Using automatic Kulo secure relay with zero port setup.")
            : ingress?.mode === "custom_https" || ingress?.mode === "cloudflare_tunnel"
              ? t("当前使用自定义 HTTPS 公网地址。", "Using a custom HTTPS public address.")
              : t("首次添加时会自动开启加密安全中继。", "The secure relay starts automatically when you add your first Personal Agent.")}
        </p>
        <FormField
          label={t("自定义公网 HTTPS 地址（可选）", "Custom public HTTPS URL (optional)")}
          value={customUrl}
          onChange={setCustomUrl}
          type="url"
          code
          placeholder="https://kulo.example.com"
          description={t("留空保存可切回自动安全中继。", "Leave empty and save to use the automatic secure relay.")}
          errorMessage={netError ?? undefined}
          isDisabled={!connected || netBusy}
        />
        <div className="flex justify-end">
          <Button size="sm" variant="secondary" isPending={netBusy} isDisabled={!connected} onPress={() => void saveCustomDomain()}>
            {t("保存网络配置", "Save network")}
          </Button>
        </div>
      </FoldSection>

      <AppModal
        open={addOpen}
        onClose={() => { if (!connectBusy && !addUploading) setAddOpen(false); }}
        returnFocusTo={addBtnRef}
        title={t("添加第三方 Personal Agent", "Add Personal Agent")}
        busy={connectBusy || addUploading}
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={connectBusy || addUploading} onPress={() => setAddOpen(false)}>
              {t("取消", "Cancel")}
            </Button>
            <Button
              variant="primary"
              isPending={connectBusy}
              isDisabled={!connected || addUploading || !addName.trim()}
              onPress={() => void startConnect()}
            >
              {!ingress || ingress.mode === "none" ? t("开启并继续", "Enable & continue") : t("添加并连接", "Add & link")}
            </Button>
          </>
        )}
      >
        <div className="kulo-form-stack">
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
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium text-foreground">{t("图标", "Icon")}</span>
            <PersonalBotIconPicker
              kind={addKind}
              name={addName.trim() || personalBotCatalogItem(addKind).name}
              value={addAvatar}
              onChange={setAddAvatar}
              disabled={!connected || connectBusy}
              onUploadingChange={setAddUploading}
            />
          </div>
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
          {connectError && <StatusAlert status="danger">{connectError}</StatusAlert>}
        </div>
      </AppModal>

      <AppModal
        open={Boolean(activeGuide)}
        onClose={() => setActiveGuide(null)}
        title={guideItem ? t(`${guideItem.name} 连接配置`, `${guideItem.name} setup`) : ""}
        size="md"
        footer={(
          <>
            <Button variant="tertiary" onPress={() => setActiveGuide(null)}>
              {t("完成", "Done")}
            </Button>
            {activeGuide && onOpenPersonalBot && (
              <Button
                variant="primary"
                onPress={() => {
                  const id = activeGuide.accountId;
                  setActiveGuide(null);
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

            {copyPayload ? (
              <>
                <div className="kulo-personal-bot-codebox">{copyPayload}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" onPress={() => void handlePrimaryGuideAction()}>
                    <KuloIcon name="copy" size={16} />
                    {language === "en" ? guideItem.enPrimaryCta : guideItem.zhPrimaryCta}
                  </Button>
                  <Button
                    variant="secondary"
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
            )}

            {activeGuide.guide.wakeupPrompt && (
              <FoldSection
                key={`${activeGuide.accountId}:${guideNeedsWakeup ? "open" : "closed"}`}
                defaultExpanded={guideNeedsWakeup}
                title={t("让对方自动查收并回复 Kulo 消息", "Let this agent auto-receive & reply to Kulo messages")}
              >
                <div className="kulo-personal-bot-codebox">{activeGuide.guide.wakeupPrompt}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={async () => {
                      if (await copyText(activeGuide.guide.wakeupPrompt!)) {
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

            {activeGuide.guide.bearerToken && (
              <FoldSection title={t("备用静态令牌（通常无需使用）", "Fallback static token (rarely needed)")}>
                <div className="kulo-personal-bot-codebox">{activeGuide.guide.bearerToken}</div>
              </FoldSection>
            )}
          </div>
        )}
      </AppModal>

      <AppModal
        open={Boolean(editingBot)}
        onClose={() => { if (!editBusy && !editUploading) setEditingBot(null); }}
        title={editingBot ? t(`编辑 ${personalBotDisplayName(editingBot)}`, `Edit ${personalBotDisplayName(editingBot)}`) : ""}
        busy={editBusy || editUploading}
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={editBusy || editUploading} onPress={() => setEditingBot(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button variant="primary" isPending={editBusy} isDisabled={editUploading || !editName.trim()} onPress={() => void saveEdit()}>
              {t("保存", "Save")}
            </Button>
          </>
        )}
      >
        {editingBot && (
          <div className="kulo-form-stack">
            <FormField
              label={t("显示名称", "Display name")}
              value={editName}
              onChange={setEditName}
              maxLength={80}
              isDisabled={editBusy}
            />
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium text-foreground">{t("图标", "Icon")}</span>
              <PersonalBotIconPicker
                kind={editingBot.agentKind}
                name={editName.trim() || personalBotDisplayName(editingBot)}
                value={editAvatar}
                onChange={setEditAvatar}
                disabled={!connected || editBusy}
                onUploadingChange={setEditUploading}
              />
            </div>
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
              ariaLabel={t("在首页显示", "Show on Home sidebar")}
              label={t("在首页显示", "Show on Home sidebar")}
              isSelected={editingBot.enabled}
              isDisabled={editBusy}
              onChange={(enabled) => {
                setEditingBot({ ...editingBot, enabled });
                void updateBot(editingBot.accountId, { enabled });
              }}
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
              <Button size="sm" variant="tertiary" onPress={() => { const b = editingBot; setEditingBot(null); openGuideForBot(b); }}>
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
        isPending={removeBusy}
        onCancel={() => { if (!removeBusy) setRemovingBot(null); }}
        onConfirm={() => void confirmRemove()}
      />
    </>
  );
}
