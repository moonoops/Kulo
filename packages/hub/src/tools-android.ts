import { signedEnd } from "./turn-context.js";
import { createHash } from "node:crypto";
import { defineExtension, defineTool, GenerationTask, hook, type JsonObject, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { compile, equal, unsafe, type Schema } from "@earendil-works/pi-schema";
import {
  ANDROID_INITIAL_ACTION_TOOLS, ANDROID_INITIAL_TOOLS, ANDROID_TOOL_CATALOG,
  androidOperationPolicy, isAndroidArgs, isAndroidRequest, isAndroidResult,
  type AndroidAction, type AndroidRequest, type AndroidResult, type AndroidToolDefinition,
} from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";

export interface AndroidToolScope {
  ticketId: string; conversationId: number; runEpoch: number; deviceIds: readonly string[]; readOnly: boolean; assertActive(): Promise<void>;
}
export interface StagedAndroidAssetSummary { id: string; name: string; mimeType: string }
export interface AndroidResolvedAssets { images: NonNullable<ToolExecutionResult["output"]>; stagedAssets: StagedAndroidAssetSummary[] }
export interface AndroidToolsOptions {
  hubId(): string; scope(api: ToolExecutionApi): Promise<AndroidToolScope>;
  execute(envId: string, request: AndroidRequest, signal?: AbortSignal): Promise<AndroidResult>;
  resolveInput?(scope: AndroidToolScope & { deviceId: string }, action: AndroidAction, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  resolveAssets?(scope: AndroidToolScope & { deviceId: string; supportsImages: boolean; stageForUser?: boolean }, result: AndroidResult): Promise<NonNullable<ToolExecutionResult["output"]> | AndroidResolvedAssets>;
}

type AndroidArgs = Record<string, unknown> & { device_id?: string; stage_for_user?: boolean };

export function androidOperationId(
  s: Pick<AndroidToolScope, "ticketId" | "conversationId" | "runEpoch">,
  api: Pick<ToolExecutionApi, "taskId" | "callId" | "conversationId">,
  action: AndroidAction, deviceId: string, opts?: { stageForUser?: boolean },
): string {
  if (api.taskId === undefined || typeof api.callId !== "string" || !api.callId || Number(api.conversationId) !== s.conversationId) {
    throw new Error("Android operation has no stable Pi tool identity");
  }
  const parts: unknown[] = [s.ticketId, s.conversationId, s.runEpoch, String(api.taskId), api.callId, action, deviceId, ...(opts?.stageForUser ? ["stage_for_user"] : [])];
  return "android-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const paramsFor = (def: AndroidToolDefinition): Schema<AndroidArgs> => unsafe<AndroidArgs>({
  ...def.parameters,
  properties: {
    ...def.parameters.properties,
    device_id: { type: "string", minLength: 1, maxLength: 100, description: "Target phone ID (omit when single phone; required when multiple)." },
    ...(def.action === "screen" ? {
      stage_for_user: { type: "boolean", description: "设为 true 时自动截取无编号角标的高清纯净截图（自动启用 image=true、marks=false）并直接暂存为待交付用户的附件；纯文本模型也可调用。" },
    } : {}),
  },
  additionalProperties: false,
});

const KEEP_FIELDS = "screen packageName appLabel foregroundVerified attachment attachments writeProtectedCategory afterScreenError secureScreenDetected possibleSecureScreen".split(" ");
const SCREEN_TOOLS = new Set("android_screen android_tap android_type android_scroll android_key android_tap_xy android_open android_collect android_wait_for android_gesture".split(" "));

function formatOut(r: AndroidResult, deviceId: string): NonNullable<ToolExecutionResult["output"]> {
  const enc = JSON.stringify({ deviceId, ...r });
  if (enc.length <= 64_000) return [{ type: "text", text: enc }];
  const keep: Record<string, unknown> = {};
  if (isRecord(r.data)) {
    for (const k of KEEP_FIELDS) if (r.data[k] !== undefined) keep[k] = r.data[k];
    if (typeof r.data.text === "string") keep.text = r.data.text.slice(0, 48_000);
  }
  return [{ type: "text", text: JSON.stringify(compact({
    deviceId, version: r.version, operationId: r.operationId, ticketId: r.ticketId, runEpoch: r.runEpoch,
    action: r.action, status: r.status, error: r.error, truncated: true,
    data: Object.keys(keep).length ? keep : JSON.stringify(r.data ?? null).slice(0, 56_000),
  })) }];
}

function foldScreen(t: Record<string, unknown>) {
  let ch = false;
  const sid = typeof t.screen === "string" ? t.screen : "?";
  if (typeof t.text === "string" && t.text.length > 160) {
    const pkg = typeof t.packageName === "string" && t.packageName ? ` (${t.packageName})` : "";
    const v = typeof t.verdict === "string" && t.verdict ? ` | ${t.verdict}` : "";
    t.text = `[folded screen ${sid}${pkg}${v}; ${t.text.length} chars omitted]`; ch = true;
  }
  if (typeof t.currentScreen === "string" && t.currentScreen.length > 160) {
    t.currentScreen = `[folded recovery screen ${sid}; ${t.currentScreen.length} chars omitted]`; ch = true;
  }
  return ch;
}

export function foldAndroidScreenMessages(msgs: readonly Message[]): readonly Message[] | undefined {
  const idxs = msgs.flatMap((m, i) => ((m as { role?: string; toolName?: string }).role === "toolResult" && SCREEN_TOOLS.has((m as { toolName?: string }).toolName ?? "") ? [i] : []));
  if (idxs.length <= 2) return undefined;
  const protectedThrough = signedEnd(msgs);
  const foldSet = new Set(idxs.slice(0, -2).filter(i => i > protectedThrough));
  let any = false;
  const next = msgs.map((msg, i) => {
    const raw = msg as unknown as Record<string, unknown>;
    if (!foldSet.has(i) || !Array.isArray(raw.content)) return msg;
    let ch = false;
    const content: Record<string, unknown>[] = [];
    for (const e of raw.content) {
      if (!isRecord(e)) { content.push(e as Record<string, unknown>); continue; }
      if (e.type === "image") { ch = true; continue; }
      if (e.type === "text" && typeof e.text === "string") {
        try {
          const p = JSON.parse(e.text) as Record<string, unknown>;
          if (isRecord(p) && isRecord(p.data)) {
            const d = { ...p.data }; let dc = foldScreen(d);
            for (const sub of ["afterScreen", "screen"] as const) {
              if (isRecord(d[sub])) { const c = { ...(d[sub] as Record<string, unknown>) }; if (foldScreen(c)) { d[sub] = c; dc = true; } }
            }
            if (dc) { ch = true; content.push({ ...e, text: JSON.stringify({ ...p, data: d }) }); continue; }
          }
        } catch { /* Non-JSON block. */ }
      }
      content.push(e);
    }
    if (!ch) return msg;
    any = true;
    return { ...raw, content: content.length ? content : [{ type: "text", text: "[folded android screen]" }] } as unknown as Message;
  });
  return any ? next : undefined;
}

const KEYWORDS: Partial<Record<AndroidAction, string>> = {
  screen: "read screen observe screenshot image ui 读取屏幕 观察界面 截屏 截图",
  tap: "click press button element long press 点击 按钮 长按 轻触",
  type: "input text keyboard search submit 输入文字 打字 填表 搜索 提交",
  scroll: "swipe scroll list page up down left right 滑动 滚动 翻页 列表",
  key: "back home recents notifications quick settings 返回 桌面 最近任务 通知栏",
  tap_xy: "coordinate click touch canvas game 坐标点击 自绘界面",
  open: "launch start app url virtual display 打开应用 启动软件 微信 网址 虚拟屏",
  intent: "alarm timer calendar dial sms share navigate settings 闹钟 计时器 日历 拨号 短信草稿 分享 导航 系统设置",
  collect: "scrape paginate list items scroll collect 采集列表 连续翻页 抓取",
  handoff: "user takeover login captcha otp payment permission 人工接管 登录 验证码 支付 权限",
  apps: "search list installed launcher apps 搜索应用 应用列表 包名",
  wait_for: "wait ui text package appear disappear 等待页面 元素加载",
  gesture: "pinch zoom multi-touch multi-pointer 多指手势 缩放",
  virtual_screen: "virtual display background screen present move_to_main stop 虚拟屏 后台屏幕 预览 移回主屏",
  app_info: "installed apps permissions 已装应用 权限详情",
  app_exit_info: "crash anr exit reason 闪退 崩溃记录",
  network_usage: "data traffic wifi mobile 流量统计 网络消耗",
  privacy_usage: "camera mic location access 隐私访问记录 权限使用",
  battery_usage: "power drain charging 耗电排行 电池状态",
  settings_get: "read system setting brightness volume 读取音量亮度系统开关",
  settings_set: "change brightness volume dnd 调节音量 屏幕亮度 勿扰模式",
  settings_restore: "revert system setting 恢复原系统设置",
  notifications_query: "read notifications statusbar 查看通知栏 消息提醒",
  calendar_query: "calendar events schedule 日历 日程 会议安排",
  contacts_query: "contacts phonebook number 通讯录 联系人 查手机号",
  usage_query: "screen time foreground app 屏幕使用时间 应用时长",
  file_grants: "authorized folders storage 文件目录授权 存储权限",
  file_list: "list directory files 浏览手机文件夹 文件列表",
  file_read: "read phone file document 读取手机文件 查看文档",
  file_export: "upload export phone file 导出手机文件 提取照片文档",
  browser_status: "mobile webview browser status 手机浏览器状态",
  browser_open: "open url mobile browser 手机打开网页 浏览网址",
  browser_observe: "inspect mobile webpage dom 观察手机网页 读取网页内容",
  browser_click: "click mobile webpage element 点击手机网页按钮链接",
  browser_input: "fill mobile web form 手机网页输入填表",
  browser_wait: "wait mobile webpage load 等待手机网页加载",
  browser_back: "mobile browser back 手机网页后退",
  compute_run: "run script python shell sandbox 手机沙箱计算 运行脚本",
  compute_jobs: "check compute job status 查询手机计算任务",
  compute_artifact: "fetch compute output file 获取手机计算结果文件",
  audio_start: "record microphone audio 开始录音 麦克风采集",
  audio_status: "recording status 录音状态检查",
  audio_stop: "stop audio recording 停止录音 保存音频",
  audio_transcribe: "speech to text asr 语音转文字 音频转写 听写",
  audio_transcript_read: "read transcription text 读取转写文稿",
  audio_transcription_stop: "stop live transcription 停止实时转写",
  process_memory: "process ram maps 进程内存映射",
  memory_scan: "scan memory value 内存数值扫描",
  memory_read: "read memory address 读取内存地址",
  memory_write: "patch write memory 修改写入内存",
  sensor: "accelerometer gyroscope light step 传感器 步数 光照 陀螺仪",
  location: "gps coordinates latitude longitude 定位 当前位置 经纬度",
  infrared: "ir blaster remote control 红外遥控 空调电视遥控器",
  bluetooth: "ble scan pair devices 蓝牙扫描 连接耳机设备",
  wifi: "wlan ssid scan network WiFi无线网 扫描切换热点",
  cellular: "sim signal carrier 5g 移动网络 信号强度 运营商",
  network_probe: "ping dns http latency 网络诊断 延迟连通性测试",
  device_data: "sms call log clipboard alarm media 短信 通话记录 剪贴板 闹钟 相册媒体",
  nfc: "read write nfc tag NFC读卡写标签",
  nfc_emulation: "hce card emulation NFC门禁卡模拟",
  device_shortcut: "torch flashlight ringer 快捷开关 手电筒 响铃静音",
  notification_rules: "auto notification filter 通知过滤规则 自动监听",
  notification_channels: "app notification channels 应用通知渠道",
  notify: "send local phone alert 发送手机本地提醒通知",
};

export function createAndroidTools(opts: AndroidToolsOptions) {
  return ANDROID_TOOL_CATALOG.map((def) => {
    const parameters = paramsFor(def), valid = compile(parameters), kw = KEYWORDS[def.action];
    return defineTool({
      name: def.name, description: kw ? `${def.description} (${kw})` : def.description, parameters,
      ...(def.deferred ? { deferred: true as const } : {}), replay: def.mutating ? "unsafe" : "safe",
      execute: async (input, api, ctx) => {
        if (!valid.check(input)) throw new Error("Android 工具参数无效；请使用当前工具定义及最新观察。");
        const { device_id: selDev, stage_for_user: rawStage, ...rawArgs } = input;
        const stage = def.action === "screen" && rawStage === true;
        let args: Record<string, unknown> = stage ? { ...rawArgs, image: true, ...(rawArgs.marks === undefined ? { marks: false } : {}) } : rawArgs;
        if (!isAndroidArgs(def.action, args)) throw new Error("Android 工具参数无效。");
        const scope = await opts.scope(api), devIds = [...new Set(scope.deviceIds)];
        const deviceId = selDev ?? (devIds.length === 1 ? devIds[0] : undefined);
        if (!deviceId || !devIds.includes(deviceId)) throw new Error("只能操作本任务已获准的手机；多目标任务请填写 device_id。");
        if (scope.readOnly && androidOperationPolicy(def.action, args).mutating) throw new Error("当前角色只读，不能执行此手机操作。");
        const check = async () => { await scope.assertActive(); ctx.abortSignal?.throwIfAborted(); };
        await check();
        if (def.action === "audio_transcribe" && (args.audioRef !== undefined || args.filePath !== undefined)) {
          if (!opts.resolveInput) throw new Error("音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
          args = await opts.resolveInput({ ...scope, deviceId }, def.action, args);
          if (!isAndroidArgs(def.action, args)) throw new Error("音频附件引用无效。");
          await check();
        }
        let imgOk: boolean | undefined;
        const canSeeImg = async () => {
          if (imgOk !== undefined) return imgOk;
          const m = (await api.agent(ctx)).model;
          return (imgOk = Boolean(m && api.models.getModel(m.provider, m.modelId)?.input.includes("image")));
        };
        if (def.action === "screen" && args.image === true && !stage && !await canSeeImg()) {
          throw new Error("当前模型不支持图片，请省略 image 或传 image=false 使用紧凑语义文本观察屏幕；如需截取手机画面直接交付给用户，请传 stage_for_user=true。");
        }
        const cand: AndroidRequest = {
          version: 1, hubId: opts.hubId(), deviceId, ticketId: scope.ticketId, conversationId: scope.conversationId, runEpoch: scope.runEpoch,
          operationId: androidOperationId(scope, api, def.action, deviceId, stage ? { stageForUser: true } : undefined),
          action: def.action, args, deadline: api.now() + 120_000,
        };
        const req = await api.memo("kulo.android.intent", cand as unknown as JsonObject, ctx) as unknown as AndroidRequest;
        if (!isAndroidRequest(req) || req.operationId !== cand.operationId || req.hubId !== cand.hubId || req.deviceId !== deviceId ||
            req.ticketId !== scope.ticketId || req.runEpoch !== scope.runEpoch || req.conversationId !== scope.conversationId ||
            req.action !== def.action || !equal(req.args, args)) throw new Error("Android 操作意图已改变，旧调用不能扩大授权或重新执行。");
        if (req.deadline <= api.now()) throw new Error("Android 操作已超过原始期限；先重新观察，不能延长期限重放动作。");
        await check();
        const res = await opts.execute(deviceId, req, ctx.abortSignal);
        if (!isAndroidResult(res, req)) throw new Error("Android 操作回执与当前任务不匹配。");
        await check();
        const out = formatOut(res, deviceId);
        if (res.status === "completed" && opts.resolveAssets) {
          const images = await canSeeImg();
          const resolved = await opts.resolveAssets({ ...scope, deviceId, supportsImages: images, ...(stage ? { stageForUser: true } : {}) }, res);
          const media = Array.isArray(resolved) ? resolved : resolved.images, staged = Array.isArray(resolved) ? [] : resolved.stagedAssets;
          out.push(...media.filter((i) => i.type !== "image" || images));
          if (staged.length) out.push({ type: "text", text: JSON.stringify({ stagedForUser: true, stagedAssets: staged }) });
        }
        await check();
        return { output: out, ...(res.status === "completed" ? {} : { isError: true }) };
      },
    });
  });
}

export const createAndroidToolsExtension = (opts: AndroidToolsOptions) => defineExtension({
  name: "kulo-android", tools: createAndroidTools(opts),
  hooks: [hook(GenerationTask, { beforeRequest: (req) => { const m = foldAndroidScreenMessages(req.messages); return m ? { messages: m } : undefined; } })],
});

const deferredTier = (name: string, tools: readonly string[]) =>
  defineExtension({ name, wraps: tools.map((tool) => ({ kind: "tool" as const, tool, wrap: (r: ToolRegistration): ToolRegistration => ({ ...r, deferred: true }) })) });
export const createComputerMixedAndroidTierExtension = () => deferredTier("kulo-computer-mixed-android-tier", ANDROID_INITIAL_TOOLS);
export const createReadOnlyAndroidTierExtension = () => deferredTier("kulo-readonly-android-tier", ANDROID_INITIAL_ACTION_TOOLS);
