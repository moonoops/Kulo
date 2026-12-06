import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Switch, Table, toast } from "@heroui/react";
import { TableStateContext, type Key } from "react-aria-components/Table";
import type { PushChannelTestResponse, PushChannelView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { isReadOnlyPushError, roNotice } from "./apns-push-section";
import { copyDeviceText } from "./device-clipboard";
import { formatPushTestMessage, PushChannelModal, pushChannelManagementError, pushChannelsApi } from "./push-channel-modal";
import { SettingsSection } from "./settings-layout";
import { actionBtn, bindMapRef, cellCls, focusLater, loadingRow, statusChip, TableCols } from "./settings-shared-utils";
import { useKeyedAction } from "../../lib/async-hooks";

type ChannelList = Awaited<ReturnType<typeof pushChannelsApi.list>>;
type RowAction = "update" | "test" | "delete";
const TYPES = { bark: "Bark", ntfy: "ntfy", webhook: "Webhook" } as const;
const ROW_ERRS: Record<RowAction, readonly [string, string]> = {
  update: ["更新通道失败。", "Could not update the channel."],
  test: ["发送测试通知失败。", "Could not send the test notification."],
  delete: ["删除通道失败。", "Could not delete the channel."],
};
const focusAfter = (getEl: () => HTMLElement | null | undefined) => focusLater(() => focusLater(() => getEl()?.isConnected && getEl()!.focus()));
const dropTest = (m: Record<string, PushChannelTestResponse>, id: string) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== id));

function channelStatus(ch: PushChannelView, test?: PushChannelTestResponse) {
  if (!ch.enabled) return [t("已停用", "Disabled"), "default"] as const;
  const failed = ch.lastErrorCode && (ch.lastSuccessAt === undefined || (ch.lastErrorAt !== undefined && ch.lastErrorAt >= ch.lastSuccessAt));
  if (test ? !test.ok : failed) return [t("异常", "Error"), "danger"] as const;
  return ch.ready ? [t("已启用", "Enabled"), "success"] as const : [t("待就绪", "Not ready"), "warning"] as const;
}
function ActionGroup({ cellId, children }: { cellId?: Key; children: ReactNode }) {
  const table = useContext(TableStateContext);
  const remember = () => { if (cellId != null) table?.selectionManager.setFocusedKey(cellId); };
  return <div className="kulo-settings-table-action-group" onFocusCapture={remember} onPointerDownCapture={remember}>{children}</div>;
}

export function PushChannelsSection() {
  useI18n();
  const [st, setSt] = useState<{
    list?: ChannelList | null; rev: number; editor?: PushChannelView | "new";
    del?: { ch: PushChannelView; open: boolean }; tests: Record<string, PushChannelTestResponse>;
    secret?: { id: string; name: string; value: string; inEditor: boolean };
  }>({ rev: 0, tests: {} });
  const { list, rev, editor, del, tests, secret } = st;
  const upd = (p: Partial<typeof st> | ((c: typeof st) => Partial<typeof st>)) =>
    setSt((c) => ({ ...c, ...(typeof p === "function" ? p(c) : p) }));
  const act = useKeyedAction();
  const addBtn = useRef<HTMLButtonElement>(null);
  const secretEl = useRef<HTMLElement>(null);
  const delBtns = useRef(new Map<string, HTMLButtonElement>());
  const focus = useRef<{ opener: HTMLElement | null; del?: string | null }>({ opener: null }).current;

  const onDenied = useCallback((cause: unknown): boolean => {
    if (!isReadOnlyPushError(cause)) return false;
    const owner = cause.code === "device_owner_control_required";
    upd((c) => ({
      list: owner ? null : c.list && { ...c.list, canManagePushCredentials: false },
      editor: undefined, secret: undefined, del: undefined,
    }));
    act.setError(undefined);
    focus.del = undefined;
    return true;
  }, [act.setError, focus]);

  useEffect(() => {
    const ctrl = new AbortController();
    pushChannelsApi.list(ctrl.signal).then((next) => {
      if (!ctrl.signal.aborted) upd((c) => ({ list: next, secret: next.canManagePushCredentials ? c.secret : undefined }));
    }, (cause) => {
      if (ctrl.signal.aborted) return;
      if (cause instanceof KuloApiError && cause.code === "device_owner_control_required" && onDenied(cause)) return;
      act.setError(t("无法读取外部通知通道。", "Could not load external notification channels."));
    });
    return () => ctrl.abort();
  }, [onDenied, rev, act.setError]);

  const putChannel = (ch: PushChannelView) => upd((c) => ({
    list: c.list && {
      ...c.list,
      channels: c.list.channels.some((i) => i.id === ch.id)
        ? c.list.channels.map((i) => (i.id === ch.id ? ch : i)) : [...c.list.channels, ch],
    },
    tests: dropTest(c.tests, ch.id),
  }));
  const retry = () => {
    act.setError(undefined);
    upd((c) => ({ list: undefined, tests: {}, rev: c.rev + 1 }));
  };
  const run = (ch: PushChannelView, action: RowAction, work: () => Promise<void>) => {
    if (!list?.canManagePushCredentials) return;
    if (action === "test") upd((c) => ({ tests: dropTest(c.tests, ch.id) }));
    void act.run(`${ch.id}:${action}`, work, {
      onError: (_m, cause) => {
        if (onDenied(cause)) return;
        const known = cause instanceof KuloApiError ? pushChannelManagementError(cause.code) : undefined;
        act.setError(known ?? t(...ROW_ERRS[action]));
      },
    });
  };
  const openEditor = (ch: PushChannelView | "new", trigger: Element) => {
    focus.opener = trigger instanceof HTMLElement ? trigger : null;
    act.setError(undefined);
    upd({ editor: ch });
  };
  const closeEditor = (showSecret = false) => {
    const focusSec = showSecret || Boolean(secret?.inEditor);
    upd((c) => ({ editor: undefined, secret: c.secret?.inEditor ? { ...c.secret, inEditor: false } : c.secret }));
    focusAfter(() => (focusSec ? secretEl.current : document.activeElement !== document.body ? null : focus.opener?.isConnected ? focus.opener : addBtn.current));
  };
  const saved = (ch: PushChannelView, value?: string) => {
    const show = ch.type === "webhook" && Boolean(value);
    putChannel(ch);
    upd((c) => ({
      secret: show && value ? { id: ch.id, name: ch.name, value, inEditor: false }
        : c.secret?.id === ch.id ? { ...c.secret, name: ch.name } : c.secret,
    }));
    closeEditor(show);
  };
  const dismissSecret = () => {
    const modal = secretEl.current?.closest<HTMLElement>('[role="dialog"]');
    upd({ secret: undefined });
    focusAfter(() => modal?.querySelector<HTMLElement>("input:not(:disabled)") ?? addBtn.current);
  };

  if (list === null) return null;
  const title = t("外部通知", "External notifications");
  if (!list) {
    return (
      <SettingsSection title={title}>
        {act.error ? <StatusAlert status="danger" action={actionBtn(t("重试", "Retry"), retry, { variant: "secondary" })}>{act.error}</StatusAlert>
          : loadingRow(t("正在读取外部通知通道…", "Loading external notification channels…"))}
      </SettingsSection>
    );
  }
  const canManage = list.canManagePushCredentials;
  const busy = Boolean(act.busy);
  const copySec = () => void copyDeviceText(secret!.value).then(
    () => toast.success(t("签名密钥已复制", "Signing secret copied")),
    () => toast.danger(t("复制失败，请选中密钥后复制。", "Could not copy. Select the signing secret and copy it.")),
  );
  const secretPanel = canManage && secret && (
    <section
      ref={secretEl} tabIndex={-1} role="region" className="kulo-list-surface flex flex-col gap-3 p-4"
      aria-label={t(`${secret.name} 的签名密钥`, `Signing secret for ${secret.name}`)}
    >
      <h3 className="kulo-item-title">{t(`${secret.name} 的签名密钥（仅显示一次）`, `Signing secret for ${secret.name} (shown once)`)}</h3>
      <code className="break-all">{secret.value}</code>
      <div className="flex flex-wrap gap-2">
        {actionBtn(t("复制", "Copy"), copySec, { variant: "secondary" })}
        {actionBtn(t("关闭", "Dismiss"), dismissSecret)}
      </div>
    </section>
  );
  const cols = [
    ["name", t("名称", "Name"), "primary", true], ["type", t("类型", "Type"), "meta"],
    ["status", t("状态", "Status"), "meta"], ["actions", t("操作", "Actions"), "actions"],
  ] as const;

  return (
    <SettingsSection
      title={title}
      action={canManage && <Button ref={addBtn} size="sm" variant="secondary" isDisabled={busy} onPress={(e) => openEditor("new", e.target)}>{t("添加", "Add")}</Button>}
    >
      {!list.vaultAvailable && (
        <StatusAlert status="warning" action={actionBtn(t("重试", "Retry"), retry, { variant: "secondary", isDisabled: busy })}>
          {t("凭据库不可用。请在主机上解锁后重试。", "The credential vault is unavailable. Unlock it on the host and retry.")}
        </StatusAlert>
      )}
      {!canManage && <p className="kulo-item-description">{roNotice("外部通知", "external notifications", "。")}</p>}
      <div className="overflow-x-auto scrollbar">
        <SettingsTable
          ariaLabel={t("外部通知通道", "External notification channels")}
          emptyState={<div className="kulo-table-empty-state">{t("尚未添加外部通知通道。", "No external notification channels added.")}</div>}
          columns={<TableCols cols={cols} />}
        >
          {list.channels.map((ch) => {
            const { id, name } = ch;
            const res = tests[id];
            const [stLabel, stColor] = channelStatus(ch, res);
            return (
              <Table.Row key={id} id={id} textValue={name}>
                <Table.Cell className={cellCls("primary")}>
                  <div className="kulo-settings-table-stack">
                    <strong className="kulo-item-title">{name}</strong>
                    <span className="kulo-item-description">{ch.endpointSummary}</span>
                    {res && <span role={res.ok ? "status" : "alert"} className="kulo-item-description">{formatPushTestMessage(res, false, "", " · ")}</span>}
                  </div>
                </Table.Cell>
                <Table.Cell className={cellCls("meta")}>{TYPES[ch.type]}</Table.Cell>
                <Table.Cell className={cellCls("meta")}>{statusChip(stLabel, stColor)}</Table.Cell>
                <Table.Cell focusMode={canManage ? "child" : "cell"} className={cellCls("actions")}>
                  {({ id: cellId }) => (canManage ? (
                    <ActionGroup cellId={cellId}>
                      <Switch
                        size="sm" aria-label={t(`启用 ${name}`, `Enable ${name}`)} isSelected={ch.enabled} isDisabled={busy}
                        onChange={(enabled) => run(ch, "update", async () => putChannel((await pushChannelsApi.update(id, { enabled })).channel))}
                      >
                        <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                      </Switch>
                      {actionBtn(t("测试", "Test"), () => run(ch, "test", () => pushChannelsApi.test(id).then((r) => upd((c) => ({ tests: { ...c.tests, [id]: r } })))), {
                        ariaLabel: t(`测试 ${name}`, `Test ${name}`), isDisabled: busy, isPending: act.busy === `${id}:test`,
                      })}
                      <Button size="sm" variant="ghost" aria-label={t(`编辑 ${name}`, `Edit ${name}`)} isDisabled={busy} onPress={(e) => openEditor(ch, e.target)}>
                        {t("编辑", "Edit")}
                      </Button>
                      {actionBtn(t("删除", "Delete"), () => {
                        act.setError(undefined);
                        upd({ del: { ch, open: true } });
                      }, { ariaLabel: t(`删除 ${name}`, `Delete ${name}`), isDisabled: busy, btnRef: bindMapRef(delBtns, id) })}
                    </ActionGroup>
                  ) : "—")}
                </Table.Cell>
              </Table.Row>
            );
          })}
        </SettingsTable>
      </div>
      {act.error && !del && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {!secret?.inEditor && secretPanel}
      {canManage && editor && (
        <PushChannelModal
          channel={editor === "new" ? undefined : editor} onClose={() => closeEditor()} onSaved={saved}
          onAccessDenied={onDenied} signingSecretPanel={secret?.inEditor && secretPanel}
          onSecretRotated={(ch, value) => {
            putChannel(ch);
            upd({ secret: { id: ch.id, name: ch.name, value, inEditor: true } });
            focusAfter(() => secretEl.current);
          }}
        />
      )}
      {canManage && del && (
        <ConfirmDialog
          open={del.open} title={t(`删除「${del.ch.name}」？`, `Delete “${del.ch.name}”?`)}
          description={act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
          confirmLabel={t("删除", "Delete")} isPending={act.busy?.endsWith(":delete")}
          onConfirm={() => run(del.ch, "delete", async () => {
            const { id } = del.ch;
            await pushChannelsApi.del(id);
            const idx = list.channels.findIndex((i) => i.id === id);
            focus.del = (list.channels[idx + 1] ?? list.channels[idx - 1])?.id ?? null;
            upd((c) => ({
              list: c.list && { ...c.list, channels: c.list.channels.filter((i) => i.id !== id) },
              secret: c.secret?.id === id ? undefined : c.secret, tests: dropTest(c.tests, id), del: c.del && { ...c.del, open: false },
            }));
          })}
          onCancel={() => {
            focus.del = del.ch.id;
            upd((c) => ({ del: c.del && { ...c.del, open: false } }));
            act.setError(undefined);
          }}
          onCloseComplete={() => {
            const id = focus.del;
            focus.del = undefined;
            upd({ del: undefined });
            if (id !== undefined) focusAfter(() => (id && delBtns.current.get(id)) || addBtn.current);
          }}
        />
      )}
    </SettingsSection>
  );
}
