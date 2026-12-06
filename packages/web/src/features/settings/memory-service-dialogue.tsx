import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, Input, Label, Spinner, TextField } from "@heroui/react";
import {
  redactSecrets, type KuloSettingsView, type MemoryServiceJob as Job, type MemoryServiceOperation as Op,
  type MemoryServicePrepareRequest, type MemoryServiceSecretInput as SecretIn,
  type MemoryServiceSnapshot as Snap, type ProviderCatalogItem,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useAsyncAction, usePolling } from "../../lib/async-hooks";
import { safeSetupInputError } from "./capability-setup-inputs";
import { MemoryModelFields } from "./memory-model-fields";
import {
  fetchMemoryProviders, isMemoryDialogueOperation, memoryEvents, publishMemoryService,
  requestMemoryConnectionFocus, takeMemoryServiceIntent, type MemoryDialogueOperation,
} from "./memory-service-events";
import { buildMemoryModelsPayload, initialMemoryModelsDraft, kuloMemoryConnections, type MemoryModelsDraft } from "./memory-service-models";
import { actionBtn, checkItem, onSubmitForm, statusChip, useMountedRef } from "./settings-shared-utils";

const CARD_CLS = "min-w-0 shrink-0 gap-3 rounded-2xl p-3";
const ACTIVE = new Set<Job["status"]>(["awaiting-input", "awaiting-confirmation", "running", "failed"]);
const AWAIT = new Set<Job["status"]>(["awaiting-input", "awaiting-confirmation"]);
const SECRETS = new Set<SecretIn["field"]>(["modelApiKey", "embeddingsApiKey", "rerankerApiKey"]);
const guard = (bad: boolean, zh: string, en: string) => { if (bad) throw new Error(t(zh, en)); };
const fmtErr = (c: unknown, zh: string, en: string) => formatRedactedError(c, t(zh, en));
const opLabel = (op: Op) => ({
  deploy: t("在本机部署 Hindsight", "Deploy Hindsight locally"), configure: t("配置记忆服务", "Configure memory service"),
  connect: t("连接已有 Hindsight", "Connect existing Hindsight"), disconnect: t("断开记忆连接", "Disconnect memory"),
  uninstall: t("卸载本机记忆服务", "Uninstall local memory service"), check: t("检测记忆连接", "Check memory connection"),
})[op];
const statusLabel = (s: Job["status"]) => ({
  "awaiting-input": t("待填写凭据", "Credentials required"), "awaiting-confirmation": t("待确认", "Awaiting confirmation"),
  running: t("处理中", "Processing"), succeeded: t("已完成", "Completed"), failed: t("未完成", "Incomplete"), rejected: t("已取消", "Cancelled"),
})[s];

export interface MemoryServiceDraft extends MemoryModelsDraft { operation: MemoryDialogueOperation; deleteData: boolean }
export const initialMemoryServiceDraft = (
  operation: MemoryDialogueOperation, snap: Snap, settings?: KuloSettingsView, providers?: ProviderCatalogItem[],
): MemoryServiceDraft => ({ operation, ...initialMemoryModelsDraft(snap, settings, providers), deleteData: false });
export const createMemoryServiceRequest = (
  d: MemoryServiceDraft, clientId: string, expectedRevision: number, commandId = generateClientId("memory"),
): MemoryServicePrepareRequest => ({
  commandId, clientId, expectedRevision, operation: d.operation,
  ...(d.operation === "deploy" || d.operation === "configure" ? buildMemoryModelsPayload(d) : {}),
  ...(d.operation === "uninstall" ? { deleteData: d.deleteData } : {}),
});
export async function decideMemoryServiceJob(job: Job, clientId: string, decision: "confirm" | "reject") {
  guard(job.clientId !== clientId, "请在发起操作的窗口继续。", "Continue in the window where you started this operation.");
  guard(decision === "confirm" && job.status !== "awaiting-confirmation" && job.status !== "failed",
    "该操作尚未就绪，或已经处理。", "This operation is not ready or has already been handled.");
  guard(decision === "reject" && !AWAIT.has(job.status) && job.status !== "failed", "该操作已经处理。", "This operation has already been handled.");
  return kuloRest.decideMemoryService(job.id, { clientId, decision });
}
export function visibleMemoryDialogueJobs(jobs: readonly Job[], clientId: string, sessionIds?: ReadonlySet<string>) {
  const own = jobs.filter((j) => j.clientId === clientId && j.status !== "rejected");
  const active = own.filter((j) => ACTIVE.has(j.status));
  if (active.length) return active.slice(-2);
  if (!sessionIds?.size) return [];
  const done = own.filter((j) => j.status === "succeeded" && isMemoryDialogueOperation(j.operation) && sessionIds.has(j.id));
  return done.length ? [done[done.length - 1]!] : [];
}
export async function submitMemoryServiceSecret(input: SecretIn, clientId: string, secret: string) {
  guard(input.clientId !== clientId, "请在发起配置的窗口填写凭据。", "Enter credentials in the window where you started setup.");
  guard(input.status !== "pending" || input.expiresAt <= Date.now(), "凭据输入已失效，请重新发起配置。", "Credential input expired. Start setup again.");
  guard(!secret.trim(), "请输入密钥。", "Enter an API key.");
  return kuloRest.submitMemoryServiceInput(input.id, { clientId, secret });
}

function MemorySecretField({ input, clientId, connected, onChanged }: {
  input: SecretIn; clientId: string; connected: boolean; onChanged: (s: Snap) => void;
}) {
  useI18n();
  const [st, setSt] = useState({ secret: "", expired: input.expiresAt <= Date.now() });
  const act = useAsyncAction(async (val: string) => {
    try { onChanged(await submitMemoryServiceSecret(input, clientId, val)); }
    catch (c) { throw new Error(safeSetupInputError(c, val)); }
    finally { setSt((s) => ({ ...s, secret: "" })); }
  });
  useEffect(() => {
    const rem = input.expiresAt - Date.now();
    if (rem <= 0) return setSt({ secret: "", expired: true });
    const timer = setTimeout(() => setSt({ secret: "", expired: true }), Math.min(rem, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [input.expiresAt]);
  useEffect(() => { if (!connected) setSt((s) => ({ ...s, secret: "" })); }, [connected]);
  const locked = !connected || act.busy || st.expired;
  return (
    <form className="kulo-form-stack" onSubmit={onSubmitForm(() => { if (connected && !st.expired) void act.run(st.secret); })}>
      <TextField
        variant="primary" className="kulo-form-field" type="password" name={input.field} value={st.secret}
        onChange={(secret) => setSt((s) => ({ ...s, secret }))} isRequired isDisabled={locked} fullWidth
      >
        <Label>{input.label}</Label>
        <Input
          autoComplete="new-password" spellCheck={false} placeholder={t("输入密钥", "Enter API key")}
          onKeyDown={(e) => { if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault(); }}
        />
      </TextField>
      {act.error && <p role="alert" className="break-words text-xs text-danger">{act.error}</p>}
      {st.expired && <p role="status" className="text-xs text-warning">{t("输入已过期，请重新配置", "Input expired. Start setup again.")}</p>}
      <Button type="submit" size="sm" variant="secondary" className="self-end" isPending={act.busy} isDisabled={locked || !st.secret.trim()}>
        {t("保存密钥", "Save API key")}
      </Button>
    </form>
  );
}

export function MemoryServiceJobCard({ job, inputs, clientId, connected, onChanged }: {
  job: Job; inputs: SecretIn[]; clientId: string; connected: boolean; onChanged: (s: Snap) => void;
}) {
  useI18n();
  const [confirmUn, setConfirmUn] = useState(false);
  const { id, title, status, operation: op, deviceName, stage, probe, error: jobErr, deleteData } = job;
  const own = job.clientId === clientId;
  const decide = useAsyncAction(async (d: "confirm" | "reject") => {
    if (!connected || !own) return;
    onChanged(await decideMemoryServiceJob(job, clientId, d));
    setConfirmUn(false);
  }, { fallbackError: t("操作未完成，请重试。", "The operation did not finish. Try again.") });
  const locked = !connected || decide.busy;
  const runDecide = (d: "confirm" | "reject") => () => void decide.run(d);

  if (!isMemoryDialogueOperation(op)) {
    return (
      <Card variant="secondary" className={CARD_CLS} aria-label={t("原连接操作", "Previous connection operation")}>
        <Card.Header><Card.Title className="text-sm">{t("连接配置", "Connection settings")}</Card.Title></Card.Header>
        <Card.Content className="text-xs">{t("请在左侧编辑并保存连接。", "Edit and save the connection on the left.")}</Card.Content>
        <Card.Footer className="flex-wrap justify-end gap-2">
          {own && AWAIT.has(status) && (
            <Button size="sm" variant="tertiary" isDisabled={locked} onPress={runDecide("reject")}>{t("取消原操作", "Cancel previous operation")}</Button>
          )}
          {actionBtn(t("编辑连接", "Edit connection"), requestMemoryConnectionFocus, { variant: "secondary" })}
        </Card.Footer>
      </Card>
    );
  }
  const changes = job.changes.filter((c) => c.trim() !== deviceName.trim());
  const pendingIn = status === "awaiting-input" && own
    ? inputs.filter((i) => i.jobId === id && SECRETS.has(i.field) && i.clientId === clientId && i.status === "pending") : [];
  const confirmText = op === "deploy" ? t("确认部署", "Confirm deployment") : op === "uninstall" ? t("卸载…", "Uninstall…") : t("确认", "Confirm");
  const probeMsg = probe?.healthy
    ? (probe.isolationVerified ? t("连接与隔离检查通过", "Connection and isolation verified") : t("主脑私库连接正常", "Private memory bank connected"))
    : t("连接检查未通过", "Connection check failed");
  return (
    <Card variant="secondary" className={CARD_CLS} aria-label={title}>
      <Card.Header className="gap-2">
        <div className="flex items-start justify-between gap-2">
          <Card.Title className="text-sm font-medium">{title}</Card.Title>
          {statusChip(statusLabel(status), undefined, "shrink-0 text-xs")}
        </div>
        <Card.Description className="text-xs">{deviceName}</Card.Description>
      </Card.Header>
      <Card.Content className="flex min-w-0 flex-col gap-3 text-xs">
        {changes.length > 0 && <div className="space-y-1 break-words">{changes.map((c, i) => <p key={i}>{c}</p>)}</div>}
        {status === "running" && (
          <div className="flex items-center gap-2" role="status">
            <Spinner size="sm" aria-label={t("记忆服务处理中", "Memory service is processing")} /><span>{stage}</span>
          </div>
        )}
        {status === "succeeded" && <p role="status">{stage}</p>}
        {pendingIn.map((i) => <MemorySecretField key={i.id} input={i} clientId={clientId} connected={connected} onChanged={onChanged} />)}
        {probe && <p className={probe.healthy ? "text-success" : "text-danger"}>{probeMsg}</p>}
        {(decide.error || jobErr) && <p role="alert" className="break-words text-danger">{decide.error ?? redactSecrets(jobErr!)}</p>}
      </Card.Content>
      <Card.Footer className="flex-wrap justify-end gap-2">
        {own ? (
          <>
            {(AWAIT.has(status) || status === "failed") && (
              <Button size="sm" variant="tertiary" isDisabled={locked} onPress={runDecide("reject")}>
                {status === "failed" ? t("关闭", "Dismiss") : t("取消", "Cancel")}
              </Button>
            )}
            {status === "awaiting-confirmation" && (
              <Button
                size="sm" variant={op === "uninstall" ? "danger" : "primary"} isPending={decide.busy} isDisabled={locked}
                onPress={() => (op === "uninstall" ? setConfirmUn(true) : void decide.run("confirm"))}
              >{confirmText}</Button>
            )}
            {status === "failed" && actionBtn(t("重试", "Retry"), runDecide("confirm"), { variant: "secondary", isPending: decide.busy, isDisabled: locked })}
          </>
        ) : AWAIT.has(status) && <span className="text-xs text-muted">{t("等待原窗口确认", "Awaiting confirmation in the original window")}</span>}
      </Card.Footer>
      <ConfirmDialog
        open={confirmUn} isPending={decide.busy} title={t("卸载本机 Hindsight？", "Uninstall local Hindsight?")}
        description={
          <div className="space-y-2">
            <p>{deviceName}</p>
            <p>{deleteData ? t("同时永久删除记忆数据", "Also permanently delete memory data") : t("保留记忆数据", "Keep memory data")}</p>
            {decide.error && <p role="alert" className="text-danger">{decide.error}</p>}
          </div>
        }
        confirmLabel={deleteData ? t("卸载并删除数据", "Uninstall and delete data") : t("卸载并保留数据", "Uninstall and keep data")}
        onCancel={() => setConfirmUn(false)} onConfirm={runDecide("confirm")}
      />
    </Card>
  );
}

export function MemoryServiceForm({ draft, snapshot, settings, providers, busy, error, onChange, onCancel, onSubmit }: {
  draft: MemoryServiceDraft; snapshot: Snap; settings: KuloSettingsView; providers?: ProviderCatalogItem[];
  busy: boolean; error?: string; onChange: (d: MemoryServiceDraft) => void; onCancel: () => void; onSubmit: () => void;
}) {
  useI18n();
  const conns = useMemo(() => kuloMemoryConnections(settings, providers), [settings, providers]);
  const { operation: op } = draft;
  return (
    <Card variant="secondary" className={CARD_CLS} aria-label={opLabel(op)}>
      <Card.Header>
        <Card.Title className="text-sm">{opLabel(op)}</Card.Title>
        <Card.Description className="text-xs">{t("部署设备：", "Deployment device: ")}{snapshot.deviceName}</Card.Description>
      </Card.Header>
      <Card.Content>
        <form id="memory-service-form" className="kulo-form-stack" onSubmit={onSubmitForm(onSubmit)}>
          {(op === "deploy" || op === "configure") && (
            <MemoryModelFields
              draft={draft} connections={conns} disabled={busy} layout="form"
              hasError={Boolean(error)} onChange={(next) => onChange({ ...draft, ...next })}
            />
          )}
          {op === "uninstall" && checkItem({
            isSelected: draft.deleteData, isDisabled: busy, onChange: (deleteData) => onChange({ ...draft, deleteData }),
            children: t("同时删除记忆数据", "Also delete memory data"),
          })}
          {error && <StatusAlert status="danger">{error}</StatusAlert>}
        </form>
      </Card.Content>
      <Card.Footer className="justify-end gap-2">
        <Button size="sm" variant="tertiary" isDisabled={busy} onPress={onCancel}>{t("取消", "Cancel")}</Button>
        <Button type="submit" form="memory-service-form" size="sm" variant="secondary" isPending={busy} isDisabled={busy}>{t("继续", "Continue")}</Button>
      </Card.Footer>
    </Card>
  );
}

export function MemoryServiceDialogue({ clientId, settings, connected, refreshKey, className, initialSnapshot = null }: {
  clientId: string; settings: KuloSettingsView; connected: boolean; refreshKey: string; className?: string; initialSnapshot?: Snap | null;
}) {
  useI18n();
  const [st, setSt] = useState<{ snap: Snap | null; providers?: ProviderCatalogItem[]; draft: MemoryServiceDraft | null }>({ snap: initialSnapshot, draft: null });
  const patchSt = useCallback((p: Partial<typeof st>) => setSt((s) => ({ ...s, ...p })), []);
  const alive = useMountedRef();
  const sessionIds = useRef(new Set<string>());
  const opAct = useAsyncAction(async (fn: () => Promise<void>) => fn());
  const changed = useCallback((next: Snap) => {
    if (!alive.current) return;
    for (const j of next.jobs) if (j.clientId === clientId && ACTIVE.has(j.status)) sessionIds.current.add(j.id);
    patchSt({ snap: next });
    publishMemoryService(next);
  }, [alive, clientId, patchSt]);
  const load = useCallback(async () => {
    const next = await kuloRest.getMemoryService(clientId);
    changed(next);
    return next;
  }, [clientId, changed]);
  const beginRef = useRef((op: Op) => { void op; });
  beginRef.current = (op) => {
    if (!isMemoryDialogueOperation(op)) return requestMemoryConnectionFocus();
    if (!connected) return;
    void opAct.run(async () => {
      const [cur, cat] = await Promise.all([load(), fetchMemoryProviders()]);
      if (alive.current) setSt((s) => ({ ...s, ...(cat ? { providers: cat } : {}), draft: initialMemoryServiceDraft(op, cur, settings, cat ?? s.providers) }));
    });
  };
  useEffect(() => {
    if (!connected) return;
    void load().catch((c) => { if (alive.current) opAct.setError(fmtErr(c, "读取服务失败", "Failed to load service")); });
    void fetchMemoryProviders().then((cat) => { if (cat && alive.current) patchSt({ providers: cat }); });
  }, [connected, refreshKey, settings.blocks.model.revision, load, alive, patchSt]);
  useEffect(() => {
    const take = () => {
      const op = takeMemoryServiceIntent();
      if (op) beginRef.current(op);
    };
    take();
    return memoryEvents.on("intent", take);
  }, []);

  const { snap, providers, draft } = st;
  const hasPending = snap?.jobs.some((j) => j.clientId === clientId && (j.status === "running" || j.status === "awaiting-input")) ?? false;
  usePolling(
    () => load().catch((c) => { if (alive.current) opAct.setError(fmtErr(c, "读取处理进度失败", "Failed to load progress")); }),
    1_500, { enabled: connected && hasPending, pauseWhenHidden: false },
  );
  const jobs = visibleMemoryDialogueJobs(snap?.jobs ?? [], clientId, sessionIds.current);
  if (!draft && !jobs.length && !opAct.error && !opAct.busy) return null;
  return (
    <div className={className ?? "flex min-w-0 flex-col gap-3"} aria-label={t("记忆服务配置对话", "Memory service setup conversation")}>
      {jobs.map((j) => <MemoryServiceJobCard key={j.id} job={j} inputs={snap?.inputs ?? []} clientId={clientId} connected={connected} onChanged={changed} />)}
      {draft && snap && (
        <MemoryServiceForm
          draft={draft} snapshot={snap} settings={settings} providers={providers} busy={opAct.busy} error={opAct.error ?? undefined}
          onChange={(d) => patchSt({ draft: d })}
          onCancel={() => {
            patchSt({ draft: null });
            opAct.clearError();
          }}
          onSubmit={() => {
            if (!connected) return;
            void opAct.run(async () => {
              changed(await kuloRest.prepareMemoryService(createMemoryServiceRequest(draft, clientId, snap.revision)));
              patchSt({ draft: null });
            });
          }}
        />
      )}
      {!draft && opAct.error && (
        <StatusAlert status="danger" action={
          <Button
            size="sm" variant="tertiary"
            onPress={() => void load().then(() => opAct.clearError(), (c) => opAct.setError(fmtErr(c, "加载失败", "Failed to load")))}
          >
            {t("重试", "Retry")}
          </Button>
        }>{opAct.error}</StatusAlert>
      )}
      {opAct.busy && !draft && <Spinner size="sm" aria-label={t("准备记忆服务操作", "Preparing memory service operation")} />}
    </div>
  );
}
