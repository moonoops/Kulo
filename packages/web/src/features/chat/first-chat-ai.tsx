import { useLayoutEffect, useRef, useState } from "react";
import { Button, Popover, Spinner } from "@heroui/react";
import {
  canUseExternalChat, isKuloMainBrainKind, MAIN_BRAIN_SUPPORTED_KINDS,
  type ExternalAgentScanCandidate, type ExternalClientConnection, type KuloSettingsView,
} from "@kulo/protocol";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useAbortableResource } from "../../lib/async-hooks";
import { firstChatModelPatch } from "../settings/main-brain-provider-options";
import { distinctLabels } from "../settings/option-labels";

export interface FirstChatSetup {
  settings: KuloSettingsView | null;
  clientId: string;
  onSettingsUpdated: (settings: KuloSettingsView) => void;
  onOpenSettings: (page: "models" | "machines") => void;
}

type Candidate = ExternalAgentScanCandidate;
const supportsChat = (c: Candidate) => c.status === "supported" && isKuloMainBrainKind(c.kind);
const selectable = (c: Candidate) => c.online && c.installed && supportsChat(c) && c.authenticated !== false;
const candidateKey = (c: Candidate) => `${c.kind}:${c.envId}`;
const changed = () => t("应用或设置已变化，请重新检测。", "The app or settings changed. Scan again.");
const failed = () => t("连接失败，请重试。", "Connection failed. Try again.");

function matchingClient(c: Candidate, id: string, settings: KuloSettingsView): ExternalClientConnection | undefined {
  const client = settings.externalClients?.[id];
  if (!client || !canUseExternalChat(client) || client.id !== id || client.kind !== c.kind || client.envId !== c.envId ||
      (c.connectedClientId && c.connectedClientId !== id) || (c.version && c.version !== client.version) ||
      !client.verifiedAt || !Number.isFinite(client.verifiedAt) || client.verifiedAt <= 0) return undefined;
  return client;
}

function verifiedClient(c: Candidate, settings: KuloSettingsView) {
  if (!c.alreadyConnected || !c.connectedVerified || !c.connectedClientId || !c.version || c.authenticated !== true) return;
  const client = matchingClient(c, c.connectedClientId, settings);
  return client?.models.some((m) => m.id.trim()) ? client : undefined;
}

// The connection and the choice of a default are separate writes. Never send the user's draft in either.
async function chooseChatAI(c: Candidate, setup: FirstChatSetup, signal: AbortSignal) {
  const { settings, clientId } = setup;
  if (!settings) throw new Error(changed());
  const block = settings.blocks.model;
  if (!selectable(c) || !clientId || block.value.mainBrain || block.value.defaultModel.trim()) throw new Error(changed());
  let client = verifiedClient(c, settings);
  if (!client) {
    const result = await kuloRest.connectExternalAgent({
      clientId, kind: c.kind, envId: c.envId, commandId: generateClientId("chat-connect"), runTest: true,
    }, { signal });
    signal.throwIfAborted();
    if (result.kind !== c.kind || result.envId !== c.envId || !result.enabled || result.verificationLevel !== "roundtrip" ||
        (c.version && result.version && c.version !== result.version)) throw new Error(changed());
    client = matchingClient(c, result.clientId, result.settings);
    if (!client) throw new Error(changed());
    setup.onSettingsUpdated(result.settings);
    if (result.settings.blocks.model.revision !== block.revision) throw new Error(changed());
  }
  const patch = firstChatModelPatch(block.value, client);
  if (!patch) throw new Error(t("这个应用没有返回可用的聊天模型，请重试。", "No chat models were returned. Try again."));
  signal.throwIfAborted();
  const saved = await kuloRest.saveSettingsBlock("model", block.revision, patch, { signal });
  signal.throwIfAborted();
  const current = saved.settings.blocks.model.value.mainBrain;
  if (current?.clientId !== client.id || current.provider !== patch.mainBrain.provider || current.modelId !== patch.mainBrain.modelId) {
    throw new Error(changed());
  }
  setup.onSettingsUpdated(saved.settings);
}

function describeCandidate(c: Candidate, verified: boolean, device: string) {
  const status = !c.online ? t("离线", "Offline") : c.authenticated === true ? t("已登录", "Signed in")
    : c.authenticated === false ? t("请在原应用登录", "Sign in to the app") : t("已发现", "Detected");
  const capability = c.status !== "supported" ? t("暂不支持", "Unsupported")
    : !selectable(c) ? "" : verified ? t("可以对话", "Ready to chat") : t("需要验证", "Verification needed");
  return [device, status, capability].filter(Boolean).join(" · ");
}

interface PickerProps extends FirstChatSetup {
  connected: boolean; open: boolean; onOpenChange: (open: boolean) => void;
}

export const chooseAIButton = (onPress?: () => void) => (
  <Button size="sm" className="kulo-composer-configure shrink-0" onPress={onPress}>{t("选择 AI", "Choose AI")}</Button>
);

export function FirstChatAIButton(p: PickerProps) {
  useI18n();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<string>();
  const [failure, setFailure] = useState<{ key: string; message: string; login: boolean }>();
  const scan = useAbortableResource(async (signal) => {
    if (p.settings) return kuloRest.scanExternalAgents({ kinds: [...MAIN_BRAIN_SUPPORTED_KINDS] }, { signal });
    const settings = await kuloRest.getSettings(signal);
    signal.throwIfAborted();
    if (settings) p.onSettingsUpdated(settings);
    return null;
  }, [], {
    enabled: p.connected && !!p.settings, keepPreviousOnReload: false, onSuccess: () => setFailure(undefined),
  });
  const stop = () => {
    request.current?.abort();
    request.current = null;
  };
  useLayoutEffect(() => {
    if (!p.connected || !p.open) setBusy(undefined);
    return stop;
  }, [p.connected, p.open]);
  const changeOpen = (open: boolean) => {
    if (!open) {
      stop();
      setBusy(undefined);
      setFailure(undefined);
    }
    p.onOpenChange(open);
  };
  const select = async (c: Candidate) => {
    if (request.current || !p.open || !p.connected || !p.settings || scan.loading || !selectable(c)) return;
    const key = candidateKey(c);
    const ctrl = request.current = new AbortController();
    setBusy(key);
    setFailure(undefined);
    try {
      await chooseChatAI(c, p, ctrl.signal);
      if (!ctrl.signal.aborted) {
        request.current = null;
        changeOpen(false);
      }
    } catch (cause) {
      if (ctrl.signal.aborted) return;
      const login = cause instanceof KuloApiError && cause.code === "agent_not_authenticated";
      const message = login
        ? t("请在原应用登录后重试。", "Sign in to the app, then retry.") : formatRedactedError(cause, failed());
      setFailure({ key, message, login });
    } finally {
      if (request.current === ctrl) {
        request.current = null;
        setBusy(undefined);
      }
    }
  };
  const openSettings = (page: "models" | "machines") => {
    changeOpen(false);
    p.onOpenSettings(page);
  };
  const installed = (scan.data?.candidates ?? []).filter((c) => c.installed && isKuloMainBrainKind(c.kind))
    .sort((a, b) => Number(selectable(b)) - Number(selectable(a)));
  const devices = distinctLabels(scan.data?.devices ?? [], (d) => d.name, (d) => d.id);
  const single = installed.filter(selectable).length === 1;
  const noComputer = !scan.data?.devices.some((d) => d.online);
  const scanning = t("正在查找 AI 应用…", "Looking for AI apps…");
  const title = t("选择聊天 AI", "Choose a chat AI");
  return (
    <Popover isOpen={p.open} onOpenChange={changeOpen}>
      {chooseAIButton()}
      <Popover.Content placement="top end" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
        <Popover.Dialog className="flex min-w-0 flex-col gap-3">
          <Popover.Heading className="text-sm font-semibold text-foreground">{title}</Popover.Heading>
          {!p.connected ? <p role="status" className="kulo-item-description">{t("连接中枢后即可选择 AI。", "Reconnect to the Hub to choose an AI.")}</p>
            : !p.settings ? <p role="alert" className="kulo-item-description">{t("暂时无法读取聊天设置，请重试。", "Could not load chat settings. Try again.")}</p>
            : scan.error ? <p role="alert" className="break-words text-sm text-danger">{scan.error}</p>
            : scan.loading || !scan.data ? <div role="status" className="flex items-center gap-2 text-sm"><Spinner size="sm" />{scanning}</div>
            : !installed.length ? <p role="status" className="kulo-item-description">{noComputer
              ? t("没有在线的电脑。", "No computers are online.") : t("未发现可用的 Pi 或 Antigravity。", "No available Pi or Antigravity apps found.")}</p>
            : (
              <div className="kulo-list-surface scrollbar max-h-[40dvh] overflow-y-auto" role="group" aria-label={t("已发现的 AI 应用", "Detected AI apps")}>
                {installed.map((c) => {
                  const key = candidateKey(c), verified = Boolean(p.settings && verifiedClient(c, p.settings));
                  const device = devices.get(c.envId) || c.envName || c.envId;
                  const error = failure?.key === key ? failure : undefined;
                  const action = error ? t("重试", "Retry") : verified ? t("使用", "Use") : t("验证并使用", "Verify & use");
                  return (
                    <div className="kulo-settings-list-row" key={key}>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="kulo-item-title">{c.label || c.kind}</span>
                        <span className="kulo-item-description break-words">{error?.login ? device : describeCandidate(c, verified, device)}</span>
                        {error && <span role="alert" className="break-words text-xs text-danger">{error.message}</span>}
                      </div>
                      {selectable(c) && (
                        <Button size="sm" variant={single ? "primary" : "secondary"} className="shrink-0" isDisabled={(!!busy && busy !== key) || !p.clientId} isPending={busy === key}
                          aria-label={`${action} ${c.label || c.kind} · ${device}`} onPress={() => void select(c)}>{action}</Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          {p.connected && p.settings && !scan.loading && (scan.error || failure || (scan.data && !installed.some(selectable))) && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onPress={() => openSettings("machines")}>{t("连接电脑", "Connect a computer")}</Button>
              <Button size="sm" variant="secondary" onPress={() => openSettings("models")}>{t("使用 API 模型", "Use an API model")}</Button>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {p.connected && <Button size="sm" variant="ghost" isPending={scan.loading} isDisabled={!!busy} onPress={() => void scan.reload()}>
              {p.settings ? t("重新检测", "Scan again") : t("重试", "Retry")}
            </Button>}
            <Button size="sm" variant="tertiary" onPress={() => changeOpen(false)}>{t("取消", "Cancel")}</Button>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
