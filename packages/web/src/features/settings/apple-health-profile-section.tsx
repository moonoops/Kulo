import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, Chip, Spinner, type ChipProps } from "@heroui/react";
import * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SecretField, SelectField, StatusAlert, SwitchRow, FormField, type FormFieldProps } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, usePolling } from "../../lib/async-hooks";
import * as api from "./health-api";
import { SettingsList } from "./settings-layout";
import { actionBtn, focusLater, is409, kvRow, onFilePick, parseI18nMap, trMap } from "./settings-shared-utils";

type DraftInjury = Omit<P.ProfileInjuryItem, "contraindications"> & { contraindications: string };
export interface ProfileDraft {
  goals: P.ProfileGoalItem[]; injuries: DraftInjury[];
  trainingSplit: string; preferredActivities: string;
  targetBedtime: string; targetWakeTime: string; dietNotes: string;
}
type StrPref = Exclude<keyof ProfileDraft, "goals" | "injuries">;
type Conflict = Pick<P.AppleHealthProfileConflict, "profile" | "currentSubjectiveVersion"> | "unknown";
type Editor = { profile: P.AppleHealthProfile; draft: ProfileDraft; conflict?: Conflict };

const retryAlert = (msg: string, onRetry?: () => void) => (
  <StatusAlert status="warning" action={onRetry && actionBtn(t("重试", "Retry"), onRetry, { variant: "secondary" })}>{msg}</StatusAlert>
);

/** Shared read/write AbortController lifecycle for Apple Health settings sections. */
function useHealthSectionIo(connected: boolean, reloadDeps: readonly unknown[], onRead: (sig: AbortSignal) => Promise<void>, onReset: () => void) {
  const [retry, setRetry] = useState(0);
  const refs = useRef({ read: null as AbortController | null, write: null as AbortController | null, onRead, onReset });
  refs.current.onRead = onRead;
  refs.current.onReset = onReset;
  useEffect(() => {
    if (!connected) refs.current.onReset();
    return () => {
      refs.current.write?.abort();
      refs.current.write = null;
    };
  }, [connected]);
  useEffect(() => {
    if (!connected || refs.current.write) return;
    const ctrl = (refs.current.read = new AbortController());
    void refs.current.onRead(ctrl.signal);
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, retry, ...reloadDeps]);
  return {
    refs,
    bump: () => setRetry((n) => n + 1),
    runWrite: async (guard: boolean, fn: (sig: AbortSignal) => Promise<void>, onDone: () => void) => {
      if (!connected || !guard || refs.current.write) return;
      const ctrl = (refs.current.write = new AbortController());
      refs.current.read?.abort();
      try { await fn(ctrl.signal); }
      finally {
        if (refs.current.write === ctrl) {
          refs.current.write = null;
          onDone();
        }
      }
    },
  };
}

const openProfile = (profile: P.AppleHealthProfile): Editor => {
  const s = profile.subjective;
  return {
    profile,
    draft: {
      goals: s.goals,
      injuries: s.injuries.map((i) => ({ ...i, contraindications: i.contraindications.join(", ") })),
      trainingSplit: s.trainingSplit ?? "", preferredActivities: s.preferredActivities.join(", "),
      targetBedtime: s.sleepPreference?.targetBedtime ?? "",
      targetWakeTime: s.sleepPreference?.targetWakeTime ?? "", dietNotes: s.dietNotes ?? "",
    },
  };
};
const commaList = (text: string, prev: string[]) =>
  text === prev.join(", ") ? prev : text.split(/[,，]/u).map((s) => s.trim()).filter(Boolean);

function diffList<T extends { id: string }, K extends Exclude<keyof T, "id">>(orig: T[], edited: T[], fields: readonly K[]) {
  const rem = new Map(orig.map((i) => [i.id, i])), add: T[] = [], update: { id: string; patch: Partial<Pick<T, K>> }[] = [];
  for (const item of edited) {
    const prev = rem.get(item.id);
    if (!prev) add.push(item);
    else {
      rem.delete(item.id);
      const patch: Partial<Pick<T, K>> = {};
      for (const k of fields) if (JSON.stringify(item[k]) !== JSON.stringify(prev[k])) patch[k] = item[k];
      if (Object.keys(patch).length) update.push({ id: item.id, patch });
    }
  }
  if (!add.length && !update.length && !rem.size) return undefined;
  return { ...(add.length ? { add } : {}), ...(update.length ? { update } : {}), ...(rem.size ? { removeIds: [...rem.keys()] } : {}) };
}

export function buildProfilePatch(
  base: P.AppleHealthProfile, draft: ProfileDraft, expectedVersion = base.subjectiveVersion,
): P.AppleHealthProfilePatchRequest {
  const s = base.subjective, origInj = new Map(s.injuries.map((i) => [i.id, i]));
  const patch: P.AppleHealthProfilePatchRequest = { expectedSubjectiveVersion: expectedVersion };
  const goals = diffList(s.goals, draft.goals, ["category", "status", "summary"]);
  if (goals) patch.goals = goals;
  const injList = draft.injuries.map((i) => ({ ...i, contraindications: commaList(i.contraindications, origInj.get(i.id)?.contraindications ?? []) }));
  const injuries = diffList(s.injuries, injList, ["bodyPart", "status", "description", "contraindications"]);
  if (injuries) patch.injuries = injuries;
  for (const k of ["trainingSplit", "dietNotes"] as const) if (draft[k] !== (s[k] ?? "")) patch[k] = draft[k] || null;
  const acts = commaList(draft.preferredActivities, s.preferredActivities);
  if (JSON.stringify(acts) !== JSON.stringify(s.preferredActivities)) patch.preferredActivities = acts;
  const sp = s.sleepPreference;
  if (draft.targetBedtime !== (sp?.targetBedtime ?? "") || draft.targetWakeTime !== (sp?.targetWakeTime ?? "")) {
    const sleep = { ...sp };
    for (const k of ["targetBedtime", "targetWakeTime"] as const) if (draft[k]) sleep[k] = draft[k]; else delete sleep[k];
    patch.sleepPreference = Object.keys(sleep).length ? sleep : null;
  }
  return patch;
}

function validateDraft(d: ProfileDraft): string | undefined {
  const idx = d.injuries.findIndex((i) => !i.bodyPart.trim());
  if (idx >= 0) return t(`请填写伤病 ${idx + 1} 的身体部位。`, `Enter a body part for injury ${idx + 1}.`);
  if ([d.targetBedtime, d.targetWakeTime].some((v) => v && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v))) {
    return t("睡眠时间须使用 HH:MM 格式。", "Enter sleep times in HH:MM format.");
  }
  if (d.goals.some((g) => g.summary.length > 160)) return t("目标摘要最多 160 字。", "Limit goal summaries to 160 characters.");
}

const LABELS = parseI18nMap(
  "female|女|Female;;male|男|Male;;other|其他|Other;;not_set|未设置|Not set;;"
  + "fat_loss|减脂|Fat loss;;muscle_gain|增肌|Muscle gain;;endurance|耐力|Endurance;;"
  + "sleep|睡眠|Sleep;;general_health|整体健康|General health;;rehab|康复|Rehabilitation;;"
  + "active|进行中|Active;;achieved|已达成|Achieved;;paused|已暂停|Paused;;recovering|恢复中|Recovering;;resolved|已康复|Resolved",
);
const opts = <K extends string>(keys: readonly K[]) => keys.map((value) => ({ value, label: trMap(LABELS, value) }));
const GOAL_CATS = P.ProfileGoalItemSchema.shape.category.options;
const GOAL_STATS = P.ProfileGoalItemSchema.shape.status.options;
const INJ_STATS = P.ProfileInjuryItemSchema.shape.status.options;

function EntryCard(p: { title: string; removeAria: string; busy: boolean; onRemove: () => void; children: ReactNode }) {
  return (
    <fieldset className="kulo-form-stack">
      <legend className="kulo-item-title">{p.title}</legend>
      {p.children}
      <Button className="self-start" size="sm" variant="ghost" isDisabled={p.busy} aria-label={p.removeAria} onPress={p.onRemove}>{t("移除", "Remove")}</Button>
    </fieldset>
  );
}

function baselineRows(o: P.HealthProfileObjective) {
  const rows: [string, string | number | undefined, string?][] = [
    [t("出生年份", "Birth year"), o.birthYear], [t("生理性别", "Biological sex"), o.biologicalSex && trMap(LABELS, o.biologicalSex)],
    [t("身高", "Height"), o.latestHeightCm, "cm"], [t("体重", "Weight"), o.latestWeightKg, "kg"],
    [t("体脂率", "Body fat"), o.latestBodyFatPct, "%"], ["BMI", o.latestBmi],
    [t("近 30 天静息心率", "30-day resting HR"), o.rhrBaseline30d, "bpm"],
    [t("近 30 天心率变异性", "30-day HRV"), o.hrvBaseline30d, "ms"],
    [t("估算最大心率", "Estimated max HR"), o.estimatedMaxHrBpm, "bpm"],
    [t("近 30 天睡眠中点", "30-day sleep midpoint"), o.sleepMidpointBaseline30d],
    [t("近 4 周周均有氧运动", "4-week average weekly cardio"), o.weeklyCardioMinutesAvg4w, t("分钟/周", "min/wk")],
  ];
  return rows.flatMap(([label, val, unit]) => (val === undefined ? [] : [kvRow(label, unit ? `${val}${unit === "%" ? "" : " "}${unit}` : String(val))]));
}

interface ProfileState {
  editor?: Editor | null; error?: { message: string; retry?: boolean; validation?: boolean };
  pending?: "save" | "rollback" | "refresh"; selVer: string;
}
const INIT_PROF: ProfileState = { selVer: "" };

export function AppleHealthProfileSection({ connected, reloadKey }: { connected: boolean; reloadKey?: number }) {
  useI18n();
  const [st, setSt] = useState<ProfileState>(INIT_PROF);
  const patch = (p: Partial<ProfileState> | ((c: ProfileState) => ProfileState)) => setSt((c) => (typeof p === "function" ? p(c) : { ...c, ...p }));
  const showError = (c: unknown, canRetry = false) => patch(api.isHealthOwnerError(c)
    ? { editor: undefined, error: { message: api.healthOwnerErrorMessage(), retry: true } }
    : { error: { message: formatRedactedError(c, t("无法访问健康档案。", "Health profile unavailable.")), retry: canRetry } });

  const io = useHealthSectionIo(connected, [reloadKey], async (sig) => {
    patch({ error: undefined });
    try {
      const next = await api.fetchAppleHealthProfile(sig);
      if (sig.aborted || io.refs.current.write) return;
      patch((cur) => {
        if (!next) return { ...cur, editor: null };
        const ed = cur.editor;
        if (!ed || (!ed.conflict && JSON.stringify(ed.draft) === JSON.stringify(openProfile(ed.profile).draft))) return { ...cur, editor: openProfile(next) };
        return {
          ...cur,
          editor: next.subjectiveVersion === ed.profile.subjectiveVersion
            ? { ...ed, profile: next } : { ...ed, conflict: { profile: next, currentSubjectiveVersion: next.subjectiveVersion } },
        };
      });
    } catch (c) { if (!sig.aborted && !io.refs.current.write) showError(c, true); }
  }, () => setSt(INIT_PROF));

  const { editor, error, pending, selVer } = st;
  const upgrade = t("升级中枢后可查看与编辑健康档案。", "Upgrade the Hub to view and edit your health profile.");
  const notice = error && retryAlert(error.message, error.retry ? io.bump : undefined);
  if (!connected) return <p role="status">{t("中枢已离线", "Hub offline")}</p>;
  if (!editor) return notice ?? (editor === null ? <p className="text-sm text-muted">{upgrade}</p> : <Spinner size="sm" aria-label={t("读取健康档案", "Loading health profile")} />);

  const { profile, draft, conflict } = editor, dirty = Object.keys(buildProfilePatch(profile, draft)).length > 1, busy = Boolean(pending);
  const execute = (kind: NonNullable<ProfileState["pending"]>, fn: (sig: AbortSignal) => Promise<P.AppleHealthProfile | null>) =>
    io.runWrite(true, async (sig) => {
      patch({ pending: kind, error: undefined });
      try {
        const next = await fn(sig);
        if (!sig.aborted) patch({ editor: next ? openProfile(next) : null, selVer: "" });
      } catch (c) {
        if (sig.aborted) return;
        if (is409(c)) patch((cur) => ({ ...cur, editor: cur.editor && { ...cur.editor, conflict: (c instanceof api.AppleHealthProfileConflictError ? c.conflict : undefined) ?? "unknown" } }));
        else showError(c);
      }
    }, () => {
      io.refs.current.read?.abort();
      patch({ pending: undefined });
    });

  const save = (overwrite = false) => {
    const invalid = validateDraft(draft);
    if (invalid) return patch({ error: { message: invalid, validation: true } });
    return execute("save", async (sig) => {
      if (!overwrite || !conflict) return api.updateAppleHealthProfile(buildProfilePatch(profile, draft));
      const latest = conflict === "unknown" ? await api.fetchAppleHealthProfile(sig) : conflict.profile;
      if (!latest) throw new Error(upgrade);
      sig.throwIfAborted();
      return api.updateAppleHealthProfile(buildProfilePatch(latest, draft, conflict === "unknown" ? latest.subjectiveVersion : conflict.currentSubjectiveVersion));
    });
  };

  const edit = (fn: (d: ProfileDraft) => ProfileDraft) => {
    if (!io.refs.current.write) patch((cur) => ({ ...cur, error: cur.error?.validation ? undefined : cur.error, editor: cur.editor && { ...cur.editor, draft: fn(cur.editor.draft) } }));
  };
  const patchItem = <K extends "goals" | "injuries">(key: K, id: string, p: Partial<ProfileDraft[K][number]>) =>
    edit((d) => ({ ...d, [key]: d[key].map((x) => (x.id === id ? { ...x, ...p } : x)) }));
  const dropItem = (key: "goals" | "injuries", id: string) => edit((d) => ({ ...d, [key]: d[key].filter((x) => x.id !== id) }));
  const pf = (label: string, key: StrPref, extra?: Partial<FormFieldProps>) => (
    <FormField label={label} value={draft[key]} isDisabled={busy} onChange={(v) => edit((d) => ({ ...d, [key]: v }))} {...extra} />
  );

  const baselines = baselineRows(profile.objective), baseTitle = t("客观基线", "Objective baselines"), commaHint = t("用逗号分隔", "Comma-separated");
  const revs = profile.revisions?.filter((r) => r.version < profile.subjectiveVersion) ?? [], hasVer = revs.some((r) => String(r.version) === selVer);
  const addGoal = () => edit((d) => ({ ...d, goals: [...d.goals, { id: generateClientId("goal"), category: "general_health", status: "active", summary: "", updatedAt: Date.now() }] }));
  const addInj = () => edit((d) => ({
    ...d, injuries: [...d.injuries, { id: generateClientId("injury"), bodyPart: "", status: "active", description: "", contraindications: "", notedAt: new Date().toLocaleDateString("en-CA") }],
  }));

  return (
    <div className="kulo-form-stack">
      {error?.retry && notice}
      <h4 className="kulo-group-title">{baseTitle}</h4>
      <SettingsList label={baseTitle}>
        {baselines.length ? baselines : <div className="kulo-settings-list-row">{t("暂无基线数据", "No baselines yet")}</div>}
      </SettingsList>
      <h4 className="kulo-group-title">{t("主观档案", "Subjective profile")}</h4>
      <h5 className="kulo-item-title">{t("目标", "Goals")}</h5>
      {draft.goals.map((g, i) => (
        <EntryCard key={g.id} title={t(`目标 ${i + 1}`, `Goal ${i + 1}`)} removeAria={t(`移除目标 ${i + 1}`, `Remove goal ${i + 1}`)} busy={busy} onRemove={() => dropItem("goals", g.id)}>
          <div className="kulo-form-grid kulo-form-grid--pair">
            <SelectField label={t("类别", "Category")} value={g.category} isDisabled={busy} options={opts(GOAL_CATS)} onChange={(category) => patchItem("goals", g.id, { category })} />
            <SelectField label={t("目标状态", "Goal status")} value={g.status} isDisabled={busy} options={opts(GOAL_STATS)} onChange={(status) => patchItem("goals", g.id, { status })} />
          </div>
          <FormField label={t("摘要", "Summary")} value={g.summary} maxLength={160} isDisabled={busy} onChange={(summary) => patchItem("goals", g.id, { summary })} />
        </EntryCard>
      ))}
      <Button className="self-start" size="sm" variant="secondary" isDisabled={busy} onPress={addGoal}>{t("添加目标", "Add goal")}</Button>
      <h5 className="kulo-item-title">{t("伤病与禁忌", "Injuries and contraindications")}</h5>
      {draft.injuries.map((inj, i) => (
        <EntryCard key={inj.id} title={t(`伤病 ${i + 1}`, `Injury ${i + 1}`)} removeAria={t(`移除伤病 ${i + 1}`, `Remove injury ${i + 1}`)} busy={busy} onRemove={() => dropItem("injuries", inj.id)}>
          <div className="kulo-form-grid kulo-form-grid--pair">
            <FormField label={t("身体部位", "Body part")} value={inj.bodyPart} isRequired isDisabled={busy} onChange={(bodyPart) => patchItem("injuries", inj.id, { bodyPart })} />
            <SelectField label={t("伤病状态", "Injury status")} value={inj.status} isDisabled={busy} options={opts(INJ_STATS)} onChange={(status) => patchItem("injuries", inj.id, { status })} />
          </div>
          <FormField label={t("禁忌", "Contraindications")} value={inj.contraindications} placeholder={commaHint} isDisabled={busy} onChange={(contraindications) => patchItem("injuries", inj.id, { contraindications })} />
          <FormField label={t("描述", "Description")} value={inj.description} multiline isDisabled={busy} onChange={(description) => patchItem("injuries", inj.id, { description })} />
        </EntryCard>
      ))}
      <Button className="self-start" size="sm" variant="secondary" isDisabled={busy} onPress={addInj}>{t("添加伤病", "Add injury")}</Button>
      {pf(t("训练安排", "Training split"), "trainingSplit")}
      {pf(t("偏好活动", "Preferred activities"), "preferredActivities", { placeholder: commaHint })}
      <div className="kulo-form-grid kulo-form-grid--pair">
        {pf(t("目标就寝时间", "Target bedtime"), "targetBedtime", { placeholder: "HH:MM" })}
        {pf(t("目标起床时间", "Target wake time"), "targetWakeTime", { placeholder: "HH:MM" })}
      </div>
      {pf(t("饮食备注", "Diet notes"), "dietNotes", { multiline: true })}
      {!error?.retry && notice}
      {conflict && (
        <StatusAlert status="warning" action={
          <div className="flex flex-wrap gap-2">
            {actionBtn(t("刷新最新", "Refresh latest"), () => void execute("refresh", api.fetchAppleHealthProfile), { variant: "secondary", isDisabled: busy, isPending: pending === "refresh" })}
            {actionBtn(t("覆盖保存", "Overwrite"), () => void save(true), { variant: "secondary", isDisabled: busy })}
          </div>
        }>
          {t("健康档案已在其他位置修改。你的编辑已保留。", "The profile changed elsewhere. Your edits have been kept.")}
        </StatusAlert>
      )}
      <Button className="self-start" variant="primary" isPending={pending === "save"} isDisabled={!connected || !dirty || busy} onPress={() => void save()}>{t("保存档案", "Save profile")}</Button>
      {revs.length > 0 && (
        <div className="kulo-field-action-row">
          <SelectField label={t("历史版本", "Previous revision")} value={hasVer ? selVer : null} isDisabled={busy} options={revs.map((r) => ({ value: String(r.version), label: `v${r.version} · ${r.changedBy} · ${r.changeSummary}` }))} onChange={(v) => patch({ selVer: v })} />
          <Button variant="secondary" isPending={pending === "rollback"} isDisabled={!connected || !hasVer || busy} onPress={() => void execute("rollback", () => api.rollbackAppleHealthProfile({ targetVersion: Number(selVer), expectedSubjectiveVersion: profile.subjectiveVersion }))}>
            {t("恢复所选版本", "Rollback to version")}
          </Button>
        </div>
      )}
    </div>
  );
}

const DEFAULT_ORIGIN = "https://trains.xunjiapp.cn";
type XAction = "save" | "sync" | "disconnect";
const X_ERR_URL = ["无法使用此训记地址。", "This Xunji URL is unavailable."] as const;
const X_ERR_LIMIT = ["已达训记请求上限，请稍后重试。", "Xunji reached its request limit. Try again later."] as const;
const X_ERR: Record<string, readonly [string, string]> = {
  xunji_auth_failed: ["训记拒绝了此 API 密钥。请重新输入。", "Xunji rejected this API key. Enter a new key."],
  xunji_invalid_url: X_ERR_URL, xunji_ssrf_blocked: X_ERR_URL,
  xunji_rate_limited: X_ERR_LIMIT, xunji_daily_budget_exhausted: X_ERR_LIMIT,
};

function xunjiBadge(s: P.XunjiSyncStatus): { label: string; color: ChipProps["color"] } {
  if (!s.configured) return { label: t("未连接", "Not connected"), color: "default" };
  if (s.authStatus === "reauth_required") return { label: t("需要重新验证", "Reauth required"), color: "warning" };
  if (s.authStatus === "error") return { label: t("错误", "Error"), color: "danger" };
  if (s.backfillInProgress) {
    const { backfillProgressDays: d, backfillTotalDays: tot } = s;
    const suf = d === undefined ? "" : tot === undefined ? t(` · ${d} 天`, ` · ${d} d`) : ` · ${d}/${tot}`;
    return { label: t("回填中", "Backfilling") + suf, color: "accent" };
  }
  return { label: t("已连接", "Connected"), color: "success" };
}

const safeXMsg = (msg: string, key?: string) => P.redactSensitiveText(msg, key ? [key] : []).replace(/xjllm_[\w-]*/gi, "••••");
function xunjiError(cause: unknown, key?: string): string {
  if (cause instanceof KuloApiError) {
    if (api.isHealthOwnerError(cause)) return t("请在受信任的桌面端或中枢主机上管理训记。", "Manage Xunji on a trusted desktop or the Hub host.");
    const pair = X_ERR[cause.code ?? cause.message];
    if (pair) return t(pair[0], pair[1]);
  }
  return safeXMsg(cause instanceof Error ? cause.message : t("无法连接训记。", "Xunji is unavailable."), key);
}

interface TrainState {
  status?: P.XunjiSyncStatus | null; apiKey: string; urlDraft?: string | null;
  error?: { message: string; retry?: boolean }; pending?: XAction | "import";
  impRes?: P.TrainingFileImportResponse; impErr?: string; confirming: boolean;
}
const INIT_TRAIN: TrainState = { apiKey: "", confirming: false };
const AUTH_CLEAR = { status: undefined, apiKey: "", urlDraft: undefined, confirming: false };

export function AppleHealthTrainingSection(p: {
  connected: boolean; healthEnabled: boolean; reloadKey?: number; fallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { locale } = useI18n();
  const [st, setSt] = useState<TrainState>(INIT_TRAIN);
  const refs = useRef({ impReq: null as Promise<P.TrainingFileImportResponse> | null, trigger: null as HTMLElement | null }).current;
  const fileRef = useRef<HTMLInputElement>(null), keyRef = useRef<HTMLInputElement>(null);
  const patch = (u: Partial<TrainState> | ((c: TrainState) => TrainState)) => setSt((c) => (typeof u === "function" ? u(c) : { ...c, ...u }));

  const io = useHealthSectionIo(p.connected, [p.reloadKey], async (sig) => {
    patch({ error: undefined });
    try {
      const status = await api.fetchXunjiSyncStatus(sig);
      if (!sig.aborted) patch({ status });
    } catch (c) {
      if (!sig.aborted) patch({ ...(api.isHealthOwnerError(c) ? AUTH_CLEAR : {}), error: { message: xunjiError(c), retry: true } });
    }
  }, () => {
    refs.impReq = null;
    setSt(INIT_TRAIN);
  });

  const { status, apiKey, urlDraft, error, pending, impRes, impErr, confirming } = st;
  usePolling(io.bump, 2500, { enabled: Boolean(p.connected && status?.backfillInProgress && !pending && !error), pauseWhenHidden: false });

  const origin = status?.boundOrigin;
  const savedOrigin = origin && origin !== DEFAULT_ORIGIN && URL.parse(origin)?.origin === origin && !/xjllm_/i.test(origin) ? origin : null;
  useEffect(() => { patch({ apiKey: "" }); }, [savedOrigin]);
  const customUrl = urlDraft === undefined ? savedOrigin : urlDraft, parsedUrl = customUrl ? URL.parse(customUrl.trim()) : null;
  const badUrl = customUrl !== null && (!parsedUrl || parsedUrl.protocol !== "https:" || Boolean(parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash));
  const busy = Boolean(pending), dis = busy || !p.healthEnabled, importing = pending === "import", importOff = dis || !p.connected;

  const importFile = async (file: File) => {
    if (importOff || io.refs.current.write || refs.impReq) return;
    patch({ pending: "import", impRes: undefined, impErr: undefined });
    const req = (refs.impReq = api.uploadTrainingImportFile(file));
    try {
      const res = await req;
      if (refs.impReq === req) patch({ impRes: res });
    } catch (c) {
      if (refs.impReq === req) patch({ impErr: safeXMsg(c instanceof Error && c.message ? c.message : t("无法导入训练记录。", "Could not import training records.")) });
    } finally {
      if (refs.impReq === req) {
        refs.impReq = null;
        patch({ pending: undefined });
      }
    }
  };

  const execute = (action: XAction) => {
    if (!status || refs.impReq || (action !== "disconnect" && !p.healthEnabled)) return;
    if (action === "save" && (!apiKey.trim() || badUrl)) return;
    return io.runWrite(true, async (sig) => {
      patch({ pending: action, error: undefined, ...(action === "save" ? { apiKey: "" } : {}) });
      try {
        let next: P.XunjiSyncStatus;
        if (action === "save") next = await api.configureXunjiSource({ apiKey: apiKey.trim(), baseUrl: customUrl?.trim() ?? DEFAULT_ORIGIN }, sig);
        else if (action === "disconnect") next = await api.disconnectXunjiSource(sig);
        else {
          const res = await api.syncXunjiSource(undefined, sig);
          next = res.status;
          if (!sig.aborted && !res.ok) {
            patch({ error: { message: res.reason === "workouts_disallowed" ? t("请在同步类别中启用锻炼。", "Enable Workouts in Categories to sync.") : t("未执行同步。", "Sync was skipped.") } });
          }
        }
        if (sig.aborted) return;
        const keepPath = action === "save" && customUrl && parsedUrl?.origin === next.boundOrigin && parsedUrl?.pathname !== "/";
        patch({
          status: next.lastError ? { ...next, lastError: safeXMsg(next.lastError, apiKey) } : next,
          ...(action !== "sync" ? { apiKey: "", urlDraft: keepPath ? customUrl.trim() : undefined } : {}),
        });
      } catch (c) {
        if (!sig.aborted) {
          patch(c instanceof KuloApiError && c.status === 404
            ? { status: null, apiKey: "", urlDraft: undefined }
            : { ...(api.isHealthOwnerError(c) ? AUTH_CLEAR : {}), error: { message: xunjiError(c, apiKey), retry: true } });
        }
      }
    }, () => patch({ pending: undefined, confirming: false }));
  };

  const badge = status && xunjiBadge(status), msg = error?.message ?? (status?.lastError && safeXMsg(status.lastError, apiKey));
  const firstErr = impRes?.errors[0], urlLbl = t("自定义服务地址", "Custom base URL"), impLbl = t("训练记录导入", "Training record import"), xunji = t("训记", "Xunji");

  return (
    <>
      <section className="kulo-form-stack" aria-label={xunji}>
        <h4 className="kulo-group-title">{xunji}</h4>
        {!p.connected ? <span className="text-sm" role="status">{t("中枢已离线", "Hub offline")}</span>
          : status === null ? <span className="text-sm text-muted">{t("升级中枢后可连接训记。", "Upgrade the Hub to connect Xunji.")}</span>
            : !status && !error && <Spinner size="sm" aria-label={t("读取训记状态", "Loading Xunji status")} />}
        {p.connected && status && badge && (
          <>
            <SettingsList label={t("训记连接", "Xunji connection")}>
              <div className="kulo-settings-list-row justify-between">
                <span>{t("连接状态", "Connection status")}</span>
                <Chip size="sm" variant="soft" color={badge.color} role="status">{badge.label}</Chip>
              </div>
              {status.lastSyncedDate && kvRow(t("最近同步日期", "Last synced date"), status.lastSyncedDate)}
              {status.lastSyncAt !== undefined && kvRow(t("上次同步时间", "Last sync"), api.formatHealthTime(status.lastSyncAt, locale))}
              {status.schemaDriftCount > 0 && kvRow(t("未识别字段次数", "Schema drift count"), status.schemaDriftCount)}
              {savedOrigin && kvRow(t("绑定来源", "Bound origin"), savedOrigin)}
              <SwitchRow label={urlLbl} ariaLabel={urlLbl} isSelected={customUrl !== null} isDisabled={dis} onChange={(sel) => patch({ urlDraft: sel ? (savedOrigin ?? "") : null, apiKey: "" })} />
            </SettingsList>
            {customUrl !== null && (
              <FormField label={t("服务地址", "Base URL")} type="url" value={customUrl} isDisabled={dis} isInvalid={Boolean(customUrl) && badUrl} errorMessage={customUrl && badUrl ? t("请输入有效的 HTTPS 地址。", "Enter a valid HTTPS URL.") : undefined} onChange={(v) => patch({ urlDraft: v, apiKey: "" })} />
            )}
            <SecretField label={t("API 密钥", "API key")} inputRef={keyRef} autoComplete="new-password" value={apiKey} onChange={(v) => patch({ apiKey: v })} isDisabled={dis} />
          </>
        )}
        {p.connected && msg && retryAlert(msg, error?.retry ? io.bump : undefined)}
        {p.connected && status && (
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" isDisabled={dis || !apiKey.trim() || badUrl} isPending={pending === "save"} onPress={() => void execute("save")}>{status.configured ? t("保存", "Save") : t("连接", "Connect")}</Button>
            {status.configured && (
              <>
                <Button variant="secondary" isDisabled={dis || !status.enabled} isPending={pending === "sync"} onPress={() => void execute("sync")}>{t("立即同步", "Sync Now")}</Button>
                <Button variant="ghost" isDisabled={busy} onPress={(e) => {
                  refs.trigger = e.target instanceof HTMLElement ? e.target : null;
                  patch({ confirming: true });
                }}>{t("断开连接", "Disconnect")}</Button>
              </>
            )}
          </div>
        )}
        <ConfirmDialog
          open={confirming} title={t("断开训记连接？", "Disconnect Xunji?")} confirmLabel={t("断开连接", "Disconnect")}
          status="danger" isPending={pending === "disconnect"} isConfirmDisabled={!p.connected}
          onCancel={() => patch({ confirming: false })} onConfirm={() => void execute("disconnect")}
          onCloseComplete={() => focusLater(() => [refs.trigger, p.fallbackFocusRef?.current, keyRef.current].find((n) => n?.isConnected)?.focus())}
        />
      </section>
      <SettingsList label={impLbl}>
        <div className="kulo-settings-list-row flex-wrap justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="kulo-group-title">{impLbl}</h4>
            {impRes && <Chip size="sm" variant="soft" color={firstErr ? "warning" : "success"} role="status">{firstErr ? t("有错误", "Completed with errors") : t("导入完成", "Import complete")}</Chip>}
          </div>
          <input ref={fileRef} type="file" accept=".csv,.json,text/csv,application/json" className="hidden" disabled={importOff} onChange={onFilePick((f) => void importFile(f))} />
          <Button variant="secondary" isPending={importing} isDisabled={importOff} onPress={() => fileRef.current?.click()}>{importing ? t("正在导入…", "Importing…") : t("导入 CSV / JSON", "Import CSV / JSON")}</Button>
        </div>
        {impRes && [
          [t("新增训练", "Imported sessions"), impRes.importedSessions], [t("更新训练", "Updated sessions"), impRes.updatedSessions],
          [t("融合锻炼", "Fused workouts"), impRes.fusedWorkouts], [t("错误数", "Errors"), impRes.errors.length],
        ].map(([l, v]) => kvRow(l as string, v as number))}
      </SettingsList>
      {(impErr || firstErr) && (
        <StatusAlert status={impErr ? "danger" : "warning"} title={firstErr?.row !== undefined ? t(`第 ${firstErr.row} 行`, `Row ${firstErr.row}`) : firstErr ? t("记录错误", "Record error") : t("导入失败", "Import failed")}>
          {firstErr ? safeXMsg(firstErr.message) : impErr}
        </StatusAlert>
      )}
    </>
  );
}
