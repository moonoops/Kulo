import { useCallback, useEffect, useId, useState } from "react";
import { Button, CheckboxGroup, Label } from "@heroui/react";
import * as P from "@kulo/protocol";
import { z } from "zod";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, rest } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAbortSlot, useKeyedAction } from "../../lib/async-hooks";
import { previewOptions, vaultHandoverError } from "./apns-push-section";
import { guardImeEnter } from "./device-api";
import { CAT_LABELS } from "./push-channel-modal";
import { checkItem, modalFooter, onSubmitForm } from "./settings-shared-utils";

export type TelegramChannel = P.TelegramChannelView;
const base = "/api/push/channels/telegram";
const nr = { redirect: "error" as const };
const list = z.strictObject({ channels: z.array(P.TelegramChannelViewSchema), canManagePushCredentials: z.boolean(), vaultAvailable: z.boolean() });
const saved = z.strictObject({ channel: P.TelegramChannelViewSchema });
const binding = ({ id, updatedAt }: TelegramChannel) => ({ id, updatedAt });
const patch = async (changes: z.input<typeof P.TelegramPolicySchema>) =>
  saved.parse(await rest.patch(base, P.TelegramPolicySchema.parse(changes), nr)).channel;
const categories = P.ApnsPushCategorySchema.options;

export function useTelegramConnections(enabled: boolean) {
  const [channels, setChannels] = useState<TelegramChannel[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const { abort, runGuarded } = useAbortSlot();
  const refresh = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError("");
    await runGuarded(async signal => list.parse(await rest.get(base, { signal, ...nr })), data => {
      setChannels(data.channels);
      setCanManage(data.canManagePushCredentials);
      if (!data.vaultAvailable) setError(t("请在主机上解锁凭据库。", "Unlock the vault on the host."));
    }, () => {
      setCanManage(false);
      setError(t("无法读取 Telegram 连接。", "Could not load Telegram connections."));
    }, undefined, () => setLoading(false));
  }, [enabled, runGuarded]);
  useEffect(() => {
    if (enabled) void refresh();
    else { setLoading(false); setChannels([]); setCanManage(false); setError(""); }
    return abort;
  }, [enabled, refresh, abort]);
  const setShared = async (channel: TelegramChannel, allAgentsAvailable: boolean) => {
    if (!enabled || !canManage) throw new Error(t("无权修改连接。", "Connection is read-only."));
    const next = await patch({ ...binding(channel), allAgentsAvailable });
    setChannels(cur => cur.map(c => c.id === next.id ? next : c));
  };
  return { channels, canManage, loading, refresh, setShared, error };
}

function failure(cause: unknown) {
  if (cause instanceof KuloApiError) {
    const msg = vaultHandoverError(cause.code);
    if (msg) return msg;
    switch (cause.code) {
      case "telegram_rate_limited": return t("请稍候再发送验证码。", "Wait before requesting another code.");
      case "telegram_target_invalid": return t("请检查令牌和个人会话 ID，并在 Telegram 中启动 Bot。", "Check your token and private chat ID and start the bot in Telegram.");
      case "telegram_code_invalid": return t("验证码不正确。", "Incorrect code.");
      case "telegram_challenge_expired": return t("验证已失效，请重新发送验证码。", "Verification expired. Request a new code.");
      case "telegram_duplicate": return t("这个 Bot 和会话已绑定。", "This bot and chat are already linked.");
      case "telegram_changed": return t("连接已变更，请刷新后重试。", "Connection changed. Refresh before trying again.");
      case "telegram_transport_error": return t("无法确认 Telegram 响应，请检查网络和会话。", "No confirmation from Telegram. Check your network and chat.");
    }
    if (cause.status === 403) return t("请在主机或受信任的安全连接上操作。", "Use the host or a secure, trusted connection.");
  }
  return t("操作未确认，请检查连接状态。", "Unable to confirm. Check the connection status.");
}

export function TelegramConnectionModal({ channel, onClose, onSaved }: {
  channel?: TelegramChannel; onClose(): void; onSaved(): void;
}) {
  useI18n();
  const formId = useId();
  const [bindingMode, setBindingMode] = useState(!channel);
  const [challenge, setChallenge] = useState<z.infer<typeof P.TelegramChallengeSchema>>();
  const [botToken, setToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [code, setCode] = useState("");
  const [remark, setRemark] = useState(channel?.remark ?? "");
  const [shared, setShared] = useState(channel?.allAgentsAvailable ?? false);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [always, setAlways] = useState(channel?.triggerMode === "always_offline");
  const [preview, setPreview] = useState<P.ApnsContentPreviewMode | "inherit">(channel?.contentPreview ?? "inherit");
  const [cats, setCats] = useState<P.ApnsPushCategory[]>(channel?.categories ?? categories);
  const [accepted, setAccepted] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const act = useKeyedAction();
  const busy = Boolean(act.busy);
  const dirty = Boolean(botToken || chatId || challenge || code || remark !== (channel?.remark ?? "") || shared !== (channel?.allAgentsAvailable ?? false)
    || enabled !== (channel?.enabled ?? true) || always !== (channel?.triggerMode === "always_offline")
    || preview !== (channel?.contentPreview ?? "inherit") || cats.join() !== (channel?.categories ?? categories).join());
  const reset = () => { setChallenge(undefined); setCode(""); setAccepted(false); act.setError(undefined); };
  const run = (action: "submit" | "test" | "disconnect") => {
    setAccepted(false);
    void act.run(action, async () => {
      if (channel && action === "disconnect") {
        z.strictObject({ ok: z.literal(true) }).parse(await rest.del(base, binding(channel), nr));
      } else if (channel && action === "test") {
        const res = P.PushChannelTestResponseSchema.parse(await rest.post(base + "/test", binding(channel), nr));
        if (res.ok) setAccepted(true);
        else act.setError(res.code === "timeout" || res.code === "transport_error"
          ? t("试发结果未知，请查看 Telegram 会话。", "Result unknown. Check your Telegram chat.")
          : t("试发未获确认，请检查 Bot 和会话。", "Test not confirmed. Check the bot and chat."));
        return;
      } else if (!P.TelegramConfirmSchema.shape.remark.safeParse(remark).success) {
        return act.setError(t("请检查备注，不要填写令牌或链接。", "Check the note. Omit tokens and links."));
      } else if (bindingMode && !challenge) {
        const input = P.TelegramBeginSchema.safeParse({ botToken: botToken.trim(), chatId: chatId.trim(), replace: channel && binding(channel) });
        if (!input.success) return act.setError(t("请输入有效的 Bot 令牌和个人会话 ID。", "Enter a valid bot token and private chat ID."));
        const next = P.TelegramChallengeSchema.parse(await rest.post(base + "/begin", input.data, nr));
        setToken(""); setChatId(""); setChallenge(next);
        return;
      } else if (bindingMode && challenge) {
        const data = P.TelegramConfirmSchema.safeParse({ challengeId: challenge.challengeId, code: code.trim(), remark, allAgentsAvailable: shared });
        if (!data.success) return act.setError(t("请输入 6 位验证码。", "Enter the six-digit code."));
        saved.parse(await rest.post(base + "/confirm", data.data, nr));
      } else if (channel) {
        if (!cats.length) return act.setError(t("请至少选择一种通知类型。", "Choose at least one notification type."));
        await patch({ ...binding(channel), remark, enabled, allAgentsAvailable: shared, triggerMode: always ? "always_offline" : "fallback_when_no_apns",
          contentPreview: preview === "inherit" ? null : preview, categories: cats.length === categories.length ? null : cats });
      }
      if (act.mounted.current) onSaved();
    }, { onError: (_msg, cause) => act.setError(failure(cause)) });
  };
  const confirmLabel = bindingMode ? challenge ? t("确认绑定", "Confirm link") : t("发送验证码", "Send code") : t("保存", "Save");
  return <>
    <AppModal open title="Telegram" busy={busy} onClose={onClose} isDirty={dirty} confirmDiscardWhenDirty bodyClassName="kulo-form-stack scrollbar"
      footer={<>
        {channel && !bindingMode && <Button type="button" variant="secondary" isPending={act.busy === "test"} isDisabled={busy || !channel.ready}
          onPress={() => run("test")}>{t("试发通知", "Send test")}</Button>}
        {modalFooter({ formId, busy, onCancel: onClose, confirmLabel, pending: act.busy === "submit", confirmDisabled: busy || (!bindingMode && !dirty) })}
      </>}>
      <form id={formId} className="kulo-form-stack" autoComplete="off" noValidate onSubmit={onSubmitForm(() => run("submit"))} onKeyDown={guardImeEnter}>
        {bindingMode && !challenge ? <>
          <FormField label={t("Bot 令牌", "Bot token")} value={botToken} onChange={setToken} type="password" spellCheck={false} autoComplete="new-password" isDisabled={busy} isRequired />
          <FormField label={t("个人会话 ID", "Private chat ID")} value={chatId} onChange={setChatId} inputMode="numeric" isDisabled={busy} isRequired autoComplete="off"
            description={t("先在 Telegram 中启动 Bot，再填写你的数字用户 ID。", "Start the bot in Telegram, then enter your numeric user ID.")} />
        </> : <>
          <p className="kulo-item-title">{challenge?.accountLabel ?? channel?.accountLabel}</p>
          {challenge && <>
            <FormField label={t("Telegram 验证码", "Telegram verification code")} value={code} onChange={setCode} isRequired isDisabled={busy}
              autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
            <Button type="button" variant="ghost" isDisabled={busy} onPress={reset}>{t("重新验证", "Restart verification")}</Button>
          </>}
        </>}
        <FormField label={t("备注", "Note")} value={remark} onChange={setRemark} isDisabled={busy} maxLength={80} />
        <SwitchRow layout="form" label={t("所有Agent可用", "Available to all agents")} isSelected={shared} onChange={setShared} isDisabled={busy} />
        {channel && !bindingMode && <>
          <SwitchRow layout="form" label={t("接收通知", "Receive notifications")} isSelected={enabled} onChange={setEnabled} isDisabled={busy} />
          <FoldSection title={t("通知设置", "Notification settings")}>
            <SwitchRow layout="form" label={t("有原生推送时也发送", "Also send when native push is available")} isSelected={always} onChange={setAlways} isDisabled={busy} />
            <SelectField label={t("内容预览", "Content preview")} value={preview} options={[{ value: "inherit" as const, label: t("跟随全局", "Follow global") }, ...previewOptions()]} onChange={setPreview} isDisabled={busy} />
            <CheckboxGroup className="kulo-form-field" variant="secondary" value={cats} isDisabled={busy} onChange={v => setCats(categories.filter(c => v.includes(c)))}>
              <Label>{t("通知类型", "Notification types")}</Label>
              {categories.map(k => checkItem({ key: k, value: k, children: k === "reply_completed" ? t("回复或任务完成", "Reply or task ready") : t(...CAT_LABELS[k]) }))}
            </CheckboxGroup>
          </FoldSection>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" isDisabled={busy || dirty} onPress={() => { reset(); setBindingMode(true); setShared(false); }}>{t("重新绑定", "Relink")}</Button>
            <Button type="button" variant="danger-soft" isDisabled={busy} onPress={() => { act.setError(undefined); setDisconnect(true); }}>{t("断开连接", "Disconnect")}</Button>
          </div>
        </>}
        {accepted && <StatusAlert role="status" status="success">{t("Telegram 已接受试发，请查看个人会话。", "Telegram accepted the test. Check your private chat.")}</StatusAlert>}
        {act.error && !disconnect && <StatusAlert status="danger">{act.error}</StatusAlert>}
      </form>
    </AppModal>
    {channel && <ConfirmDialog open={disconnect} title={t("断开 Telegram 连接？", "Disconnect Telegram?")} isPending={busy}
      description={act.error || t("此会话将停止接收 Kulo 通知。", "This chat will stop receiving Kulo notifications.")}
      confirmLabel={t("断开", "Disconnect")} onConfirm={() => run("disconnect")} onCancel={() => { act.setError(undefined); setDisconnect(false); }} />}
  </>;
}
