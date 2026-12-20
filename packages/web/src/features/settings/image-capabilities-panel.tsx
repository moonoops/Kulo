import { useId, useRef, useState, type ReactNode, type Ref } from "react";
import { Button, Dropdown, Separator, Spinner, Table } from "@heroui/react";
import {
  DEFAULT_IMAGE_TEST_PROMPT as TEST_PROMPT, redactSensitiveText as redact,
  type CapabilitiesWorkspaceSnapshot as Ws, type CapabilityRecord as Cap, type MediaJob, type SettingsAssistantContext as Ctx,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SettingsTable, StatusAlert, FormField, SwitchRow } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { AttachmentLightbox, type PreviewableImage } from "../../kulo-composer";
import { translate as t, useI18n } from "../../kulo-i18n";
import { MediaMessage } from "../chat/media-message";
import { capabilityStatusColor as statusColor, capabilityStatusLabel as statusLabel, getAddImagePrompt, getImageRoutingPrompt } from "./capability-views";
import { SettingsList, SettingsSection } from "./settings-layout";
import { imageModelOptions } from "./option-labels";
import {
  actionBtn as btn, bindMapRef, emptyTableState as emptyState, focusLater,
  modalFooter as mFooter, Note, onSubmitForm as onForm, statusChip as chip, TableCols, td,
} from "./settings-shared-utils";
import { formatRedactedError, generateClientId as genId, useKeyedAction as useAct } from "../../lib/async-hooks";

type Target = Ctx["target"];
type ReqFn = (target?: NonNullable<Target>, prompt?: string) => void;
const ACTIVE_TEST = new Set<MediaJob["status"]>(["queued", "submitting", "running", "collecting"]);
const JOB_STATUS: Partial<Record<MediaJob["status"], readonly [string, string]>> = {
  completed: ["生成完成", "Generation completed"], failed: ["生成失败", "Generation failed"],
  needs_reconciliation: ["提交结果待核实", "Submission requires verification"],
  needs_user: ["需要处理", "Needs attention"], stopped: ["已停止", "Stopped"], collecting: ["正在保存图片", "Saving images"],
};
const INIT_TEST: { cap?: Cap; prompt: string; id?: string; snap?: MediaJob; err?: string } = { prompt: TEST_PROMPT };

export function CapRow(p: {
  cap: Cap; sub: string; err?: string; detail: string; extra?: ReactNode;
  target?: Target; disabled: boolean; btnRef?: Ref<HTMLButtonElement>; onRequest: ReqFn; more?: ReactNode;
}) {
  const { cap } = p;
  const selected = p.target?.kind === "capability" && p.target.id === cap.id;
  return (
    <Table.Row id={cap.id} textValue={cap.name}>
      {td("primary", (
        <div className="kulo-settings-table-stack">
          <span className="kulo-item-title">{cap.name}</span>
          <span className="kulo-item-description">{p.sub}</span>
          {p.err && <Note tone="danger">{p.err}</Note>}
        </div>
      ))}
      {td("detail", <span className="break-words text-sm">{p.detail}</span>)}
      {p.extra}
      {td("status", (
        <div className="kulo-settings-table-stack">
          {chip(statusLabel(cap), statusColor(cap))}
          {cap.isDefault && <span className="kulo-item-description kulo-settings-table-status-note">{t("默认", "Default")}</span>}
        </div>
      ))}
      {td("actions", (
        <div className="kulo-settings-table-action-group">
          {btn(t("管理", "Manage"), () => p.onRequest({ kind: "capability", id: cap.id }), {
            btnRef: p.btnRef, variant: selected ? "secondary" : "ghost",
            ariaLabel: t(`管理${cap.name}`, `Manage ${cap.name}`), ariaPressed: selected, isDisabled: p.disabled,
          })}
          {p.more}
        </div>
      ))}
    </Table.Row>
  );
}

export function ImageTestModal(p: {
  capability?: Cap; prompt: string; onPromptChange: (v: string) => void; job?: MediaJob; error?: string;
  submitting: boolean; disabled: boolean; onSubmit: () => void; onClose: () => void; onPreviewImage: (img: PreviewableImage) => void;
}) {
  useI18n();
  const { capability: cap, job } = p;
  const formId = useId();
  const running = !!(job && ACTIVE_TEST.has(job.status));
  const busy = p.submitting || running;
  const title = cap ? t(`试生成 · ${cap.name}`, `Test · ${cap.name}`) : t("试生成", "Test generation");
  const footer = cap && mFooter({
    cancelLabel: t("关闭", "Close"), confirmLabel: job ? t("重新生成", "Generate again") : t("开始生成", "Generate"),
    formId, busy: p.submitting, pending: busy, confirmDisabled: p.disabled || busy || !cap.enabled, onCancel: p.onClose,
  });
  return (
    <AppModal open={!!cap} onClose={p.onClose} busy={p.submitting} size="md" title={title} bodyClassName="kulo-form-stack" footer={footer}>
      {cap && (
        <form id={formId} className="kulo-form-stack" onSubmit={onForm(p.onSubmit)}>
          <FormField label={t("提示词", "Prompt")} value={p.prompt} onChange={p.onPromptChange} isDisabled={busy} multiline rows={3} inputClassName="min-h-24" />
          {p.error && <StatusAlert status="danger">{p.error}</StatusAlert>}
          {job && (
            <div className="flex min-w-0 flex-col gap-3" aria-label={t("图像测试结果", "Image test result")}>
              <div className="flex items-center gap-2 text-sm" role="status">
                {running && <Spinner size="sm" aria-label={t("生成中", "Generating")} />}
                <span>{t(...(JOB_STATUS[job.status] ?? ["生成中", "Generating"]))}</span>
              </div>
              {job.error && <Note tone="danger" alert>{redact(job.error)}</Note>}
              {job.assets.map((a) => <MediaMessage key={a.id} asset={a} onPreviewImage={p.onPreviewImage} />)}
            </div>
          )}
        </form>
      )}
    </AppModal>
  );
}

export function ImageCapabilitiesPanel(p: {
  simple?: boolean; workspace: Ws | null; clientId: string; connected: boolean; disabled?: boolean; loading: boolean;
  error: string | null; target?: Target; onRequest: ReqFn; onRefresh: () => void; onOpenModels?: () => void;
}) {
  useI18n();
  const { workspace: ws, clientId: cid, connected, disabled = false, target, onRequest, onRefresh } = p;
  const act = useAct();
  const [rmTarget, setRmTarget] = useState<Cap>();
  const [test, setTest] = useState(INIT_TEST);
  const [preview, setPreview] = useState<PreviewableImage | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const blocked = !connected || disabled || !!act.busy;
  const patchTest = (ch: Partial<typeof INIT_TEST>) => setTest((c) => ({ ...c, ...ch }));
  const exec = (op: string, fn: () => Promise<unknown>, onError?: (m: string) => void) => !blocked && act.run(op, async () => {
    await fn();
    onRefresh();
  }, onError ? { keepError: true, onError } : undefined);

  const { records, connections } = imageModelOptions(ws);
  const activeCap = test.cap ? records.find((i) => i.id === test.cap!.id) ?? test.cap : undefined;
  const activeJob = (test.id ? ws?.jobs.find((j) => j.id === test.id) : undefined) ?? test.snap;
  const testBusy = !!(activeCap && act.busy === `test:${activeCap.id}`);
  const focusRow = (id?: string) => focusLater(() => (id ? rowRefs.current.get(id) ?? addRef.current : addRef.current)?.focus());
  const closeTest = () => {
    if (testBusy) return;
    const id = test.cap?.id;
    setTest(INIT_TEST);
    focusRow(id);
  };
  const submitTest = () => {
    if (!activeCap) return;
    patchTest({ err: undefined });
    void exec(`test:${activeCap.id}`, async () => {
      const pr = test.prompt.trim();
      const job = await api.testImageCapability(activeCap.id, { clientId: cid, commandId: genId("image-test"), ...(pr ? { prompt: pr } : {}) });
      patchTest({ id: job.id, snap: job });
    }, (err) => patchTest({ err }));
  };
  const onMenu = (cap: Cap, key: string) => {
    if (key === "test") return setTest({ cap, prompt: t(TEST_PROMPT, "A cat eating an ice cream cone") });
    if (key === "remove") return setRmTarget(cap);
    const patch = key === "approve" ? { allowTaskGeneration: !cap.allowTaskGeneration } : key === "default" ? { isDefault: true } : { enabled: !cap.enabled };
    void exec(`${key}:${cap.id}`, () => api.patchImageCapability(cap.id, { ...patch, expectedRevision: cap.revision, commandId: genId(`image-${key}`) }));
  };
  if (p.simple) return (
    <SettingsSection title={t("图像模型", "Image models")}>
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {!records.length ? emptyState({ hasData: !!ws, connected, loading: p.loading, error: p.error, emptyLabel: t("尚未添加图像模型", "No image models added") })
        : <SettingsList label={t("图像模型列表", "Image models")}>
          {records.map((cap) => (
            <SwitchRow key={cap.id} label={cap.name} description={cap.error ? redact(cap.error) : statusLabel(cap)}
              isSelected={cap.enabled} isDisabled={blocked} onChange={() => onMenu(cap, "toggle")} />
          ))}
        </SettingsList>}
    </SettingsSection>
  );
  const headAct = (
    <div className="flex items-center gap-2">
      {p.onOpenModels && btn(t("模型设置", "Model settings"), p.onOpenModels, { isDisabled: blocked })}
      {btn(t("添加图像模型", "Add image model"), () => onRequest(undefined, getAddImagePrompt()), { variant: "secondary", btnRef: addRef, isDisabled: blocked })}
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <SettingsSection title={t("图像模型", "Image models")} action={headAct}>
        {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
        <SettingsTable
          ariaLabel={t("图像模型列表", "Image models")} className="kulo-capabilities-table" wide
          emptyState={emptyState({ hasData: !!ws, connected, loading: p.loading, error: p.error, emptyLabel: t("尚未添加图像模型", "No image models added") })}
          columns={(
            <TableCols cols={[
              ["model", t("模型", "Model"), "primary", true], ["connection", t("服务连接", "Connection"), "detail"],
              ["capabilities", t("能力", "Capabilities"), "capabilities"], ["status", t("状态", "Status"), "status"], ["actions", t("操作", "Actions"), "actions"],
            ]} />
          )}
        >
          {records.map((cap) => {
            const fmts = cap.formats.map((f) => f.toUpperCase()).join(" · ");
            const detail = connections.get(cap.connectionId) ?? "—";
            const off = !cap.enabled;
            const items: Array<[string, string, boolean?]> = [
              ["test", t("试生成", "Test generation"), off],
              ["approve", cap.allowTaskGeneration ? t("取消自动生图", "Revoke task generation") : t("允许任务生图", "Allow task generation"), off],
              ["default", t("设为默认", "Set as default"), cap.isDefault || off],
              ["toggle", off ? t("启用", "Enable") : t("停用", "Disable")],
            ];
            return (
              <CapRow
                key={cap.id} cap={cap} sub={cap.modelId} detail={detail} target={target}
                err={cap.error ? formatRedactedError(new Error(cap.error), t("操作失败，请重试。", "Action failed. Please retry.")) : undefined}
                disabled={blocked} btnRef={bindMapRef(rowRefs, cap.id)} onRequest={onRequest}
                extra={td("capabilities", (
                  <div className="kulo-settings-table-stack">
                    <span className="text-sm">{cap.supportsEdit ? t("生图 · 编辑", "Generate · Edit") : t("生图", "Generate")}</span>
                    {fmts && <span className="kulo-item-description">{fmts}</span>}
                  </div>
                ))}
                more={(
                  <Dropdown>
                    <Button variant="ghost" size="sm" aria-label={t(`${cap.name}的更多操作`, `More actions for ${cap.name}`)} isDisabled={blocked}>{t("更多", "More")}</Button>
                    <Dropdown.Popover>
                      <Dropdown.Menu aria-label={t(`${cap.name}的操作`, `Actions for ${cap.name}`)} onAction={(k) => onMenu(cap, String(k))}>
                        {items.map(([id, lbl, dis]) => <Dropdown.Item key={id} id={id} isDisabled={dis} textValue={lbl}>{lbl}</Dropdown.Item>)}
                        <Separator />
                        <Dropdown.Item id="remove" textValue={t("移除", "Remove")}>{t("移除", "Remove")}</Dropdown.Item>
                      </Dropdown.Menu>
                    </Dropdown.Popover>
                  </Dropdown>
                )}
              />
            );
          })}
        </SettingsTable>
      </SettingsSection>
      {records.filter((c) => c.enabled).length > 1 && (
        <SettingsSection title={t("调用规则", "Selection rules")}>
          <SettingsList label={t("图像模型调用规则", "Image model routing")}>
            <div className="kulo-settings-list-row flex-wrap justify-between">
              <span className="kulo-item-title">
                {ws?.imageRouting?.mode === "default" ? t("优先使用默认图像模型", "Prefer the default image model") : t("按任务自动选择图像模型", "Choose an image model for each task")}
              </span>
              {btn(t("修改规则", "Edit rules"), () => onRequest(undefined, getImageRoutingPrompt()), { variant: "secondary", isDisabled: blocked })}
            </div>
          </SettingsList>
        </SettingsSection>
      )}
      <ImageTestModal
        capability={activeCap} prompt={test.prompt} job={activeJob} error={test.err} submitting={testBusy}
        disabled={!connected || disabled} onPromptChange={(prompt) => patchTest({ prompt })}
        onSubmit={submitTest} onClose={closeTest} onPreviewImage={setPreview}
      />
      <AttachmentLightbox image={preview} onClose={() => setPreview(null)} />
      <ConfirmDialog
        open={!!rmTarget} title={t("移除图像模型？", "Remove image model?")} description={rmTarget?.name}
        confirmLabel={t("移除", "Remove")} status="danger" isPending={!!act.busy} onCancel={() => setRmTarget(undefined)}
        onConfirm={() => {
          if (!rmTarget) return;
          const cap = rmTarget;
          void exec(`remove:${cap.id}`, async () => {
            await api.deleteImageCapability(cap.id, cap.revision, genId("image-remove"));
            setRmTarget(undefined);
            focusRow(cap.id);
          });
        }}
      />
    </div>
  );
}
