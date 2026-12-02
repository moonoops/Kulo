import { useEffect, useRef, useState } from "react";
import { Alert, Button, Input, Label, ListBox, Select, Spinner, TextArea, TextField } from "@heroui/react";
import {
  ProfileGoalItemSchema, ProfileInjuryItemSchema, redactSensitiveText,
  type AppleHealthProfile, type AppleHealthProfileConflict, type AppleHealthProfilePatchRequest,
  type HealthProfileObjective, type ProfileGoalItem, type ProfileInjuryItem,
} from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { AppleHealthProfileConflictError, fetchAppleHealthProfile, rollbackAppleHealthProfile, updateAppleHealthProfile } from "./health-api";
import { SettingsList } from "./settings-layout";

type DraftInjury = Omit<ProfileInjuryItem, "contraindications"> & { contraindications: string };
export interface ProfileDraft {
  goals: ProfileGoalItem[];
  injuries: DraftInjury[];
  trainingSplit: string;
  preferredActivities: string;
  targetBedtime: string;
  targetWakeTime: string;
  dietNotes: string;
}
type Conflict = Pick<AppleHealthProfileConflict, "profile" | "currentSubjectiveVersion"> | "unknown";
type Editor = { profile: AppleHealthProfile; draft: ProfileDraft; conflict?: Conflict };

function openProfile(profile: AppleHealthProfile): Editor {
  const s = profile.subjective;
  return { profile, draft: {
    goals: s.goals,
    injuries: s.injuries.map((injury) => ({ ...injury, contraindications: injury.contraindications.join(", ") })),
    trainingSplit: s.trainingSplit ?? "", preferredActivities: s.preferredActivities.join(", "),
    targetBedtime: s.sleepPreference?.targetBedtime ?? "", targetWakeTime: s.sleepPreference?.targetWakeTime ?? "",
    dietNotes: s.dietNotes ?? "",
  } };
}

function commaList(text: string, previous: string[]) {
  // A stored activity or contraindication can itself contain a comma.
  return text === previous.join(", ") ? previous : text.split(/[,，]/u).map((item) => item.trim()).filter(Boolean);
}

function elementDiff<T extends { id: string }, K extends Exclude<keyof T, "id">>(
  original: T[], edited: T[], fields: readonly K[],
) {
  const remaining = new Map(original.map((item) => [item.id, item]));
  const add: T[] = [];
  const update: { id: string; patch: Partial<Pick<T, K>> }[] = [];
  for (const item of edited) {
    const previous = remaining.get(item.id);
    if (!previous) { add.push(item); continue; }
    remaining.delete(item.id);
    const patch: Partial<Pick<T, K>> = {};
    for (const key of fields) {
      if (JSON.stringify(item[key]) !== JSON.stringify(previous[key])) patch[key] = item[key];
    }
    if (Object.keys(patch).length) update.push({ id: item.id, patch });
  }
  if (!add.length && !update.length && !remaining.size) return undefined;
  return {
    ...(add.length ? { add } : {}), ...(update.length ? { update } : {}),
    ...(remaining.size ? { removeIds: [...remaining.keys()] } : {}),
  };
}

export function buildProfilePatch(base: AppleHealthProfile, draft: ProfileDraft, expectedVersion = base.subjectiveVersion): AppleHealthProfilePatchRequest {
  const s = base.subjective;
  const patch: AppleHealthProfilePatchRequest = { expectedSubjectiveVersion: expectedVersion };
  const goals = elementDiff(s.goals, draft.goals, ["category", "status", "summary"]);
  if (goals) patch.goals = goals;
  const originalInjuries = new Map(s.injuries.map((item) => [item.id, item]));
  const editedInjuries = draft.injuries.map((item) => ({
    ...item, contraindications: commaList(item.contraindications, originalInjuries.get(item.id)?.contraindications ?? []),
  }));
  const injuries = elementDiff(s.injuries, editedInjuries, ["bodyPart", "status", "description", "contraindications"]);
  if (injuries) patch.injuries = injuries;
  for (const key of ["trainingSplit", "dietNotes"] as const) {
    if (draft[key] !== (s[key] ?? "")) patch[key] = draft[key] || null;
  }
  const activities = commaList(draft.preferredActivities, s.preferredActivities);
  if (JSON.stringify(activities) !== JSON.stringify(s.preferredActivities)) patch.preferredActivities = activities;
  if (draft.targetBedtime !== (s.sleepPreference?.targetBedtime ?? "") || draft.targetWakeTime !== (s.sleepPreference?.targetWakeTime ?? "")) {
    const sleep = { ...s.sleepPreference };
    for (const key of ["targetBedtime", "targetWakeTime"] as const) {
      if (draft[key]) sleep[key] = draft[key];
      else delete sleep[key];
    }
    patch.sleepPreference = Object.keys(sleep).length ? sleep : null;
  }
  return patch;
}

function validationError(draft: ProfileDraft) {
  const injury = draft.injuries.findIndex((item) => !item.bodyPart.trim());
  if (injury >= 0) return t(`请填写伤病 ${injury + 1} 的身体部位。`, `Enter a body part for injury ${injury + 1}.`);
  if ([draft.targetBedtime, draft.targetWakeTime].some((time) => time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    return t("睡眠时间须使用 HH:MM 格式。", "Enter sleep times in HH:MM format.");
  }
  if (draft.goals.some((goal) => goal.summary.length > 160)) return t("目标摘要最多 160 字。", "Limit goal summaries to 160 characters.");
}

function todayIsoDate() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

function elementId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, "0")).join("");
}

const sexLabels: Record<NonNullable<HealthProfileObjective["biologicalSex"]>, [string, string]> = {
  female: ["女", "Female"], male: ["男", "Male"], other: ["其他", "Other"], not_set: ["未设置", "Not set"],
};
function baselineRows(o: HealthProfileObjective) {
  const rows: [string, string | number | undefined, string?][] = [
    [t("出生年份", "Birth year"), o.birthYear], [t("生理性别", "Biological sex"), o.biologicalSex && t(...sexLabels[o.biologicalSex])],
    [t("身高", "Height"), o.latestHeightCm, "cm"], [t("体重", "Weight"), o.latestWeightKg, "kg"],
    [t("体脂率", "Body fat"), o.latestBodyFatPct, "%"], ["BMI", o.latestBmi],
    [t("近 30 天静息心率", "30-day resting HR"), o.rhrBaseline30d, "bpm"],
    [t("近 30 天心率变异性", "30-day HRV"), o.hrvBaseline30d, "ms"],
    [t("估算最大心率", "Estimated max HR"), o.estimatedMaxHrBpm, "bpm"],
    [t("近 30 天睡眠中点", "30-day sleep midpoint"), o.sleepMidpointBaseline30d],
    [t("近 4 周周均有氧运动", "4-week average weekly cardio"), o.weeklyCardioMinutesAvg4w, t("分钟/周", "min/wk")],
  ];
  return rows.flatMap(([label, value, unit]) => value === undefined ? [] : [
    <div key={label} className="kulo-settings-list-row justify-between">
      <span>{label}</span>
      <span className="tabular-nums">{unit ? `${value}${unit === "%" ? "" : " "}${unit}` : String(value)}</span>
    </div>,
  ]);
}

const optionLabels: Record<ProfileGoalItem["category"] | ProfileGoalItem["status"] | ProfileInjuryItem["status"], [string, string]> = {
  fat_loss: ["减脂", "Fat loss"], muscle_gain: ["增肌", "Muscle gain"], endurance: ["耐力", "Endurance"],
  sleep: ["睡眠", "Sleep"], general_health: ["整体健康", "General health"], rehab: ["康复", "Rehabilitation"],
  active: ["进行中", "Active"], achieved: ["已达成", "Achieved"], paused: ["已暂停", "Paused"],
  recovering: ["恢复中", "Recovering"], resolved: ["已康复", "Resolved"],
};
function options<K extends keyof typeof optionLabels>(keys: readonly K[]): [K, string][] {
  return keys.map((key) => {
    const [chinese, english] = optionLabels[key];
    return [key, t(chinese, english)];
  });
}

export function AppleHealthProfileSection({ connected, reloadKey }: { connected: boolean; reloadKey?: number }) {
  const { t } = useI18n();
  const [editor, setEditor] = useState<Editor | null>();
  const [error, setError] = useState<{ message: string; retry?: boolean; validation?: boolean }>();
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState<"save" | "rollback" | "refresh">();
  const [selectedVersion, setSelectedVersion] = useState("");
  const read = useRef<AbortController | null>(null);
  const operation = useRef<AbortController | null>(null);

  function showError(cause: unknown, canRetry = false) {
    if (cause instanceof KuloApiError && (cause.status === 401 || cause.status === 403)) {
      setEditor(undefined);
      const message = t("请使用受信任的桌面端或主机管理 Apple 健康。", "Open Apple Health settings on a trusted desktop or the Hub host.");
      setError({ message, retry: true });
    } else {
      const message = cause instanceof Error ? cause.message : t("无法访问健康档案。", "Health profile unavailable.");
      setError({ message: redactSensitiveText(message), retry: canRetry });
    }
  }

  useEffect(() => {
    if (!connected) { setEditor(undefined); setError(undefined); setPending(undefined); setSelectedVersion(""); }
    return () => { operation.current?.abort(); operation.current = null; };
  }, [connected]);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    read.current = controller;
    setError(undefined);
    void fetchAppleHealthProfile(controller.signal).then((next) => {
      if (controller.signal.aborted || operation.current) return;
      setEditor((current) => {
        if (!next) return null;
        if (!current) return openProfile(next);
        const untouched = JSON.stringify(current.draft) === JSON.stringify(openProfile(current.profile).draft);
        if (!current.conflict && untouched) return openProfile(next);
        if (next.subjectiveVersion === current.profile.subjectiveVersion) return { ...current, profile: next };
        return { ...current, conflict: { profile: next, currentSubjectiveVersion: next.subjectiveVersion } };
      });
    }).catch((cause) => { if (!controller.signal.aborted && !operation.current) showError(cause, true); });
    return () => controller.abort();
  }, [connected, reloadKey, retry]);

  const upgrade = t("升级中枢后可查看与编辑健康档案。", "Upgrade the Hub to view and edit your health profile.");
  const notice = error && <Alert status="warning" role="alert"><Alert.Content><Alert.Description>{error.message}</Alert.Description></Alert.Content>
    {error.retry && <Button size="sm" variant="secondary" onPress={() => setRetry((n) => n + 1)}>{t("重试", "Retry")}</Button>}
  </Alert>;
  if (!connected) return <p role="status">{t("中枢已离线", "Hub offline")}</p>;
  if (!editor) return notice ?? (editor === null ? <p className="text-sm text-muted">{upgrade}</p>
    : <Spinner size="sm" aria-label={t("读取健康档案", "Loading health profile")} />);

  const { profile, draft, conflict } = editor;
  const dirty = Object.keys(buildProfilePatch(profile, draft)).length > 1;
  const saving = pending === "save";
  const rollingBack = pending === "rollback";
  const refreshing = pending === "refresh";
  const busy = Boolean(pending);
  async function execute(kind: NonNullable<typeof pending>, action: (signal: AbortSignal) => Promise<AppleHealthProfile | null>) {
    if (!connected || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    read.current?.abort();
    setPending(kind);
    setError(undefined);
    try {
      const next = await action(controller.signal);
      if (!controller.signal.aborted) {
        setEditor(next ? openProfile(next) : null);
        setSelectedVersion("");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && cause.status === 409) {
        const latest = cause instanceof AppleHealthProfileConflictError ? cause.conflict : undefined;
        setEditor((current) => current && { ...current, conflict: latest ?? "unknown" });
      } else showError(cause);
    } finally {
      if (operation.current === controller) {
        // A parent reload begun during this edit may still return the pre-write version.
        read.current?.abort();
        operation.current = null;
        setPending(undefined);
      }
    }
  }

  function save(overwrite = false) {
    const invalid = validationError(draft);
    if (invalid) { setError({ message: invalid, validation: true }); return; }
    return execute("save", async (signal) => {
      if (!overwrite || !conflict) return updateAppleHealthProfile(buildProfilePatch(profile, draft));
      const latest = conflict === "unknown" ? await fetchAppleHealthProfile(signal) : conflict.profile;
      if (!latest) throw new Error(upgrade);
      signal.throwIfAborted();
      const version = conflict === "unknown" ? latest.subjectiveVersion : conflict.currentSubjectiveVersion;
      return updateAppleHealthProfile(buildProfilePatch(latest, draft, version));
    });
  }

  function edit(change: (current: ProfileDraft) => ProfileDraft) {
    if (operation.current) return;
    if (error?.validation) setError(undefined);
    setEditor((current) => current && { ...current, draft: change(current.draft) });
  }
  function editGoal(id: string, patch: Partial<ProfileGoalItem>) {
    edit((d) => ({ ...d, goals: d.goals.map((g) => g.id === id ? { ...g, ...patch } : g) }));
  }
  function editInjury(id: string, patch: Partial<DraftInjury>) {
    edit((d) => ({ ...d, injuries: d.injuries.map((i) => i.id === id ? { ...i, ...patch } : i) }));
  }
  function textField(label: string, value: string, onChange: (value: string) => void,
    opts: { multiline?: boolean; required?: boolean; maxLength?: number; placeholder?: string } = {}) {
    return <TextField className="kulo-form-field" variant="secondary" value={value} onChange={onChange} isRequired={opts.required} isDisabled={busy}>
      <Label>{label}</Label>
      {opts.multiline ? <TextArea className="scrollbar" rows={2} /> : <Input maxLength={opts.maxLength} placeholder={opts.placeholder} />}
    </TextField>;
  }
  function selectField<K extends string>(label: string, value: K | null, choices: [K, string][], onChange: (value: K) => void) {
    return <Select className="kulo-form-field" variant="secondary" value={value} isDisabled={busy} onChange={(key) => {
      const match = choices.find(([id]) => id === key);
      if (match) onChange(match[0]);
    }}>
      <Label>{label}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
      <Select.Popover><ListBox>{choices.map(([id, name]) => (
        <ListBox.Item key={id} id={id} textValue={name}>{name}<ListBox.ItemIndicator /></ListBox.Item>
      ))}</ListBox></Select.Popover>
    </Select>;
  }
  function preference(
    key: Exclude<keyof ProfileDraft, "goals" | "injuries">, label: string, opts?: Parameters<typeof textField>[3],
  ) {
    return textField(label, draft[key], (value) => edit((d) => ({ ...d, [key]: value })), opts);
  }
  const baselines = baselineRows(profile.objective);
  const commaHint = { placeholder: t("用逗号分隔", "Comma-separated") };
  const revisions = profile.revisions?.filter((rev) => rev.version < profile.subjectiveVersion) ?? [];
  const hasVersion = revisions.some((rev) => String(rev.version) === selectedVersion);
  return <div className="kulo-form-stack">
    {error?.retry && notice}
    <h4 className="kulo-group-title">{t("客观基线", "Objective baselines")}</h4>
    <SettingsList label={t("客观基线", "Objective baselines")}>{baselines.length ? baselines
      : <div className="kulo-settings-list-row">{t("暂无基线数据", "No baselines yet")}</div>}</SettingsList>
    <h4 className="kulo-group-title">{t("主观档案", "Subjective profile")}</h4>
    <h5 className="kulo-item-title">{t("目标", "Goals")}</h5>
    {draft.goals.map((goal, index) => <fieldset key={goal.id} className="kulo-form-stack">
      <legend className="kulo-item-title">{t(`目标 ${index + 1}`, `Goal ${index + 1}`)}</legend>
      <div className="kulo-form-grid kulo-form-grid--pair">
        {selectField(t("类别", "Category"), goal.category, options(ProfileGoalItemSchema.shape.category.options), (category) => editGoal(goal.id, { category }))}
        {selectField(t("目标状态", "Goal status"), goal.status, options(ProfileGoalItemSchema.shape.status.options), (status) => editGoal(goal.id, { status }))}
      </div>
      {textField(t("摘要", "Summary"), goal.summary, (summary) => editGoal(goal.id, { summary }), { maxLength: 160 })}
      <Button className="self-start" size="sm" variant="ghost" isDisabled={busy} aria-label={t(`移除目标 ${index + 1}`, `Remove goal ${index + 1}`)}
        onPress={() => edit((d) => ({ ...d, goals: d.goals.filter((item) => item.id !== goal.id) }))}>{t("移除", "Remove")}</Button>
    </fieldset>)}
    <Button className="self-start" size="sm" variant="secondary" isDisabled={busy} onPress={() => {
      const goal: ProfileGoalItem = { id: elementId(), category: "general_health", status: "active", summary: "", updatedAt: Date.now() };
      edit((d) => ({ ...d, goals: [...d.goals, goal] }));
    }}>{t("添加目标", "Add goal")}</Button>
    <h5 className="kulo-item-title">{t("伤病与禁忌", "Injuries and contraindications")}</h5>
    {draft.injuries.map((injury, index) => <fieldset key={injury.id} className="kulo-form-stack">
      <legend className="kulo-item-title">{t(`伤病 ${index + 1}`, `Injury ${index + 1}`)}</legend>
      <div className="kulo-form-grid kulo-form-grid--pair">
        {textField(t("身体部位", "Body part"), injury.bodyPart, (bodyPart) => editInjury(injury.id, { bodyPart }), { required: true })}
        {selectField(t("伤病状态", "Injury status"), injury.status, options(ProfileInjuryItemSchema.shape.status.options), (status) => editInjury(injury.id, { status }))}
      </div>
      {textField(t("禁忌", "Contraindications"), injury.contraindications, (contraindications) => editInjury(injury.id, { contraindications }), commaHint)}
      {textField(t("描述", "Description"), injury.description, (description) => editInjury(injury.id, { description }), { multiline: true })}
      <Button className="self-start" size="sm" variant="ghost" isDisabled={busy} aria-label={t(`移除伤病 ${index + 1}`, `Remove injury ${index + 1}`)}
        onPress={() => edit((d) => ({ ...d, injuries: d.injuries.filter((item) => item.id !== injury.id) }))}>{t("移除", "Remove")}</Button>
    </fieldset>)}
    <Button className="self-start" size="sm" variant="secondary" isDisabled={busy} onPress={() => {
      const injury: DraftInjury = { id: elementId(), bodyPart: "", status: "active", description: "", contraindications: "", notedAt: todayIsoDate() };
      edit((d) => ({ ...d, injuries: [...d.injuries, injury] }));
    }}>{t("添加伤病", "Add injury")}</Button>
    {preference("trainingSplit", t("训练安排", "Training split"))}
    {preference("preferredActivities", t("偏好活动", "Preferred activities"), commaHint)}
    <div className="kulo-form-grid kulo-form-grid--pair">
      {preference("targetBedtime", t("目标就寝时间", "Target bedtime"), { placeholder: "HH:MM" })}
      {preference("targetWakeTime", t("目标起床时间", "Target wake time"), { placeholder: "HH:MM" })}
    </div>
    {preference("dietNotes", t("饮食备注", "Diet notes"), { multiline: true })}
    {!error?.retry && notice}
    {conflict && <Alert status="warning" role="alert">
      <Alert.Content><Alert.Description>
        {t("健康档案已在其他位置修改。你的编辑已保留。", "The profile changed elsewhere. Your edits have been kept.")}
      </Alert.Description></Alert.Content>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" isDisabled={busy} isPending={refreshing} onPress={() => void execute("refresh", fetchAppleHealthProfile)}>
          {t("刷新最新", "Refresh latest")}
        </Button>
        <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => void save(true)}>{t("覆盖保存", "Overwrite")}</Button>
      </div>
    </Alert>}
    <Button className="self-start" variant="primary" isPending={saving} isDisabled={!connected || !dirty || saving || rollingBack || refreshing}
      onPress={() => void save()}>{t("保存档案", "Save profile")}</Button>
    {revisions.length > 0 && <div className="kulo-field-action-row">
      {selectField(t("历史版本", "Previous revision"), hasVersion ? selectedVersion : null,
        revisions.map((r) => [String(r.version), `v${r.version} · ${r.changedBy} · ${r.changeSummary}`]), setSelectedVersion)}
      <Button variant="secondary" isPending={rollingBack} isDisabled={!connected || !hasVersion || busy} onPress={() => void execute("rollback", () =>
        rollbackAppleHealthProfile({ targetVersion: Number(selectedVersion), expectedSubjectiveVersion: profile.subjectiveVersion }))}>
        {t("恢复所选版本", "Rollback to version")}
      </Button>
    </div>}
  </div>;
}
