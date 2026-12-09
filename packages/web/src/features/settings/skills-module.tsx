import { useRef, useState, type ReactNode } from "react";
import { Table } from "@heroui/react";
import {
  EXTERNAL_CLIENT_KIND_LABELS, redactSecrets,
  type ExternalAgentKind, type SkillAudience, type SkillRecord, type SkillSnapshot,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n, type KuloLanguage } from "../../kulo-i18n";
import { generateClientId, useKeyedAction, useMonotonicSnapshot, useSettingsBlockDraft } from "../../lib/async-hooks";
import { SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import {
  actionBtn, bindMapRef, CheckGroup, emptyTableState, focusLater, is409, modalFooter, onSubmitForm, runSnap, srSwitch, statusChip, TableCols, td,
} from "./settings-shared-utils";

const BUILTIN_DESC: Readonly<Record<string, readonly [string, string]>> = {
  "genui-cards": ["使用 HeroUI v3 规范构建交互式结构化卡片（表单、表格、图表、标签页）。", "Layout rules for interactive structured HeroUI v3 cards (forms, tables, charts, tabs)."],
  "interactive-html": ["交付自包含离线交互式 HTML 作品，适配 Kulo 沙盒预览。", "Deliver self-contained offline interactive HTML deliverables for Kulo's preview."],
  "image-generation": ["使用图像能力生成或编辑图片、素材与 GIF，支持导出。", "Generate or edit images, assets, and GIFs with configured image capabilities."],
  "video-generation": ["使用视频能力规划分镜、参考素材、长任务跟踪与交付。", "Plan prompts, reference assets, long-running jobs, and video delivery."],
  "browser-automation": ["在绑定设备上执行网页导航、读取、填表与快照核验。", "Automate web navigation, reading, form filling, and snapshot verification."],
  "desktop-automation": ["检查原生应用辅助功能树并执行点击、输入与核验。", "Inspect native accessibility trees, click, type, and verify across OSes."],
  "android-automation": ["通过类型化工具操作已绑定 Android 手机并核验权限。", "Operate bound Android phones via typed tools with verification."],
  "kulo-ui-customization": ["按用户要求安全修改 Kulo Web 界面源码与 HeroUI v3 约束。", "Safe workflow and HeroUI v3 invariants for customizing Kulo's Web UI."],
  "hindsight-knowledge": ["使用 Pages、Mental Models 与 Reflect 整理 Hindsight 记忆。", "Organize Hindsight memory with Pages, Mental Models, and Reflect."],
  "capability-setup": ["在「工具技能」设置页检查并配置能力、电脑操控与技能。", "Inspect and configure capabilities, Computer Use, and Skills."],
  "agent-configuration": ["在「智能体」设置页引导连接外部 Agent 客户端与委派。", "Connect local external Agent clients and configure dispatch in Agents settings."],
};

export function localizedSkillDescription(skill: Pick<SkillRecord, "id" | "source" | "description">, language?: KuloLanguage): string {
  const pair = skill.source === "builtin" ? BUILTIN_DESC[skill.id] : undefined;
  return !pair ? skill.description : language ? pair[language === "en" ? 1 : 0] : t(pair[0], pair[1]);
}

type SkillSettings = Pick<SkillRecord, "enabled" | "audiences">;
type ModalErr = { msg: string; conflict: boolean };
type SkillDraft = SkillSettings & { record: SkillRecord; expectedRevision: number };
const cmdId = () => generateClientId("skill");

export const skillStatusLabel = (s: SkillRecord): string =>
  !s.enabled ? t("已停用", "Disabled") : s.diagnostics.length ? t("需处理", "Needs attention") : t("已启用", "Enabled");
export const acceptSkillSnapshot = (prev: SkillSnapshot | null, next: SkillSnapshot): SkillSnapshot =>
  !prev || next.revision > prev.revision ? next : prev;
export const skillDraftDirty = (d: (SkillSettings & { record: SkillRecord }) | undefined): boolean => Boolean(
  d && (d.enabled !== d.record.enabled || d.audiences.length !== d.record.audiences.length || d.audiences.some((a) => !d.record.audiences.includes(a))),
);

export function SkillSettingsFields({ value, onChange, disabled = false }: {
  value: SkillSettings; onChange: (value: SkillSettings) => void; disabled?: boolean;
}) {
  useI18n();
  const audiences: ReadonlyArray<{ id: SkillAudience; label: string }> = [
    { id: "chat", label: t("主聊天", "Chat") },
    { id: "worker", label: t("后台任务", "Background tasks") },
    { id: "settings", label: t("设置助手", "Settings assistant") },
  ];
  return (
    <div className="kulo-form-stack">
      <SwitchRow layout="form" label={t("启用技能", "Enable skill")} isSelected={value.enabled} isDisabled={disabled} onChange={(enabled) => onChange({ ...value, enabled })} />
      <CheckGroup label={t("使用范围", "Available in")} value={value.audiences} items={audiences} disabled={disabled} vertical onChange={(audiences) => onChange({ ...value, audiences })} />
    </div>
  );
}

interface SkillsModuleProps {
  snapshot: SkillSnapshot | null; connected: boolean; disabled?: boolean; localHost?: boolean;
  onRequest?: (target?: { kind: "skill"; id: string }, prompt?: string) => void; onRefresh: () => void; onDirtyChange?: (dirty: boolean) => void;
}
export function SkillsModule(props: SkillsModuleProps) {
  return <SkillsWorkspace key={props.snapshot === null ? "unloaded" : "loaded"} {...props} />;
}

function SkillsWorkspace({ snapshot: incoming, connected, disabled = false, onRefresh, onDirtyChange }: SkillsModuleProps) {
  const { language } = useI18n();
  const [snapshot, accept] = useMonotonicSnapshot(incoming, (prev, next) => (next ? acceptSkillSnapshot(prev, next) : prev));
  const act = useKeyedAction(t("技能操作失败，请重试。", "Skill action failed. Please retry."));
  const [imp, setImp] = useState<{ source: string; err?: ModalErr } | null>(null);
  const [remove, setRemove] = useState<{ record: SkillRecord; expectedRevision: number }>();
  const importBtn = useRef<HTMLButtonElement>(null);
  const refs = useRef(new Map<string, HTMLElement>());
  const focusKey = (key?: string) => focusLater(() => {
    const el = key ? refs.current.get(key) : undefined;
    ((key?.startsWith("s:") ? el?.querySelector<HTMLElement>("input") : el) ?? importBtn.current)?.focus();
  });

  const ed = useSettingsBlockDraft<SkillDraft | null, SkillSnapshot>({
    serverRevision: snapshot?.revision ?? 0, serverValue: null, onDirtyChange,
    equals: (a) => !skillDraftDirty(a ?? undefined), extract: (next) => ({ revision: next.revision, value: null }),
    reload: () => kuloRest.getSkills(),
    save: async (_rev, d) => ({ settings: await kuloRest.updateSkill(d!.record.id, { enabled: d!.enabled, audiences: d!.audiences, expectedRevision: d!.expectedRevision, commandId: cmdId() }) }),
    onSettingsUpdated: (next) => {
      accept(next);
      onRefresh();
    },
    fallbackError: t("技能操作失败，请重试。", "Skill action failed. Please retry."),
  });
  const draft = ed.draft, draftDirty = skillDraftDirty(draft ?? undefined);
  const anyBusy = Boolean(act.busy) || ed.busy, blocked = !connected || disabled || anyBusy;
  useSettingsPending(ed.saving || act.busy === "import" || Boolean(act.busy?.startsWith("toggle:")));
  const setImpErr = (msg?: string, conflict = false) => setImp((c) => c && { ...c, err: msg ? { msg, conflict } : undefined });
  const resetEd = (next: SkillDraft | null) => {
    ed.setDraft(next);
    ed.setError(null);
    ed.setConflict(false);
  };
  const mutate = (op: string, work: () => Promise<SkillSnapshot>, o?: Parameters<typeof runSnap<SkillSnapshot>>[5]) => {
    if (connected && !disabled) runSnap(act, accept, onRefresh, op, work, o);
  };
  const closeDraft = () => {
    const id = draft?.record.id;
    resetEd(null);
    if (id) focusKey(`e:${id}`);
  };
  const save = async () => {
    if (!draft || !draft.audiences.length) return ed.setError(t("请至少选择一个使用范围。", "Select at least one audience."));
    const id = draft.record.id;
    if (await ed.saveDraft(draft)) focusKey(`e:${id}`);
  };
  const reloadCatalog = async (forDraft: boolean) => {
    if (!connected || disabled) return;
    if (forDraft) {
      const next = await ed.reloadLatest();
      if (!next) return;
      const record = next.skills.find((s) => s.id === draft?.record.id);
      if (!record) ed.setError(t("此技能已被删除。", "This skill has been deleted."));
      else ed.setDraft({ record, enabled: record.enabled, audiences: [...record.audiences], expectedRevision: next.revision });
      return;
    }
    void act.run("reload", async () => {
      const next = await kuloRest.getSkills();
      if (!act.mounted.current) return;
      accept(next);
      setImpErr();
    }, { keepError: true, onError: (msg) => setImpErr(msg) });
  };
  const deleteSkill = () => {
    if (!snapshot || !remove || remove.record.source === "builtin") return;
    const { record, expectedRevision } = remove, idx = snapshot.skills.findIndex((s) => s.id === record.id);
    mutate(`delete:${record.id}`, () => kuloRest.deleteSkill(record.id, { expectedRevision, commandId: cmdId() }), {
      onDone: (next) => {
        setRemove(undefined);
        const nextId = next.skills[Math.min(idx, next.skills.length - 1)]?.id;
        focusKey(nextId ? `e:${nextId}` : undefined);
      },
      onErr: (msg) => {
        act.setError(msg);
        setRemove(undefined);
        onRefresh();
        focusKey(`d:${record.id}`);
      },
    });
  };
  const submitImport = () => {
    const source = imp?.source.trim() ?? "";
    if (!snapshot || !source) return setImpErr(t("请输入技能来源。", "Enter a skill source."));
    setImpErr();
    mutate("import", () => kuloRest.importSkill({ source, expectedRevision: snapshot.revision, commandId: cmdId() }), {
      keep: true, onErr: (msg, c) => setImpErr(msg, is409(c)),
      onDone: () => {
        setImp(null);
        focusKey();
      },
    });
  };

  const protectedReason = t("内置技能随应用维护，不能删除。", "Built-in skills cannot be deleted.");
  const missingDraft = Boolean(snapshot && draft && !snapshot.skills.some((s) => s.id === draft.record.id));
  const rmName = remove?.record.name ?? t("技能", "Skills");
  const formModal = (
    kind: "edit" | "import", open: boolean, title: string, confirmLabel: string, confirmDisabled: boolean,
    onClose: () => void, onSubmit: () => void, body: ReactNode, err?: ModalErr,
  ) => (
    <AppModal
      open={open} onClose={onClose} size="sm" busy={anyBusy} title={title} bodyClassName="kulo-form-stack"
      isDirty={kind === "edit" ? draftDirty : undefined} confirmDiscardWhenDirty={kind === "edit"} returnFocusTo={kind === "import" ? importBtn : undefined}
      footer={modalFooter({
        formId: `kulo-skill-${kind}-form`, confirmLabel, busy: anyBusy,
        pending: kind === "edit" ? ed.saving : act.busy === "import", confirmDisabled, onCancel: onClose,
      })}
    >
      <form id={`kulo-skill-${kind}-form`} className="kulo-form-stack" onSubmit={onSubmitForm(onSubmit)}>
        {body}
        {err && (
          <StatusAlert status="danger" action={err.conflict && actionBtn(t("载入最新设置", "Load latest settings"), () => void reloadCatalog(kind === "edit"), { isDisabled: blocked })}>
            {err.msg}
          </StatusAlert>
        )}
      </form>
    </AppModal>
  );

  const renderSkill = (skill: SkillRecord) => {
    const builtin = skill.source === "builtin";
    const src = builtin ? t("内置", "Built-in") : skill.source === "git" ? "Git" : t("本地导入", "Local import");
    const syncedLabels = [...new Set(
      (skill.syncedAgents ?? [])
        .map((agent) => agent.trim())
        .filter(Boolean)
        .map((agent) => (agent === "acp" ? t("自定义 ACP", "Custom ACP") : (EXTERNAL_CLIENT_KIND_LABELS[agent as ExternalAgentKind] ?? agent))),
    )];
    const onToggle = (enabled: boolean) => snapshot && mutate(
      `toggle:${skill.id}`, () => kuloRest.updateSkill(skill.id, { enabled, expectedRevision: snapshot.revision, commandId: cmdId() }),
      { onFinally: () => { if (act.mounted.current) focusKey(`s:${skill.id}`); } },
    );
    return (
      <Table.Row key={skill.id} id={skill.id} textValue={skill.name}>
        {td("primary", (
          <div className="kulo-settings-table-stack">
            <span className="kulo-item-title">{skill.name}</span>
            <span className="kulo-item-description">{localizedSkillDescription(skill, language)}</span>
            {syncedLabels.length > 0 && <span className="kulo-item-description">{t("已同步：", "Synced: ")}{syncedLabels.join(" · ")}</span>}
            {skill.diagnostics.length > 0 && <span className="break-words text-xs text-warning">{skill.diagnostics.map((m) => redactSecrets(m)).join(" · ")}</span>}
          </div>
        ))}
        {td("meta", <span title={builtin ? protectedReason : undefined}>{src}</span>)}
        {td("meta", statusChip(skillStatusLabel(skill), !skill.enabled ? "default" : skill.diagnostics.length ? "warning" : "success"))}
        {td("toggle", (
          <div ref={bindMapRef(refs, `s:${skill.id}`)} className="kulo-settings-table-toggle-group">
            {srSwitch({ size: "sm", label: `${t("启用", "Enable")}${skill.name}`, isSelected: skill.enabled, isDisabled: blocked, onChange: onToggle })}
          </div>
        ))}
        {td("actions", (
          <div className="kulo-settings-table-action-group">
            {actionBtn(t("编辑", "Edit"), () => {
              if (!snapshot || blocked) return;
              resetEd({ record: skill, enabled: skill.enabled, audiences: [...skill.audiences], expectedRevision: snapshot.revision });
            }, { btnRef: bindMapRef(refs, `e:${skill.id}`), ariaLabel: t(`编辑${skill.name}`, `Edit ${skill.name}`), isDisabled: blocked })}
            {actionBtn(t("删除", "Delete"), () => { if (snapshot) setRemove({ record: skill, expectedRevision: snapshot.revision }); }, {
              btnRef: bindMapRef(refs, `d:${skill.id}`), ariaLabel: t(`删除${skill.name}`, `Delete ${skill.name}`),
              ariaDescription: builtin ? protectedReason : undefined, isDisabled: blocked || builtin,
            })}
          </div>
        ))}
      </Table.Row>
    );
  };

  return (
    <SettingsSection
      title={t("技能", "Skills")}
      action={actionBtn(t("导入技能", "Import skill"), () => setImp({ source: "" }), { btnRef: importBtn, variant: "secondary", isDisabled: blocked || !snapshot })}
    >
      {act.error && <StatusAlert status="danger" action={actionBtn(t("刷新", "Refresh"), onRefresh, { isDisabled: blocked })}>{act.error}</StatusAlert>}
      <SettingsTable
        ariaLabel={t("技能列表", "Skills")} className="kulo-capabilities-table" contentClassName="kulo-skills-table-content" busy={anyBusy || undefined}
        emptyState={emptyTableState({ hasData: Boolean(snapshot), connected, emptyLabel: t("尚无技能", "No skills"), loadLabel: t("加载技能", "Loading skills") })}
        columns={<TableCols cols={[
          ["name", t("技能", "Skills"), "primary", true], ["source", t("来源", "Source"), "meta"],
          ["status", t("状态", "Status"), "meta"], ["enabled", t("启用", "Enable"), "toggle"], ["actions", t("操作", "Actions"), "actions"],
        ]} />}
      >
        {(snapshot?.skills ?? []).map(renderSkill)}
      </SettingsTable>
      {formModal(
        "edit", Boolean(draft), t(`编辑${draft?.record.name ?? "技能"}`, `Edit ${draft?.record.name ?? "skill"}`),
        t("保存", "Save"), blocked || !draft?.audiences.length || missingDraft, closeDraft, () => void save(),
        draft && <SkillSettingsFields value={draft} disabled={blocked} onChange={(v) => ed.setDraft({ ...draft, ...v })} />,
        ed.error ? { msg: ed.error, conflict: ed.conflict } : undefined,
      )}
      {formModal(
        "import", Boolean(imp), t("导入技能", "Import skill"), t("导入", "Import"), blocked || !(imp?.source.trim()),
        () => setImp(null), submitImport,
        <FormField
          label={t("技能来源", "Skill source")} value={imp?.source ?? ""} isRequired isDisabled={blocked} autoFocus spellCheck={false}
          placeholder={t("Git 链接、owner/repo@skill 或本地路径", "Git URL, owner/repo@skill, or local path")} onChange={(source) => setImp({ source })}
        />,
        imp?.err,
      )}
      <ConfirmDialog
        open={Boolean(remove)} title={t(`删除${rmName}？`, `Delete ${rmName}?`)}
        description={t("移出技能列表，不会删除原始来源文件。", "Remove from list. Source files stay intact.")}
        confirmLabel={t("删除", "Delete")} isPending={Boolean(act.busy)} isConfirmDisabled={!connected || disabled}
        onCancel={() => {
          const id = remove?.record.id;
          setRemove(undefined);
          if (id) focusKey(`d:${id}`);
        }}
        onConfirm={deleteSkill}
      />
    </SettingsSection>
  );
}
