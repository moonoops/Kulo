import type { KuloLanguage, LiveStreamState, ToolActionMeta, ToolActionStatus } from "@kulo/protocol";
import { translate } from "../../kulo-i18n";

export const LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS = 5;
export interface LiveWaitStatus { label: string | null; elapsedSuffix: string | null }
export interface BilingualActionPhrase { running: readonly [zh: string, en: string]; done: readonly [zh: string, en: string] }

const RAW_LINES = `
kulo_dispatch|派发任务|Dispatching task
kulo_steer|更新任务指令|Updating task
kulo_stop|正在更新任务状态|Updating task status|停止任务|Stopped task
kulo_close|正在更新任务状态|Updating task status|收口任务|Closed task
kulo_status|查看任务状态|Checking task status
kulo_report|汇报进展|Reporting progress
kulo_inspect|正在查看任务状态|Checking task status|检查任务详情|Inspected task
kulo_task_board|查看任务看板|Checking task board
kulo_inspect_staged_diff|审查改动|Reviewing diff
kulo_inspect_asset|检查产物|Inspecting asset
kulo_apply_staged_changes|应用工作区修改|Applying workspace changes
web_search|正在搜索|Searching|搜索网页|Searched web
web_fetch|读取网页|Reading webpage
kulo_browser|操作浏览器|Using browser
browser_observe|查看网页|Inspecting webpage
browser_interact|操作浏览器|Interacting with browser
kulo_desktop|操作桌面|Using desktop
desktop_observe|查看桌面|Inspecting desktop
computer_devices|查看可用设备|Checking available devices
computer_request_user|正在等待你在预览中完成操作|Waiting for you in preview|等待你在预览中完成操作|Requested your help in preview
memory_access|访问记忆|Accessing memory
memory_recall|检索记忆|Searching memory
memory_retain|保存记忆|Saving memory
memory_forget|清理记忆|Removing memory
kulo_history_search|搜索历史记录|Searching history
kulo_history_read|查阅历史记录|Reading history
read|读取文件|Reading file
write|正在编辑文件|Editing file|写入文件|Wrote file
edit|编辑文件|Editing file
bash|执行命令|Running command
kulo_host_action|正在执行命令|Running command|执行本机命令|Ran host command
kulo_host_action_inspect|诊断本机状态|Inspecting host
kulo_host_action_decide|审批本机操作|Deciding host action
tool_search|准备工具|Preparing tools
kulo_skill_read|正在准备工具|Preparing tools|读取技能说明|Read skill guide
kulo_generate_image|生成图片|Generating image
kulo_synthesize_speech|合成语音|Synthesizing speech
kulo_lark_bridge|访问飞书|Accessing Feishu
lark_list_chats|查看飞书会话|Listing Feishu chats
lark_read_chat|查阅飞书消息|Reading Feishu chat
lark_search_messages|搜索飞书消息|Searching Feishu messages
lark_propose_reply|草拟飞书回复|Drafting Feishu reply
lark_configure|配置飞书连接|Configuring Feishu
lark_sync_now|同步飞书消息|Syncing Feishu
kulo_spark_mail|访问邮件|Accessing mail
spark_mail_read|查阅邮件|Reading mail
spark_mail_propose_draft|草拟邮件回复|Drafting email reply
kulo_home_assistant|操作智能家居|Using smart home
home_assistant_read|查看智能家居状态|Checking smart home
home_assistant_write|控制智能家居|Controlling smart home
home_assistant_confirm|提交家居确认|Proposing smart home action
kulo_connections|查看可用连接|Listing connections
connection_read|查阅连接资料|Reading via connection
connection_use|调用外部连接|Using connection
kulo_connection_request|申请连接权限|Requesting connection access
kulo_connection_decide|处理连接授权|Deciding connection access
kulo_projects_read|查看目录信息|Checking folder details
kulo_projects_write|更新目录信息|Updating folder details
kulo_settings_read|查看设置|Checking settings
kulo_settings_update|更新设置|Updating settings
kulo_assistant_digests|查看通知摘要|Reading notification digests
kulo_assistant_event_read|查阅通知原文|Reading notification details
kulo_assistant_read|查看助理状态|Checking assistant status
kulo_assistant_configure|配置个人助理|Configuring assistant
assistant_watch_read|查看关注规则|Listing watch rules
assistant_watch_write|更新关注规则|Updating watch rules
kulo_soul_read|查阅 SOUL.md|Reading SOUL.md
kulo_soul_propose|提议修改 SOUL.md|Proposing SOUL.md changes
kulo_proactive_preferences_read|查看主动提醒偏好|Reading reminder preferences
kulo_proactive_preferences_write|更新主动提醒偏好|Updating reminder preferences
kulo_ui_show|展示交互卡片|Showing card
kulo_ui_update|更新交互卡片|Updating card
kulo_ui_diagram|生成图表|Creating diagram
kulo_publish_asset|发送文件|Publishing asset
kulo_ticket_ask_user|正在等待你的确认|Asking for confirmation|等待确认|Asked for confirmation
kulo_external_permission|处理外部权限|Handling permission
generic_action|执行操作|Running action
`.trim().split("\n");

const parsePairs = (s: string): Record<string, string> => Object.fromEntries(s.split(" ").map((p) => p.split(":")));
const ALIASES = parsePairs("kulo_tasks:kulo_status kulo_report_progress:kulo_report kulo_messages:kulo_assistant_digests kulo_schedule:assistant_watch_write search_web:web_search kulo_memory:memory_access kulo_memory_recall:memory_recall kulo_memory_retain:memory_retain browser_devices:computer_devices desktop_devices:computer_devices browser_request_user:computer_request_user desktop_request_user:computer_request_user request_user:computer_request_user");
const IRREG = parsePairs("Reading:Read Running:Ran Showing:Shown Using:Used Updating:Updated Saving:Saved Removing:Removed Preparing:Prepared Generating:Generated Synthesizing:Synthesized Configuring:Configured Proposing:Proposed Deciding:Decided Creating:Created Handling:Handled Applying:Applied Controlling:Controlled");
const toPast = (en: string) => en.replace(/^(\w+)/, (w) => (Object.hasOwn(IRREG, w) ? IRREG[w]! : w.endsWith("ing") ? `${w.slice(0, -3)}ed` : w));

const baseLabels: Record<string, BilingualActionPhrase> = Object.fromEntries(RAW_LINES.map((line) => {
  const [k, a, b, c, d] = line.split("|") as [string, string, string, string?, string?];
  return [k, c ? { running: [a, b], done: [c, d!] } : { running: [`正在${a}`, b], done: [a, toPast(b)] }];
}));
export const TOOL_ACTION_LABELS: Readonly<Record<string, BilingualActionPhrase>> = {
  ...baseLabels,
  ...Object.fromEntries(Object.entries(ALIASES).map(([k, target]) => [k, baseLabels[target]!])),
};

const pick = (zh: string, en: string, lang?: KuloLanguage) => (lang ? (lang === "en" ? en : zh) : translate(zh, en));
const ownLabel = (key: string | undefined) => (key && Object.hasOwn(TOOL_ACTION_LABELS, key) ? TOOL_ACTION_LABELS[key] : undefined);

export function resolveToolActionLabel({ name, actionMeta, running, language }: {
  name: string; actionMeta?: Pick<ToolActionMeta, "labelKey" | "status">; running?: boolean; language?: KuloLanguage;
}): string {
  const entry = ownLabel(actionMeta?.labelKey) ?? ownLabel(name) ?? TOOL_ACTION_LABELS.generic_action!;
  const [zh, en] = (running ?? actionMeta?.status === "running") ? entry.running : entry.done;
  return pick(zh, en, language);
}

export const formatReadSummaryLabel = (count: number, language?: KuloLanguage): string =>
  pick(`已查阅 ${count} 项资料`, count === 1 ? "Checked 1 source" : `Checked ${count} sources`, language);

const STATUS_LABELS: Partial<Record<ToolActionStatus, readonly [string, string]>> = {
  running: ["执行中", "Running"], error: ["失败", "Failed"], awaiting_confirm: ["待确认", "Awaiting confirmation"],
};
export const resolveToolActionStatusLabel = (status: ToolActionStatus, language?: KuloLanguage): string | null =>
  Object.hasOwn(STATUS_LABELS, status) && STATUS_LABELS[status] ? pick(STATUS_LABELS[status][0], STATUS_LABELS[status][1], language) : null;

export function resolveLiveWaitStatus(live: LiveStreamState, opts: { elapsedSeconds?: number; showProcess?: boolean; language?: KuloLanguage } = {}): LiveWaitStatus {
  const tr = (zh: string, en: string) => pick(zh, en, opts.language);
  if (live.retrying) return { label: tr(`模型响应异常，正在重试（第 ${live.retrying.attempt} 次）…`, `Model response failed. Retrying (attempt ${live.retrying.attempt})…`), elapsedSuffix: null };
  if (live.activeTools.length) {
    const active = live.activeTools.at(-1)!;
    const base = resolveToolActionLabel({ name: active.name, actionMeta: active.actionMeta, running: true, language: opts.language });
    const detail = active.actionMeta?.targetLabel?.trim();
    return { label: opts.showProcess && detail ? `${base} · ${detail}` : `${base}…`, elapsedSuffix: null };
  }
  if (live.streamingThinking?.trim()) return { label: tr("正在思考…", "Thinking…"), elapsedSuffix: null };
  const elapsed = opts.elapsedSeconds ?? 0;
  if (elapsed >= LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS) {
    const s = Math.floor(elapsed);
    return { label: tr("等待模型响应", "Waiting for model"), elapsedSuffix: tr(`（${s}s）`, ` (${s}s)`) };
  }
  return { label: null, elapsedSuffix: null };
}
