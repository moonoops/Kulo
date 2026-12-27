import { OngoingTaskActionInputSchema, type OngoingTask, type OngoingTaskAction, type OngoingTaskActionInput, type OngoingTaskListResponse } from "@kulo/protocol";
import { KuloApiError, rest } from "../../kulo-api-rest";
import { getLanguage, translate as t } from "../../kulo-i18n";

const PATH = "/api/ongoing-tasks";
const readList = (response: OngoingTaskListResponse) => {
  if (!Array.isArray(response?.tasks)) throw new Error(t("计划列表格式无效", "Invalid plans response"));
  return response.tasks;
};

export async function readOngoingTasks(signal?: AbortSignal) {
  try {
    return readList(await rest.get<OngoingTaskListResponse>(PATH, { signal }));
  } catch (error) {
    if (error instanceof KuloApiError && (error.status === 404 || error.status === 405)) return "legacy" as const;
    throw error;
  }
}

export function independentPlanCount(tasks: OngoingTask[] | "legacy", topicId: string) {
  return tasks === "legacy" ? 0 : tasks.filter((row) => row.topicId === topicId && row.enabled && row.independent).length;
}

export function localDateTime(at: number) {
  const d = new Date(at);
  return new Date(at - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function displayTime(at: number, timezone?: string) {
  const options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short", timeZone: timezone };
  const locale = getLanguage() === "en" ? "en" : "zh-CN";
  try {
    return new Intl.DateTimeFormat(locale, options).format(at);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(at) + " UTC";
  }
}

export function planTrigger(row: Pick<OngoingTask, "source" | "trigger">) {
  const raw = row.trigger;
  // Only shorten exact intervals. A fixed 24 hours need not mean a local calendar day.
  const match = row.source === "ticket" || row.source === "checkin" ? /^每 (\d+) (秒|分钟)$/.exec(raw) : null;
  if (!match) return raw;
  const seconds = Number(match[1]) * (match[2] === "分钟" ? 60 : 1);
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds % 60) return raw;
  const minutes = seconds / 60;
  if (minutes % 60) return t(`每 ${minutes} 分钟`, minutes === 1 ? "Every minute" : `Every ${minutes} minutes`);
  const hours = minutes / 60;
  return t(`每 ${hours} 小时`, hours === 1 ? "Every hour" : `Every ${hours} hours`);
}

export type TaskChoice = OngoingTaskAction | "changeTime";
export function planAction(row: OngoingTask, choice: TaskChoice, value = "", now = Date.now()): OngoingTaskActionInput | undefined {
  const action = choice === "changeTime" ? "reschedule" : choice;
  if (!row.actions.includes(action)) return;
  const input: OngoingTaskActionInput = { id: row.id, version: row.version, action };
  if (choice === "changeTime") {
    if (!row.rescheduleTime) return;
    input.time = value;
  } else if (choice === "reschedule") {
    const at = Date.parse(value);
    // Reject past times and local times normalized across a daylight-saving gap.
    if (!(at > now) || localDateTime(at) !== value) return;
    input.at = at;
  }
  const parsed = OngoingTaskActionInputSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

export async function applyPlanAction(input: OngoingTaskActionInput) {
  return readList(await rest.post<OngoingTaskListResponse>(PATH + "/action", input));
}

export function taskStatus(row: OngoingTask) {
  return {
    active: t("已启用", "Active"), paused: t("已暂停", "Paused"), running: t("执行中", "Running"),
    stopping: t("正在停止", "Stopping"), completed: t("已完成", "Completed"),
    cancelled: t("已取消", "Cancelled"), expired: t("已到期", "Expired"),
  }[row.status];
}

export function taskActionTitle(choice: TaskChoice) {
  return {
    pause: t("暂停计划", "Pause plan"), resume: t("恢复计划", "Resume plan"),
    stop: t("停止本次", "Stop this run"), cancel: t("取消计划", "Cancel plan"),
    archive: t("归档计划", "Archive plan"), restore: t("还原计划", "Restore plan"),
    skip: t("跳过下次", "Skip next run"), reschedule: t("只改下一次", "Change next run"),
    changeTime: t("改整个计划", "Change schedule"),
  }[choice];
}

export function taskActionDescription(row: OngoingTask, choice: TaskChoice) {
  const next = row.resumeAt ? displayTime(row.resumeAt, row.timezone) : row.trigger;
  switch (choice) {
    case "resume": return t(`恢复后，下次执行为 ${next}`, `Next run after resuming · ${next}`);
    case "pause": return t("暂停后续安排和未发送的通知。正在执行的任务可以单独停止。", "Pauses future runs and pending notifications. Stop an active run separately.");
    case "stop": return t("请求停止这次执行，保留下次安排。已执行的操作无法撤回。", "Requests a stop for this run only. Future runs are unchanged. Completed actions cannot be undone.");
    case "cancel": return t("请求停止本次执行，取消所有后续安排。保留历史和最近结果。已执行的操作无法撤回。", "Requests a stop for this run and cancels future runs. History and recent results stay available. Completed actions cannot be undone.");
    case "archive": return row.enabled ? t("归档后仍会按计划运行。", "This task will keep running while archived.") : t("归档不会启用计划。", "Archiving will not enable the plan.");
    case "restore": return t("移回列表，运行状态保持不变。", "Moves back to the list without changing the schedule.");
    case "skip": return t(`仅跳过 ${row.nextRunAt ? displayTime(row.nextRunAt, row.timezone) : row.trigger}，之后按原计划运行。`, "Only the next run is skipped. Later runs are unchanged.");
    default: return row.trigger;
  }
}
