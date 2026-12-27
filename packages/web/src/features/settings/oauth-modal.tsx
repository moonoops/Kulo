import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Chip, Input, Spinner, TextField } from "@heroui/react";
import type { OAuthSessionView } from "@kulo/protocol";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAsyncAction, useCopyText, usePolling } from "../../lib/async-hooks";
import { guardImeEnter } from "./device-api";
import { SUBSCRIPTION_PROVIDERS, normalizeClientOAuthOptionLabel, normalizeClientOAuthProgress, normalizeClientOAuthPromptLabel, suggestConnectionName } from "./settings-helpers";

const SUBSCRIPTION_OPTIONS = SUBSCRIPTION_PROVIDERS.map((s) => ({ value: s.id, label: s.label }));
const BOX = "rounded-2xl bg-surface-secondary p-4";

export function OAuthSubscriptionModal({
  open, initialProviderId, session, starting, externalError, subscriptions = [], reauthorizeName,
  onClearError, onStart, onUpdate, onResetSession, onCompleted, onRefresh, onClose,
}: {
  open: boolean; initialProviderId: string; session: OAuthSessionView | null;
  starting: boolean; externalError?: string; onClearError?: () => void;
  subscriptions?: readonly { providerId: string; name: string }[]; reauthorizeName?: string;
  onStart: (providerId: string, name: string) => Promise<void>; onUpdate: (next: OAuthSessionView) => void;
  onResetSession: () => void; onCompleted: () => void; onRefresh: () => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState(initialProviderId);
  const [customName, setCustomName] = useState<string | null>(null);
  const typeLabel = SUBSCRIPTION_PROVIDERS.find((p) => p.id === selectedId)?.label ?? selectedId;
  const names = subscriptions.filter((p) => p.providerId === selectedId).map((p) => p.name);
  const name = reauthorizeName ?? customName ?? suggestConnectionName(typeLabel, names);
  const duplicate = !reauthorizeName && names.some((n) => n.trim().toLowerCase() === name.trim().toLowerCase());
  const [promptInput, setPromptInput] = useState("");
  const [copyError, setCopyError] = useState<string | null>(null);
  const completedRef = useRef<string | null>(null);
  const cancelRequested = useRef<string | null>(null);
  const { copied, copy } = useCopyText(1800);

  const finish = useCallback((id: string) => {
    if (completedRef.current === id) return;
    completedRef.current = id;
    if (cancelRequested.current === id) onRefresh();
    else onCompleted();
  }, [onCompleted, onRefresh]);
  const cancelAction = useAsyncAction(async (id: string) => {
    // A poll may observe the saved login before the cancel response arrives.
    // Either way, closing discovery only refreshes the list.
    cancelRequested.current = id;
    const { session: next } = await kuloRest.cancelProviderOAuth(id);
    if (next.status === "completed") finish(id);
    onClose();
  }, { fallbackError: t("取消失败，请重试", "Could not cancel. Try again.") });
  const submitAction = useAsyncAction(
    async (value: string) => {
      if (!session) return;
      onUpdate((await kuloRest.respondProviderOAuth(session.sessionId, session.prompt?.id, value)).session);
      setPromptInput("");
    },
    { fallbackError: t("提交认证信息失败", "Failed to submit authentication details") },
  );
  const clearErrors = useCallback(() => {
    submitAction.clearError(); cancelAction.clearError(); setCopyError(null);
  }, [submitAction.clearError, cancelAction.clearError]);

  useEffect(() => { if (open) { setSelectedId(initialProviderId); setCustomName(null); clearErrors(); } }, [open, initialProviderId, clearErrors]);
  useEffect(() => { setPromptInput(""); clearErrors(); }, [session?.prompt?.id, session?.sessionId, clearErrors]);
  useEffect(() => {
    if (open && session?.status === "completed") finish(session.sessionId);
  }, [open, session?.sessionId, session?.status, finish]);

  usePolling(async () => {
    if (!session) return;
    try { onUpdate((await kuloRest.getProviderOAuth(session.sessionId)).session); } catch { /* transient poll error */ }
  }, 900, { enabled: open && session?.status === "pending", pauseWhenHidden: false });

  const handleCancel = () => {
    if (starting || cancelAction.busy) return;
    if (session?.status === "pending") void cancelAction.run(session.sessionId);
    else onClose();
  };
  const cancelFailed = session?.status === "pending" && Boolean(cancelAction.error);
  // Keep Cancel available to retry, but allow dismissal if the Hub is unreachable.
  const handleDismiss = () => {
    if (!cancelFailed) return handleCancel();
    onRefresh();
    onClose();
  };

  const providerLabel = session ? name.trim()
    : reauthorizeName ? t("重新授权", "Sign in again") : t("添加订阅接入", "Add subscription");
  const visibleError = (session?.status === "pending" && cancelAction.error) || submitAction.error || copyError || externalError;
  const isTerminalFailure = session?.status === "failed" || session?.status === "cancelled";
  const promptLabel = session?.prompt ? normalizeClientOAuthPromptLabel(session.prompt.message, session.prompt.type) : "";

  return (
    <AppModal
      open={open} onClose={handleDismiss} title={providerLabel}
      ariaLabel={session ? t(`${providerLabel} 授权登录`, `${providerLabel} sign-in`) : providerLabel}
      busy={starting || cancelAction.busy} dismissable={session?.status !== "pending" || cancelFailed}
      dialogClassName="w-full max-w-[520px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={!session ? (
        <>
          <Button variant="ghost" isDisabled={starting} onPress={onClose}>{t("取消", "Cancel")}</Button>
          <Button variant="primary" isPending={starting} isDisabled={starting || !name.trim() || duplicate}
            onPress={() => { setCustomName(name.trim()); void onStart(selectedId, name.trim()); }}>
            {starting ? t("连接中…", "Connecting…") : t("开始授权", "Sign in")}
          </Button>
        </>
      ) : (
        <>
          {isTerminalFailure && <Button size="sm" variant="secondary" isDisabled={cancelAction.busy} onPress={onResetSession}>{t("重试", "Retry")}</Button>}
          <Button variant="ghost" isPending={cancelAction.busy} onPress={handleCancel}>{session.status === "pending" ? t("取消", "Cancel") : t("关闭", "Close")}</Button>
        </>
      )}
    >
      {!session ? (
        <>
          <SelectField label={t("订阅类型", "Subscription type")} layout="form" variant="secondary" value={selectedId} options={SUBSCRIPTION_OPTIONS}
            isDisabled={starting || !!reauthorizeName} onChange={(val) => { setSelectedId(val); setCustomName(null); clearErrors(); onClearError?.(); }} />
          <FormField label={t("名称", "Name")} value={name} maxLength={80} isRequired isDisabled={starting || !!reauthorizeName}
            errorMessage={duplicate ? t("该名称已被使用", "This name is already in use") : undefined}
            onChange={(val) => { setCustomName(val); onClearError?.(); }} />
        </>
      ) : (
        <>
          {session.status === "pending" && !(session.prompt?.type === "select" && !session.progressMessage) && (
            <div className={`flex items-center gap-2.5 ${BOX} text-sm text-foreground`}><Spinner size="sm" /><span>{normalizeClientOAuthProgress(session.progressMessage)}</span></div>
          )}
          {session.status === "completed" && <StatusAlert status="success" title={t("授权登录成功", "Signed in successfully")} />}
          {isTerminalFailure && (
            <StatusAlert status="danger">
              {session.error || (session.status === "cancelled" ? t("已取消登录", "Sign-in canceled") : t("授权登录失败", "Sign-in failed"))}
            </StatusAlert>
          )}
          {session.authUrl && (
            <div className={`flex flex-wrap items-center gap-2 ${BOX}`}>
              <a href={session.authUrl} target="_blank" rel="noopener noreferrer"
                className="inline-flex h-(--kulo-control-height) items-center justify-center rounded-xl bg-accent px-4 text-sm font-medium text-accent-foreground no-underline transition-opacity hover:opacity-90">
                {t("打开授权页面", "Open sign-in page")}
              </a>
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-muted">{session.authUrl}</code>
            </div>
          )}
          {session.deviceCode && (
            <div className={`flex flex-col gap-2 ${BOX}`}>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xs text-muted">{t("设备码", "Device code")}</span>
                <Chip size="md" variant="soft" color="accent" className="font-mono text-lg font-semibold tracking-wider">{session.deviceCode.userCode}</Chip>
                <Button size="sm" variant="ghost" onPress={async () => {
                  setCopyError(null);
                  if (!(await copy(session.deviceCode!.userCode))) setCopyError(t("复制设备码失败", "Failed to copy device code"));
                }}>
                  <KuloIcon name={copied ? "check" : "copy"} size={14} />{copied ? t("已复制", "Copied") : t("复制", "Copy")}
                </Button>
              </div>
              {session.deviceCode.verificationUri && (
                <a href={session.deviceCode.verificationUri} target="_blank" rel="noopener noreferrer" className="break-all text-xs text-accent underline">{session.deviceCode.verificationUri}</a>
              )}
            </div>
          )}
          {session.infoMessages.length > 0 && (
            <div className={`flex flex-col gap-1 ${BOX} text-xs text-muted`}>{session.infoMessages.map((msg, i) => <div key={`${i}-${msg}`}>{msg}</div>)}</div>
          )}
          {session.prompt && session.status === "pending" && (
            <div className={`flex flex-col gap-2.5 ${BOX}`}>
              <span className="text-sm font-semibold text-foreground">{promptLabel}</span>
              {session.prompt.type === "select" && session.prompt.options ? (
                <div className="flex flex-col gap-1.5">
                  {session.prompt.options.map((opt) => (
                    <Button key={opt.id} size="sm" variant="secondary" className="justify-start" isDisabled={submitAction.busy}
                      onPress={() => void submitAction.run(opt.id)}>{normalizeClientOAuthOptionLabel(opt.id, opt.label)}</Button>
                  ))}
                </div>
              ) : (
                <form className="kulo-field-action-row" onKeyDown={guardImeEnter}
                  onSubmit={(e) => { e.preventDefault(); if (submitAction.busy || !promptInput.trim()) return; void submitAction.run(promptInput); }}>
                  <TextField variant="primary" className="kulo-context-field min-w-0 flex-1" fullWidth aria-label={promptLabel}
                    type={session.prompt.type === "secret" ? "password" : "text"} value={promptInput} onChange={setPromptInput}>
                    <Input className="kulo-field-action-input" placeholder={session.prompt.placeholder || ""} autoFocus />
                  </TextField>
                  <Button type="submit" size="sm" variant="primary" className="kulo-field-action-button" isPending={submitAction.busy} isDisabled={submitAction.busy || !promptInput.trim()}>
                    {submitAction.busy ? t("提交中…", "Submitting…") : t("提交", "Submit")}
                  </Button>
                </form>
              )}
            </div>
          )}
        </>
      )}
      {visibleError && <StatusAlert status="danger">{visibleError}</StatusAlert>}
    </AppModal>
  );
}
