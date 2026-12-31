import { useId, useState, type ReactNode } from "react";
import { Button, Separator, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, FoldSection, FormField, StatusAlert } from "../../components/ui-primitives";
import { errMsg } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { SettingsSaveBar } from "../settings/settings-layout";
import {
  isPersonalBotReceiveOnly,
  personalBotCatalogItem,
  personalBotDisplayName,
} from "./personal-bot-catalog";
import type { PersonalBotsController } from "./use-personal-bots";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface PersonalBotSetupModalProps {
  activeGuide: P.PersonalBotConnectGuide | null;
  guide: P.PersonalBotConnectGuide | null;
  liveGuideBot?: P.PersonalBridgeAccountView;
  connected: boolean;
  loadError: ReactNode;
  networkReady: boolean;
  savedUrl: string;
  urlDraft?: string;
  netDirty: boolean;
  netBusy: boolean;
  networkError?: string;
  onUrlDraftChange: (next?: string) => void;
  onDiscardNetwork: () => void;
  onSaveCustomDomain: () => void;
  onUpdateBot: PersonalBotsController["updateBot"];
  onClose: () => void;
  onOpenPersonalBot?: (accountId: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

export function PersonalBotSetupModal({
  activeGuide,
  guide,
  liveGuideBot,
  connected,
  loadError,
  networkReady,
  savedUrl,
  urlDraft,
  netDirty,
  netBusy,
  networkError,
  onUrlDraftChange,
  onDiscardNetwork,
  onSaveCustomDomain,
  onUpdateBot,
  onClose,
  onOpenPersonalBot,
  onBusyChange,
}: PersonalBotSetupModalProps) {
  const { t, language } = useI18n();
  const receiveHeadingId = useId();
  const sendHeadingId = useId();

  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Grok Bot official Webhook state
  const [webhookUrlDraft, setWebhookUrlDraft] = useState<string>();
  const [webhookSecret, setWebhookSecret] = useState("");
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  // Meta Muse official Muse Link SDK state
  const [musePairingJson, setMusePairingJson] = useState("");
  const [museSdkToken, setMuseSdkToken] = useState("");
  const [museSessionIdDraft, setMuseSessionIdDraft] = useState<string>();
  const [museBusy, setMuseBusy] = useState(false);
  const [museError, setMuseError] = useState<string | null>(null);

  const guideItem = activeGuide ? personalBotCatalogItem(activeGuide.agentKind) : null;
  const agentName = guideItem?.name ?? "";
  const receiveOnly = Boolean(
    activeGuide && isPersonalBotReceiveOnly({ agentKind: activeGuide.agentKind, deliveryMode: liveGuideBot?.deliveryMode }),
  );
  const guideConnected = Boolean(liveGuideBot?.connected || liveGuideBot?.lastSeenAt);
  const copyPayload = guide?.setupPrompt || guide?.mcpUrl || "";

  const savedWebhookUrl = liveGuideBot?.webhookUrl ?? "";
  const webhookUrl = webhookUrlDraft ?? savedWebhookUrl;
  const webhookDirty = Boolean(
    activeGuide?.agentKind === "grok-bot" && (webhookUrl.trim() !== savedWebhookUrl || Boolean(webhookSecret.trim())),
  );

  const savedMuseSessionId = liveGuideBot?.museSdkSessionId ?? "";
  const museSessionId = museSessionIdDraft ?? savedMuseSessionId;
  const musePairingDirty = Boolean(activeGuide?.agentKind === "muse" && musePairingJson.trim());
  const museOptionalDirty = Boolean(
    activeGuide?.agentKind === "muse"
    && (Boolean(museSdkToken.trim()) || museSessionId.trim() !== savedMuseSessionId),
  );
  const museDirty = musePairingDirty || museOptionalDirty;

  const outboundBusy = webhookBusy || museBusy;
  const modalBusy = netBusy || outboundBusy;
  const modalDirty = netDirty || webhookDirty || museDirty;

  const resetOutboundDrafts = () => {
    setWebhookUrlDraft(undefined);
    setWebhookSecret("");
    setWebhookError(null);
    setMusePairingJson("");
    setMuseSdkToken("");
    setMuseSessionIdDraft(undefined);
    setMuseError(null);
  };

  const handleClose = () => {
    if (modalBusy) return;
    resetOutboundDrafts();
    setAdvancedOpen(false);
    onClose();
  };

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

  const saveWebhook = async () => {
    if (!activeGuide || activeGuide.agentKind !== "grok-bot" || !connected || webhookBusy || !webhookDirty) return;
    const nextUrl = webhookUrl.trim();
    const nextSecret = webhookSecret.trim();
    setWebhookBusy(true);
    onBusyChange?.(true);
    setWebhookError(null);
    try {
      await onUpdateBot(
        activeGuide.accountId,
        nextUrl
          ? { webhookUrl: nextUrl, ...(nextSecret ? { webhookSecret: nextSecret } : {}) }
          : { clearWebhook: true },
      );
      setWebhookUrlDraft(undefined);
      setWebhookSecret("");
      toast.success(nextUrl ? t("已开启实时推送 Webhook", "Live push webhook saved") : t("已清除 Webhook", "Webhook cleared"));
    } catch (e) {
      setWebhookError(errMsg(e, "Webhook 保存失败", "Could not save webhook"));
    } finally {
      setWebhookBusy(false);
      onBusyChange?.(false);
    }
  };

  const saveMuseSdk = async () => {
    if (!activeGuide || activeGuide.agentKind !== "muse" || !connected || museBusy || !museDirty) return;
    setMuseBusy(true);
    onBusyChange?.(true);
    setMuseError(null);
    try {
      await onUpdateBot(activeGuide.accountId, {
        ...(musePairingJson.trim() ? { musePairingJson: musePairingJson.trim() } : {}),
        ...(museSdkToken.trim() ? { museSdkToken: museSdkToken.trim() } : {}),
        ...(museSessionId.trim() !== savedMuseSessionId ? { museSessionId: museSessionId.trim() } : {}),
      });
      setMusePairingJson("");
      setMuseSdkToken("");
      setMuseSessionIdDraft(undefined);
      toast.success(t("已保存 Muse Link SDK 配置", "Saved Muse Link SDK config"));
    } catch (e) {
      setMuseError(errMsg(e, "Muse Link SDK 配置保存失败", "Could not save Muse Link SDK config"));
    } finally {
      setMuseBusy(false);
      onBusyChange?.(false);
    }
  };

  const clearMuseSdk = async () => {
    if (!activeGuide || activeGuide.agentKind !== "muse" || !connected || museBusy) return;
    setMuseBusy(true);
    onBusyChange?.(true);
    setMuseError(null);
    try {
      await onUpdateBot(activeGuide.accountId, { clearMuseSdk: true });
      setMusePairingJson("");
      setMuseSdkToken("");
      setMuseSessionIdDraft(undefined);
      toast.success(t("已清除 Muse Link SDK 配置", "Cleared Muse Link SDK config"));
    } catch (e) {
      setMuseError(errMsg(e, "清除配置失败", "Could not clear SDK config"));
    } finally {
      setMuseBusy(false);
      onBusyChange?.(false);
    }
  };

  return (
    <AppModal
      open={Boolean(activeGuide)}
      onClose={handleClose}
      busy={modalBusy}
      isDirty={modalDirty}
      confirmDiscardWhenDirty
      title={guideItem ? t(`${agentName} 连接配置`, `${agentName} setup`) : ""}
      size="md"
      footer={(
        <>
          <Button variant="tertiary" slot="close" isDisabled={modalBusy}>
            {t("完成", "Done")}
          </Button>
          {activeGuide && onOpenPersonalBot && (
            <Button
              variant="primary"
              isDisabled={modalBusy || modalDirty}
              onPress={() => {
                const id = activeGuide.accountId;
                handleClose();
                onOpenPersonalBot(id);
              }}
            >
              {receiveOnly ? t("查看消息", "View messages") : t("进入对话", "Open chat")}
            </Button>
          )}
        </>
      )}
    >
      {activeGuide && guideItem && (
        <div className="kulo-form-stack">
          {/* 1. Receive messages from <Agent> */}
          <section className="kulo-personal-bot-setup-section" aria-labelledby={receiveHeadingId}>
            <h3 id={receiveHeadingId} className="kulo-group-title m-0">
              {t(`接收 ${agentName} 的消息`, `Receive from ${agentName}`)}
            </h3>

            <StatusAlert
              status={guideConnected ? "success" : "default"}
              title={guideConnected
                ? t("已完成 MCP 授权连接", "MCP connected")
                : t("等待对方完成授权…", "Waiting for authorization…")}
            >
              {guideConnected
                ? t(`已同步为「${personalBotDisplayName(liveGuideBot!)}」，对方通过 MCP 推送的消息与文件会自动同步到首页。`,
                  `Synced as “${personalBotDisplayName(liveGuideBot!)}”. Messages and files sent over MCP sync to your sidebar automatically.`)
                : (
                  <ol className="m-0 list-decimal pl-4 text-xs">
                    {(language === "en" ? guideItem.enSteps : guideItem.zhSteps).map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                )}
            </StatusAlert>

            {loadError || (copyPayload ? (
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
            ) : (
              <StatusAlert status="warning">
                {t(
                  "安全中继正在建立连接，请稍等几秒后重试，或在下方「高级」填写你自己的 HTTPS 公网地址。",
                  "The secure relay is still connecting. Wait a moment or set a custom HTTPS URL under Advanced below.",
                )}
              </StatusAlert>
            ))}
          </section>

          <Separator />

          {/* 2. Send messages to <Agent> */}
          <section className="kulo-personal-bot-setup-section" aria-labelledby={sendHeadingId}>
            <h3 id={sendHeadingId} className="kulo-group-title m-0">
              {t(`发送消息给 ${agentName}`, `Send to ${agentName}`)}
            </h3>

            {activeGuide.agentKind === "gemini-agent" && (
              <StatusAlert
                status="default"
                title={t(`暂不支持向 ${agentName} 发送消息`, `Sending to ${agentName} is not supported yet`)}
              >
                {t(
                  "Google Connected Apps 目前暂不支持 MCP Events 等外部推送协议，因此当前仅支持接收来自 Gemini Agent 的消息。",
                  "Google Connected Apps does not support MCP Events or inbound push yet, so Kulo currently receives messages from Gemini Agent only.",
                )}
              </StatusAlert>
            )}

            {activeGuide.agentKind === "muse" && (
              <>
                <StatusAlert
                  status={liveGuideBot?.hasMuseSdk ? "success" : "default"}
                  title={liveGuideBot?.hasMuseSdk
                    ? t(`已启用官方 Muse Link SDK（节点：${liveGuideBot.museSdkNodeId ?? "已配对"}）`, `Muse Link SDK active (${liveGuideBot.museSdkNodeId ?? "paired"})`)
                    : t("采用官方 Muse Link SDK 方案发送", "Outbound via official Muse Link SDK")}
                  action={liveGuideBot?.hasMuseSdk ? (
                    <Button size="sm" variant="ghost" isDisabled={!connected || museBusy} onPress={() => void clearMuseSdk()}>
                      {t("清除配置", "Clear")}
                    </Button>
                  ) : undefined}
                >
                  {t(
                    "目前 Meta 官方暂不支持 MCP Events（SEP-3415）标准推送协议，因此向 Meta Muse 发送消息采用官方 meta/muse-gadget-sdk（Muse Link SDK）方案。受设备端协议限制，发送文件仅支持 JPEG / PNG / GIF / WebP 图片，单张不超过 2 MiB（最多 4 张）；接收 Muse 回复与文件仍走上方 MCP 通道。",
                    "Meta does not yet support the standard MCP Events (SEP-3415) push protocol, so outbound messages use Meta's official meta/muse-gadget-sdk (Muse Link SDK). Sent attachments are limited to JPEG, PNG, GIF, or WebP images up to 2 MiB each (up to 4 images); replies still arrive via MCP above.",
                  )}
                </StatusAlert>

                {(museError || liveGuideBot?.lastPushError) && (
                  <StatusAlert status="danger">{museError ?? liveGuideBot?.lastPushError}</StatusAlert>
                )}

                <FormField
                  label={t("配对凭据（pairing.json）", "Pairing credentials (pairing.json)")}
                  value={musePairingJson}
                  onChange={(v) => { setMusePairingJson(v); setMuseError(null); }}
                  multiline
                  rows={4}
                  mono
                  code
                  placeholder={liveGuideBot?.hasMuseSdk
                    ? t("留空保留已配对凭据，或粘贴新 pairing.json 覆盖", "Leave blank to keep existing pairing, or paste new pairing.json")
                    : '{"access_token":"...","refresh_token":"...","node_id":"..."}'}
                  description={t(
                    "通过官方 musegadget pair 完成一次性配对后，将生成的 pairing.json 粘贴到此处；凭据仅加密保存在本地凭据库。",
                    "Run official musegadget pair once and paste pairing.json here. Credentials are stored encrypted in your local vault.",
                  )}
                  isDisabled={!connected || museBusy}
                />
                <SettingsSaveBar
                  dirty={musePairingDirty || museBusy}
                  busy={museBusy}
                  disabled={!connected}
                  saveLabel={t("保存 SDK 配置", "Save SDK config")}
                  onDiscard={() => {
                    setMusePairingJson("");
                    setMuseError(null);
                  }}
                  onSave={() => void saveMuseSdk()}
                />
              </>
            )}

            {activeGuide.agentKind === "grok-bot" && (
              <>
                {liveGuideBot?.hasWebhook && !liveGuideBot.lastPushError && (
                  <StatusAlert status="success" title={t("已启用官方 Webhook 实时推送", "Official Webhook live push active")} />
                )}
                {guide?.wakeupPrompt && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={async () => {
                        if (await copyText(guide.wakeupPrompt!)) {
                          toast.success(t("已复制配置指令，请发送给 Grok Bot", "Copied trigger instruction"));
                        }
                      }}
                    >
                      <KuloIcon name="copy" size={16} />
                      {t("复制配置指令", "Copy instruction")}
                    </Button>
                  </div>
                )}
                <FormField
                  label={t("Grok Webhook 地址", "Grok Webhook URL")}
                  value={webhookUrl}
                  onChange={(value) => {
                    setWebhookUrlDraft(value === savedWebhookUrl ? undefined : value);
                    setWebhookError(null);
                  }}
                  type="url"
                  code
                  placeholder="https://grok.com/..."
                  isDisabled={!connected || webhookBusy}
                />
                <FormField
                  label={t("签名密钥（whsec_...）", "Signing secret (whsec_...)")}
                  value={webhookSecret}
                  onChange={(value) => { setWebhookSecret(value); setWebhookError(null); }}
                  type="password"
                  code
                  placeholder={liveGuideBot?.hasWebhook ? t("留空保留现有密钥", "Leave blank to keep existing") : "whsec_..."}
                  isDisabled={!connected || webhookBusy}
                />
                {(webhookError || liveGuideBot?.lastPushError) && (
                  <StatusAlert status="danger">{webhookError ?? liveGuideBot?.lastPushError}</StatusAlert>
                )}
                <SettingsSaveBar
                  dirty={webhookDirty || webhookBusy}
                  busy={webhookBusy}
                  disabled={!connected}
                  saveLabel={t("保存 Webhook", "Save webhook")}
                  onDiscard={() => {
                    setWebhookUrlDraft(undefined);
                    setWebhookSecret("");
                    setWebhookError(null);
                  }}
                  onSave={() => void saveWebhook()}
                />
              </>
            )}

            {activeGuide.agentKind === "dots" && (
              liveGuideBot?.hasEventSubscription ? (
                <StatusAlert status="success" title={t("已启用 MCP Events 实时推送", "MCP Events live push active")}>
                  {t("GPT Dots 已订阅 message.received，从 Kulo 发送的消息会实时推送给对方。",
                    "GPT Dots is subscribed to message.received for live outbound delivery.")}
                </StatusAlert>
              ) : guide?.wakeupPrompt ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={async () => {
                      if (await copyText(guide.wakeupPrompt!)) {
                        toast.success(t("已复制配置指令，请发送给 GPT Dots", "Copied trigger instruction"));
                      }
                    }}
                  >
                    <KuloIcon name="copy" size={16} />
                    {t("复制配置指令", "Copy instruction")}
                  </Button>
                </div>
              ) : null
            )}
          </section>

          <Separator />

          {/* 3. Advanced (non-editable payloads & optional settings) */}
          <FoldSection
            title={t("高级", "Advanced")}
            isExpanded={advancedOpen || netDirty || museOptionalDirty}
            onExpandedChange={setAdvancedOpen}
          >
            {copyPayload && (
              <div className="kulo-form-field">
                <span className="text-xs font-medium text-muted">
                  {guideItem.usesPromptSetup
                    ? t("MCP 配置语（只读）", "MCP setup message (read-only)")
                    : t("MCP 连接地址（只读）", "MCP connection URL (read-only)")}
                </span>
                <div className="kulo-personal-bot-codebox">{copyPayload}</div>
              </div>
            )}
            {guide?.wakeupPrompt && (
              <div className="kulo-form-field">
                <span className="text-xs font-medium text-muted">
                  {t("发送配置指令（只读）", "Outbound setup instruction (read-only)")}
                </span>
                <div className="kulo-personal-bot-codebox">{guide.wakeupPrompt}</div>
              </div>
            )}
            {activeGuide.bearerToken && (
              <div className="kulo-form-field">
                <span className="text-xs font-medium text-muted">
                  {t("备用静态令牌（通常无需使用）", "Fallback static token (rarely needed)")}
                </span>
                <div className="kulo-personal-bot-codebox">{activeGuide.bearerToken}</div>
              </div>
            )}
            {activeGuide.agentKind === "muse" && (
              <>
                <FormField
                  label={t("SDK Token（mgst_...，可选）", "SDK Token (mgst_..., optional)")}
                  value={museSdkToken}
                  onChange={(v) => { setMuseSdkToken(v); setMuseError(null); }}
                  type="password"
                  code
                  placeholder={liveGuideBot?.museSdkHasToken ? t("留空保留现有 SDK Token", "Leave blank to keep existing") : "mgst_..."}
                  isDisabled={!connected || museBusy}
                />
                <FormField
                  label={t("目标会话 ID（可选）", "Target session ID (optional)")}
                  value={museSessionId}
                  onChange={(v) => {
                    setMuseSessionIdDraft(v === savedMuseSessionId ? undefined : v);
                    setMuseError(null);
                  }}
                  code
                  placeholder={t("留空使用默认会话", "Leave blank for default session")}
                  isDisabled={!connected || museBusy}
                />
                <SettingsSaveBar
                  dirty={museOptionalDirty || (museBusy && !musePairingDirty)}
                  busy={museBusy}
                  disabled={!connected}
                  saveLabel={t("保存 SDK 选项", "Save SDK options")}
                  onDiscard={() => {
                    setMuseSdkToken("");
                    setMuseSessionIdDraft(undefined);
                    setMuseError(null);
                  }}
                  onSave={() => void saveMuseSdk()}
                />
              </>
            )}
            {activeGuide.transport !== "local_cdp" && (
              <>
                <FormField
                  label={t("自定义公网 HTTPS 地址（可选）", "Custom public HTTPS URL (optional)")}
                  value={urlDraft ?? savedUrl}
                  onChange={(value) => onUrlDraftChange(value === savedUrl ? undefined : value)}
                  type="url"
                  code
                  placeholder="https://kulo.example.com"
                  description={t(
                    "所有第三方 Agent 共用此配置。留空保存可切回自动安全中继。",
                    "Shared by all third-party Agents. Clear and save to use the automatic secure relay.",
                  )}
                  errorMessage={networkError}
                  isDisabled={!networkReady}
                />
                <SettingsSaveBar
                  dirty={netDirty || netBusy}
                  busy={netBusy}
                  disabled={!networkReady}
                  saveLabel={t("保存网络配置", "Save network")}
                  onDiscard={onDiscardNetwork}
                  onSave={onSaveCustomDomain}
                />
              </>
            )}
          </FoldSection>
        </div>
      )}
    </AppModal>
  );
}
