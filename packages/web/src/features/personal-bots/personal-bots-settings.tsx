import { useEffect, useState } from "react";
import { Button, Spinner, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { errMsg } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { SettingsList, SettingsSection } from "../settings/settings-layout";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import {
  buildMuseSetupPrompt,
  PERSONAL_BOT_CATALOG,
  personalBotCatalogItem,
  personalBotDisplayName,
  personalBotStatusText,
  type PersonalBotCatalogItem,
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

  const [addingKind, setAddingKind] = useState<P.PersonalExternalAgentKind | null>(null);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [activeGuide, setActiveGuide] = useState<{
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    guide: P.PersonalBotConnectGuide;
  } | null>(null);

  const [editingBot, setEditingBot] = useState<P.PersonalBridgeAccountView | null>(null);
  const [editName, setEditName] = useState("");
  const [editBio, setEditBio] = useState("");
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

  const liveGuideBot = activeGuide ? bots.find((b) => b.accountId === activeGuide.accountId) : undefined;
  const guideConnected = Boolean(liveGuideBot?.connected || liveGuideBot?.lastSeenAt);

  const startConnect = async (kind: P.PersonalExternalAgentKind, enableOfficialRelay: boolean) => {
    setConnectBusy(true);
    setConnectError(null);
    try {
      const res = await connectBot({ agentKind: kind, enableOfficialRelay });
      setAddingKind(null);
      setActiveGuide({ accountId: res.bot.accountId, agentKind: kind, guide: res.guide });
    } catch (e) {
      setConnectError(errMsg(e, "添加失败，请稍后重试", "Could not add this Personal Bot"));
    } finally {
      setConnectBusy(false);
    }
  };

  const onChoosePreset = (item: PersonalBotCatalogItem) => {
    setConnectError(null);
    if (ingress && ingress.mode !== "none") {
      void startConnect(item.kind, false);
      return;
    }
    setAddingKind(item.kind);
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
        platformSettingsUrl: item.platformUrl,
        transport: bot.transport ?? "remote_bridge",
      },
    });
  };

  const openEdit = (bot: P.PersonalBridgeAccountView) => {
    setEditingBot(bot);
    setEditName(personalBotDisplayName(bot));
    setEditBio(bot.bio ?? "");
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editingBot) return;
    setEditBusy(true);
    setEditError(null);
    try {
      await updateBot(editingBot.accountId, { displayName: editName.trim(), bio: editBio.trim() });
      setEditingBot(null);
      toast.success(t("已保存助理信息", "Saved bot details"));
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
      toast.success(t("已移除个人助理", "Removed Personal Bot"));
    } catch (e) {
      toast.danger(errMsg(e, "移除失败", "Could not remove Personal Bot"));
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

  const addingItem = addingKind ? personalBotCatalogItem(addingKind) : null;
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

      {bots.length > 0 && (
        <SettingsSection title={t("已添加的个人助理", "Connected Personal Bots")}>
          <SettingsList label={t("已添加的个人助理", "Connected Personal Bots")}>
            {bots.map((bot) => {
              const name = personalBotDisplayName(bot);
              const status = personalBotStatusText(bot);
              const cat = personalBotCatalogItem(bot.agentKind);
              return (
                <div key={bot.accountId} className="kulo-personal-bot-row">
                  <div className="kulo-personal-bot-identity">
                    <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="kulo-item-title truncate">{name}</span>
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                          <span className="kulo-personal-bot-dot" data-tone={status.tone} />
                          <span className="kulo-item-description">{status.label}</span>
                        </span>
                      </div>
                      <p className="kulo-item-description m-0 truncate">{bot.bio || (language === "en" ? cat.enSummary : cat.zhSummary)}</p>
                    </div>
                  </div>
                  <div className="kulo-personal-bot-actions">
                    {bot.enabled && onOpenPersonalBot && (
                      <Button size="sm" variant="secondary" onPress={() => onOpenPersonalBot(bot.accountId)}>
                        {t("对话", "Chat")}
                      </Button>
                    )}
                    {!bot.connected && (
                      <Button size="sm" variant="tertiary" onPress={() => openGuideForBot(bot)}>
                        {t("去连接", "Link")}
                      </Button>
                    )}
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
        </SettingsSection>
      )}

      <SettingsSection
        title={t("添加个人助理", "Add a Personal Bot")}
        status={loading && !bots.length ? <Spinner size="sm" aria-label={t("加载中", "Loading")} /> : undefined}
      >
        <div className="kulo-personal-bot-grid-wrap">
          <div className="kulo-personal-bot-grid">
            {PERSONAL_BOT_CATALOG.map((item) => {
              const count = bots.filter((b) => b.agentKind === item.kind).length;
              return (
                <div key={item.kind} className="kulo-personal-bot-card">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <PersonalBotAvatar kind={item.kind} name={item.name} size={36} />
                      <div className="min-w-0 flex-1">
                        <div className="kulo-item-title truncate">{item.name}</div>
                        <div className="kulo-item-description truncate">{item.vendor}</div>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      className="shrink-0"
                      variant={count > 0 ? "tertiary" : "secondary"}
                      isDisabled={!connected || connectBusy}
                      onPress={() => onChoosePreset(item)}
                    >
                      {count > 0 ? t("再添一个", "Add another") : t("添加", "Add")}
                    </Button>
                  </div>
                  <p className="kulo-item-description m-0">{language === "en" ? item.enSummary : item.zhSummary}</p>
                </div>
              );
            })}
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title={t("连接通道", "Connection channel")}>
        <FoldSection title={t("高级网络选项", "Advanced network options")}>
          <p className="kulo-item-description m-0">
            {ingress?.mode === "official_relay"
              ? t("当前使用 Kulo 自动安全中继，免配置公网 IP。", "Using automatic Kulo secure relay with zero port setup.")
              : ingress?.mode === "custom_https" || ingress?.mode === "cloudflare_tunnel"
                ? t("当前使用自定义 HTTPS 公网地址。", "Using a custom HTTPS public address.")
                : t("首次添加云端个人助理时会自动开启安全中继。", "The secure relay starts automatically when you add your first cloud bot.")}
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
      </SettingsSection>

      <AppModal
        open={Boolean(addingKind)}
        onClose={() => { if (!connectBusy) setAddingKind(null); }}
        title={addingItem ? t(`连接 ${addingItem.name}`, `Connect ${addingItem.name}`) : ""}
        busy={connectBusy}
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={connectBusy} onPress={() => setAddingKind(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button
              variant="primary"
              isPending={connectBusy}
              isDisabled={!connected}
              onPress={() => { if (addingKind) void startConnect(addingKind, true); }}
            >
              {t("开启并继续", "Enable & continue")}
            </Button>
          </>
        )}
      >
        <div className="kulo-form-stack">
          <p className="m-0 text-sm text-foreground">
            {t(
              "Kulo 将自动建立加密中继通道，为你的云端个人助理生成专属连接地址，无需手动配置公网 IP 或端口。",
              "Kulo will automatically start an encrypted relay so your cloud bot can reach this device without opening ports.",
            )}
          </p>
          <p className="kulo-item-description m-0">
            {t(
              "中继仅转发加密消息与连接握手，不落盘日志。",
              "The relay forwards encrypted traffic with zero disk logging.",
            )}
          </p>
          {connectError && <StatusAlert status="danger">{connectError}</StatusAlert>}
        </div>
      </AppModal>

      <AppModal
        open={Boolean(activeGuide)}
        onClose={() => setActiveGuide(null)}
        title={guideItem ? t(`完成 ${guideItem.name} 连接`, `Finish linking ${guideItem.name}`) : ""}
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
                ? t("已自动握手成功", "Connected automatically")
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
        onClose={() => { if (!editBusy) setEditingBot(null); }}
        title={editingBot ? t(`编辑 ${personalBotDisplayName(editingBot)}`, `Edit ${personalBotDisplayName(editingBot)}`) : ""}
        busy={editBusy}
        size="sm"
        footer={(
          <>
            <Button variant="tertiary" isDisabled={editBusy} onPress={() => setEditingBot(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button variant="primary" isPending={editBusy} isDisabled={!editName.trim()} onPress={() => void saveEdit()}>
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
            <div className="flex justify-start">
              <Button size="sm" variant="tertiary" onPress={() => { const b = editingBot; setEditingBot(null); openGuideForBot(b); }}>
                {t("查看连接地址", "View connection link")}
              </Button>
            </div>
            {editError && <StatusAlert status="danger">{editError}</StatusAlert>}
          </div>
        )}
      </AppModal>

      <ConfirmDialog
        open={Boolean(removingBot)}
        title={t("移除个人助理？", "Remove Personal Bot?")}
        description={removingBot
          ? t(`将断开「${personalBotDisplayName(removingBot)}」的连接并清除此助理的对话记录。`,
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
