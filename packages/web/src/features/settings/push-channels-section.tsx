import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Chip, Spinner, Switch, Table, toast } from "@heroui/react";
import { TableStateContext, type Key } from "react-aria-components/Table";
import type { PushChannelTestResponse, PushChannelView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { copyDeviceText } from "./device-clipboard";
import { PushChannelModal, pushChannelInputError, pushChannelManagementError } from "./push-channel-modal";
import { deletePushChannel, listPushChannels, testPushChannel, updatePushChannel } from "./push-channels-api";
import { SettingsSection } from "./settings-layout";

type ChannelList = Awaited<ReturnType<typeof listPushChannels>>;
type RowAction = "update" | "test" | "delete";
const typeLabels = { bark: "Bark", ntfy: "ntfy", webhook: "Webhook" } as const;

function channelStatus(channel: PushChannelView, test?: PushChannelTestResponse) {
  if (!channel.enabled) return { label: t("已停用", "Disabled"), color: "default" } as const;
  const lastDeliveryFailed = channel.lastErrorCode && (channel.lastSuccessAt === undefined
    || (channel.lastErrorAt !== undefined && channel.lastErrorAt >= channel.lastSuccessAt));
  if (test ? !test.ok : lastDeliveryFailed) return { label: t("异常", "Error"), color: "danger" } as const;
  if (!channel.ready) return { label: t("待就绪", "Not ready"), color: "warning" } as const;
  return { label: t("已启用", "Enabled"), color: "success" } as const;
}

function testMessage(result: PushChannelTestResponse) {
  if (result.ok) return t(`测试成功（HTTP ${result.status}）。`, `Test succeeded (HTTP ${result.status}).`);
  const detail = [result.code, result.status && `HTTP ${result.status}`].filter(Boolean).join(" · ");
  const failed = t(`测试失败（${detail}）。`, `Test failed (${detail}).`);
  return [failed, pushChannelInputError(result.code)].filter(Boolean).join(" ");
}

function ActionGroup({ cellId, children }: { cellId?: Key; children: ReactNode }) {
  const table = useContext(TableStateContext);
  // React Aria otherwise restores keyboard focus to the previously active row.
  const rememberCell = () => { if (cellId != null) table?.selectionManager.setFocusedKey(cellId); };
  return <div className="kulo-settings-table-action-group" onFocusCapture={rememberCell} onPointerDownCapture={rememberCell}>
    {children}
  </div>;
}

function focusAfterClose(target: () => HTMLElement | null | undefined) {
  // The overlay completes its own focus restoration on the next frame.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const element = target();
    if (element?.isConnected) element.focus();
  }));
}

export function PushChannelsSection() {
  useI18n();
  const [list, setList] = useState<ChannelList | null>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<PushChannelView | "new">();
  const [remove, setRemove] = useState<PushChannelView>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState<{ id: string; action: RowAction }>();
  const [tests, setTests] = useState(() => new Map<string, PushChannelTestResponse>());
  const [secret, setSecret] = useState<{ channelId: string; channelName: string; signingSecret: string; inEditor: boolean }>();
  const inFlight = useRef(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const editorOpener = useRef<HTMLElement | null>(null);
  const secretRegion = useRef<HTMLElement>(null);
  const deleteButtons = useRef(new Map<string, HTMLButtonElement>());
  const deleteFocus = useRef<string | null | undefined>(undefined);

  const handleAccessDenied = useCallback((cause: unknown): boolean => {
    if (!(cause instanceof KuloApiError) || cause.status !== 403) return false;
    const ownerDenied = cause.code === "device_owner_control_required";
    if (!ownerDenied && cause.code !== "apns_secure_transport_required") return false;
    setList(current => ownerDenied ? null : current && { ...current, canManagePushCredentials: false });
    setEditor(undefined);
    setSecret(undefined);
    setRemove(undefined);
    setConfirmOpen(false);
    setError("");
    deleteFocus.current = undefined;
    return true;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listPushChannels(controller.signal).then(next => {
      if (controller.signal.aborted) return;
      if (!next.canManagePushCredentials) setSecret(undefined);
      setList(next);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && cause.code === "device_owner_control_required" && handleAccessDenied(cause)) return;
      setError(t("无法读取外部通知通道。", "Could not load external notification channels."));
    });
    return () => controller.abort();
  }, [handleAccessDenied, revision]);

  function retry() {
    setError("");
    setList(undefined);
    setTests(new Map());
    setRevision(current => current + 1);
  }

  function forgetTest(id: string) {
    setTests(current => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }

  function putChannel(channel: PushChannelView) {
    setList(current => {
      if (!current) return current;
      const exists = current.channels.some(item => item.id === channel.id);
      return { ...current, channels: exists
        ? current.channels.map(item => item.id === channel.id ? channel : item)
        : [...current.channels, channel] };
    });
    forgetTest(channel.id);
  }

  async function run(channel: PushChannelView, action: RowAction, operation: () => Promise<void>) {
    if (!list?.canManagePushCredentials || inFlight.current) return;
    inFlight.current = true;
    setPending({ id: channel.id, action });
    setError("");
    if (action === "test") forgetTest(channel.id);
    try {
      await operation();
    } catch (cause) {
      if (!handleAccessDenied(cause)) {
        const failure = {
          update: t("更新通道失败。", "Could not update the channel."),
          test: t("发送测试通知失败。", "Could not send the test notification."),
          delete: t("删除通道失败。", "Could not delete the channel."),
        };
        const message = cause instanceof KuloApiError ? pushChannelManagementError(cause.code) : undefined;
        setError(message ?? failure[action]);
      }
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  function openEditor(channel: PushChannelView | "new", trigger: Element) {
    editorOpener.current = trigger instanceof HTMLElement ? trigger : null;
    setError("");
    setEditor(channel);
  }

  function closeEditor(showSecret = false) {
    const focusSecret = showSecret || !!secret?.inEditor;
    if (secret?.inEditor) setSecret(current => current?.inEditor ? { ...current, inEditor: false } : current);
    setEditor(undefined);
    focusAfterClose(() => {
      if (focusSecret) return secretRegion.current;
      if (document.activeElement !== document.body) return null;
      return editorOpener.current?.isConnected ? editorOpener.current : addButton.current;
    });
  }

  function saved(channel: PushChannelView, signingSecret?: string) {
    putChannel(channel);
    const showSecret = channel.type === "webhook" && !!signingSecret;
    if (showSecret) setSecret({ channelId: channel.id, channelName: channel.name, signingSecret, inEditor: false });
    else setSecret(current => current?.channelId === channel.id ? { ...current, channelName: channel.name } : current);
    closeEditor(showSecret);
  }

  function confirmDelete() {
    if (!remove || !list) return;
    const { id } = remove;
    void run(remove, "delete", async () => {
      await deletePushChannel(id);
      const index = list.channels.findIndex(item => item.id === id);
      deleteFocus.current = (list.channels[index + 1] ?? list.channels[index - 1])?.id ?? null;
      setList(current => current && { ...current, channels: current.channels.filter(item => item.id !== id) });
      setSecret(current => current?.channelId === id ? undefined : current);
      forgetTest(id);
      setConfirmOpen(false);
    });
  }

  async function copySecret() {
    if (!secret) return;
    try {
      await copyDeviceText(secret.signingSecret);
      toast.success(t("签名密钥已复制", "Signing secret copied"));
    } catch {
      toast.danger(t("复制失败，请选中密钥后复制。", "Could not copy. Select the signing secret and copy it."));
    }
  }

  if (list === null) return null;
  const title = t("外部通知", "External notifications");
  if (!list) return <SettingsSection title={title}>
    {error ? <Alert role="alert" status="danger"><Alert.Indicator /><Alert.Content>{error}</Alert.Content>
      <Button size="sm" variant="secondary" onPress={retry}>{t("重试", "Retry")}</Button></Alert>
      : <div role="status" className="flex items-center gap-2"><Spinner size="sm" />{t("正在读取外部通知通道…", "Loading external notification channels…")}</div>}
  </SettingsSection>;

  const canManage = list.canManagePushCredentials;
  const secretPanel = canManage && secret && <section ref={secretRegion} tabIndex={-1} role="region" className="kulo-list-surface p-4 flex flex-col gap-3"
    aria-label={t(`${secret.channelName} 的签名密钥`, `Signing secret for ${secret.channelName}`)}>
    <h3 className="kulo-item-title">{t(`${secret.channelName} 的签名密钥（仅显示一次）`, `Signing secret for ${secret.channelName} (shown once)`)}</h3>
    <code className="break-all">{secret.signingSecret}</code>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="secondary" onPress={() => void copySecret()}>{t("复制", "Copy")}</Button>
      <Button size="sm" variant="ghost" onPress={() => {
        const modal = secretRegion.current?.closest<HTMLElement>('[role="dialog"]');
        setSecret(undefined);
        focusAfterClose(() => modal?.querySelector<HTMLElement>('input:not(:disabled)') ?? addButton.current);
      }}>{t("关闭", "Dismiss")}</Button>
    </div>
  </section>;
  return <SettingsSection title={title} action={canManage && <Button ref={addButton} size="sm" variant="secondary"
    isDisabled={!!pending} onPress={event => openEditor("new", event.target)}>{t("添加", "Add")}</Button>}>
    {!list.vaultAvailable && <Alert role="alert" status="warning"><Alert.Indicator /><Alert.Content>
      {t("凭据库不可用。请在主机上解锁后重试。", "The credential vault is unavailable. Unlock it on the host and retry.")}
    </Alert.Content><Button size="sm" variant="secondary" isDisabled={!!pending} onPress={retry}>{t("重试", "Retry")}</Button></Alert>}
    {!canManage && <p className="kulo-item-description">{t("当前连接为只读。请在主机上或通过安全的 HTTPS 连接管理外部通知。",
      "This connection is read-only. Manage external notifications on the host or over a secure HTTPS connection.")}</p>}
    <div className="overflow-x-auto scrollbar">
      <Table variant="secondary" className="kulo-settings-table">
        <Table.ScrollContainer className="kulo-settings-table-scroll scrollbar">
          <Table.Content aria-label={t("外部通知通道", "External notification channels")} selectionMode="none" keyboardNavigationBehavior="tab" className="kulo-settings-table-content">
            <Table.Header>
              <Table.Column id="name" isRowHeader className="kulo-settings-table-column kulo-settings-table-primary">{t("名称", "Name")}</Table.Column>
              <Table.Column id="type" className="kulo-settings-table-column kulo-settings-table-meta">{t("类型", "Type")}</Table.Column>
              <Table.Column id="status" className="kulo-settings-table-column kulo-settings-table-meta">{t("状态", "Status")}</Table.Column>
              <Table.Column id="actions" className="kulo-settings-table-column kulo-settings-table-actions">{t("操作", "Actions")}</Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <div className="kulo-table-empty-state">{t("尚未添加外部通知通道。", "No external notification channels added.")}</div>}>
              {list.channels.map(channel => {
                const result = tests.get(channel.id);
                const status = channelStatus(channel, result);
                return <Table.Row key={channel.id} id={channel.id} textValue={channel.name}>
                  <Table.Cell className="kulo-settings-table-cell kulo-settings-table-primary">
                    <div className="kulo-settings-table-stack">
                      <strong className="kulo-item-title">{channel.name}</strong>
                      <span className="kulo-item-description">{channel.endpointSummary}</span>
                      {result && <span role={result.ok ? "status" : "alert"} className="kulo-item-description">{testMessage(result)}</span>}
                    </div>
                  </Table.Cell>
                  <Table.Cell className="kulo-settings-table-cell kulo-settings-table-meta">{typeLabels[channel.type]}</Table.Cell>
                  <Table.Cell className="kulo-settings-table-cell kulo-settings-table-meta">
                    <Chip size="sm" variant="soft" color={status.color}><Chip.Label>{status.label}</Chip.Label></Chip>
                  </Table.Cell>
                  <Table.Cell focusMode={canManage ? "child" : "cell"} className="kulo-settings-table-cell kulo-settings-table-actions">
                    {({ id }) => canManage ? <ActionGroup cellId={id}>
                      <Switch size="sm" aria-label={t(`启用 ${channel.name}`, `Enable ${channel.name}`)} isSelected={channel.enabled} isDisabled={!!pending}
                        onChange={enabled => void run(channel, "update", async () => putChannel((await updatePushChannel(channel.id, { enabled })).channel))}>
                        <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                      </Switch>
                      <Button size="sm" variant="ghost" aria-label={t(`测试 ${channel.name}`, `Test ${channel.name}`)}
                        isDisabled={!!pending} isPending={pending?.id === channel.id && pending.action === "test"} onPress={() => void run(channel, "test", async () => {
                          const tested = await testPushChannel(channel.id);
                          setTests(current => new Map(current).set(channel.id, tested));
                        })}>{t("测试", "Test")}</Button>
                      <Button size="sm" variant="ghost" aria-label={t(`编辑 ${channel.name}`, `Edit ${channel.name}`)}
                        isDisabled={!!pending} onPress={event => openEditor(channel, event.target)}>{t("编辑", "Edit")}</Button>
                      <Button size="sm" variant="ghost" aria-label={t(`删除 ${channel.name}`, `Delete ${channel.name}`)}
                        ref={button => { if (button) deleteButtons.current.set(channel.id, button); else deleteButtons.current.delete(channel.id); }}
                        isDisabled={!!pending} onPress={() => { setError(""); setRemove(channel); setConfirmOpen(true); }}>{t("删除", "Delete")}</Button>
                    </ActionGroup> : "—"}
                  </Table.Cell>
                </Table.Row>;
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
    </div>
    {error && !remove && <Alert role="alert" status="danger"><Alert.Indicator /><Alert.Content>{error}</Alert.Content></Alert>}
    {!secret?.inEditor && secretPanel}
    {canManage && editor && <PushChannelModal channel={editor === "new" ? undefined : editor} onClose={() => closeEditor()} onSaved={saved}
      onAccessDenied={handleAccessDenied} signingSecretPanel={secret?.inEditor && secretPanel} onSecretRotated={(channel, signingSecret) => {
        putChannel(channel);
        setSecret({ channelId: channel.id, channelName: channel.name, signingSecret, inEditor: true });
        focusAfterClose(() => secretRegion.current);
      }} />}
    {canManage && remove && <ConfirmDialog open={confirmOpen} title={t(`删除「${remove.name}」？`, `Delete “${remove.name}”?`)}
      description={error && <Alert role="alert" status="danger"><Alert.Indicator /><Alert.Content>{error}</Alert.Content></Alert>}
      confirmLabel={t("删除", "Delete")} isPending={pending?.action === "delete"}
      onConfirm={confirmDelete} onCancel={() => { deleteFocus.current = remove.id; setConfirmOpen(false); setError(""); }}
      onCloseComplete={() => {
        const id = deleteFocus.current;
        deleteFocus.current = undefined;
        setRemove(undefined);
        if (id !== undefined) focusAfterClose(() => (id && deleteButtons.current.get(id)) || addButton.current);
      }} />}
  </SettingsSection>;
}
