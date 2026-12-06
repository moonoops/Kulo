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
  ticketId: string; conversationId: number; runEpoch: number;
  deviceIds: readonly string[]; readOnly: boolean; assertActive(): Promise<void>;
}
export interface StagedAndroidAssetSummary { id: string; name: string; mimeType: string }
export interface AndroidResolvedAssets {
  images: NonNullable<ToolExecutionResult["output"]>; stagedAssets: StagedAndroidAssetSummary[];
}
export interface AndroidToolsOptions {
  hubId(): string;
  scope(api: ToolExecutionApi): Promise<AndroidToolScope>;
  execute(envId: string, request: AndroidRequest, signal?: AbortSignal): Promise<AndroidResult>;
  resolveInput?(scope: AndroidToolScope & { deviceId: string }, action: AndroidAction, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  resolveAssets?(
    scope: AndroidToolScope & { deviceId: string; supportsImages: boolean; stageForUser?: boolean },
    result: AndroidResult,
  ): Promise<NonNullable<ToolExecutionResult["output"]> | AndroidResolvedAssets>;
}

type AndroidArguments = Record<string, unknown> & { device_id?: string; stage_for_user?: boolean };

export function androidOperationId(
  scope: Pick<AndroidToolScope, "ticketId" | "conversationId" | "runEpoch">,
  api: Pick<ToolExecutionApi, "taskId" | "callId" | "conversationId">,
  action: AndroidAction, deviceId: string, options?: { stageForUser?: boolean },
): string {
  if (api.taskId === undefined || typeof api.callId !== "string" || !api.callId || Number(api.conversationId) !== scope.conversationId) {
    throw new Error("Android operation has no stable Pi tool identity");
  }
  const parts: unknown[] = [scope.ticketId, scope.conversationId, scope.runEpoch, String(api.taskId), api.callId, action, deviceId];
  if (options?.stageForUser) parts.push("stage_for_user");
  return "android-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const parametersFor = (def: AndroidToolDefinition): Schema<AndroidArguments> => unsafe<AndroidArguments>({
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

const PRESERVED_TRUNCATED_FIELDS = [
  "screen", "packageName", "appLabel", "foregroundVerified", "attachment", "attachments",
  "writeProtectedCategory", "afterScreenError", "secureScreenDetected", "possibleSecureScreen",
] as const;

function formatOutput(result: AndroidResult, deviceId: string): NonNullable<ToolExecutionResult["output"]> {
  const encoded = JSON.stringify({ deviceId, ...result });
  if (encoded.length <= 64_000) return [{ type: "text", text: encoded }];
  const preserved: Record<string, unknown> = {};
  if (isRecord(result.data)) {
    for (const key of PRESERVED_TRUNCATED_FIELDS) if (result.data[key] !== undefined) preserved[key] = result.data[key];
    if (typeof result.data.text === "string") preserved.text = result.data.text.slice(0, 48_000);
  }
  return [{ type: "text", text: JSON.stringify(compact({
    deviceId, version: result.version, operationId: result.operationId, ticketId: result.ticketId,
    runEpoch: result.runEpoch, action: result.action, status: result.status, error: result.error, truncated: true,
    data: Object.keys(preserved).length ? preserved : JSON.stringify(result.data ?? null).slice(0, 56_000),
  })) }];
}

const SCREEN_BEARING_TOOLS = new Set([
  "android_screen", "android_tap", "android_type", "android_scroll", "android_key",
  "android_tap_xy", "android_open", "android_collect", "android_wait_for", "android_gesture",
]);

function foldScreenObj(target: Record<string, unknown>): boolean {
  let changed = false;
  const screenId = typeof target.screen === "string" ? target.screen : "?";
  if (typeof target.text === "string" && target.text.length > 160) {
    const pkg = typeof target.packageName === "string" && target.packageName ? ` (${target.packageName})` : "";
    const verdict = typeof target.verdict === "string" && target.verdict ? ` | ${target.verdict}` : "";
    target.text = `[folded screen ${screenId}${pkg}${verdict}; ${target.text.length} chars omitted]`;
    changed = true;
  }
  if (typeof target.currentScreen === "string" && target.currentScreen.length > 160) {
    target.currentScreen = `[folded recovery screen ${screenId}; ${target.currentScreen.length} chars omitted]`;
    changed = true;
  }
  return changed;
}

export function foldAndroidScreenMessages(messages: readonly Message[]): readonly Message[] | undefined {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as { role?: string; toolName?: string };
    if (m.role === "toolResult" && typeof m.toolName === "string" && SCREEN_BEARING_TOOLS.has(m.toolName)) indices.push(i);
  }
  if (indices.length <= 2) return undefined;
  const foldSet = new Set(indices.slice(0, -2));
  let anyChanged = false;
  const next = messages.map((message, idx) => {
    if (!foldSet.has(idx)) return message;
    const rawMsg = message as unknown as Record<string, unknown>;
    if (!Array.isArray(rawMsg.content)) return message;
    let msgChanged = false;
    const nextContent: Array<Record<string, unknown>> = [];
    for (const entry of rawMsg.content) {
      if (!isRecord(entry)) { nextContent.push(entry as Record<string, unknown>); continue; }
      if (entry.type === "image") { msgChanged = true; continue; }
      if (entry.type === "text" && typeof entry.text === "string") {
        try {
          const parsed = JSON.parse(entry.text) as Record<string, unknown>;
          if (isRecord(parsed) && isRecord(parsed.data)) {
            const data = { ...parsed.data };
            let dataChanged = foldScreenObj(data);
            for (const sub of ["afterScreen", "screen"] as const) {
              if (isRecord(data[sub])) {
                const copy = { ...(data[sub] as Record<string, unknown>) };
                if (foldScreenObj(copy)) { data[sub] = copy; dataChanged = true; }
              }
            }
            if (dataChanged) { msgChanged = true; nextContent.push({ ...entry, text: JSON.stringify({ ...parsed, data }) }); continue; }
          }
        } catch { /* Non-JSON block; keep verbatim. */ }
      }
      nextContent.push(entry);
    }
    if (!msgChanged) return message;
    anyChanged = true;
    return { ...rawMsg, content: nextContent.length ? nextContent : [{ type: "text", text: "[folded android screen]" }] } as unknown as Message;
  });
  return anyChanged ? next : undefined;
}

const ANDROID_SEARCH_KEYWORDS: Partial<Record<AndroidAction, string>> = {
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

export function createAndroidTools(options: AndroidToolsOptions) {
  return ANDROID_TOOL_CATALOG.map((def) => {
    const parameters = parametersFor(def), valid = compile(parameters), kw = ANDROID_SEARCH_KEYWORDS[def.action];
    return defineTool({
      name: def.name,
      description: kw ? `${def.description} (${kw})` : def.description,
      parameters,
      ...(def.deferred ? { deferred: true as const } : {}),
      replay: def.mutating ? "unsafe" : "safe",
      execute: async (input, api, context) => {
        if (!valid.check(input)) throw new Error("Android 工具参数无效；请使用当前工具定义及最新观察。");
        const { device_id: selectedDevice, stage_for_user: rawStage, ...rawArgs } = input;
        const stageForUser = def.action === "screen" && rawStage === true;
        let args: Record<string, unknown> = stageForUser ? { ...rawArgs, image: true, ...(rawArgs.marks === undefined ? { marks: false } : {}) } : rawArgs;
        if (!isAndroidArgs(def.action, args)) throw new Error("Android 工具参数无效。");
        const scope = await options.scope(api), deviceIds = [...new Set(scope.deviceIds)];
        const deviceId = selectedDevice ?? (deviceIds.length === 1 ? deviceIds[0] : undefined);
        if (!deviceId || !deviceIds.includes(deviceId)) throw new Error("只能操作本任务已获准的手机；多目标任务请填写 device_id。");
        if (scope.readOnly && androidOperationPolicy(def.action, args).mutating) throw new Error("当前角色只读，不能执行此手机操作。");
        const assertReady = async () => { await scope.assertActive(); context.abortSignal?.throwIfAborted(); };
        await assertReady();
        if (def.action === "audio_transcribe" && (args.audioRef !== undefined || args.filePath !== undefined)) {
          if (!options.resolveInput) throw new Error("音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
          args = await options.resolveInput({ ...scope, deviceId }, def.action, args);
          if (!isAndroidArgs(def.action, args)) throw new Error("音频附件引用无效。");
          await assertReady();
        }
        let supportsImages: boolean | undefined;
        const canSeeImages = async () => {
          if (supportsImages !== undefined) return supportsImages;
          const agent = await api.agent(context);
          return (supportsImages = Boolean(agent.model && api.models.getModel(agent.model.provider, agent.model.modelId)?.input.includes("image")));
        };
        if (def.action === "screen" && args.image === true && !stageForUser && !await canSeeImages()) {
          throw new Error("当前模型不支持图片，请省略 image 或传 image=false 使用紧凑语义文本观察屏幕；如需截取手机画面直接交付给用户，请传 stage_for_user=true。");
        }
        const candidate: AndroidRequest = {
          version: 1, hubId: options.hubId(), deviceId, ticketId: scope.ticketId, conversationId: scope.conversationId, runEpoch: scope.runEpoch,
          operationId: androidOperationId(scope, api, def.action, deviceId, stageForUser ? { stageForUser: true } : undefined),
          action: def.action, args, deadline: api.now() + 120_000,
        };
        const req = await api.memo("kulo.android.intent", candidate as unknown as JsonObject, context) as unknown as AndroidRequest;
        if (!isAndroidRequest(req) || req.operationId !== candidate.operationId || req.hubId !== candidate.hubId || req.deviceId !== deviceId ||
            req.ticketId !== scope.ticketId || req.runEpoch !== scope.runEpoch || req.conversationId !== scope.conversationId ||
            req.action !== def.action || !equal(req.args, args)) {
          throw new Error("Android 操作意图已改变，旧调用不能扩大授权或重新执行。");
        }
        if (req.deadline <= api.now()) throw new Error("Android 操作已超过原始期限；先重新观察，不能延长期限重放动作。");
        await assertReady();
        const result = await options.execute(deviceId, req, context.abortSignal);
        if (!isAndroidResult(result, req)) throw new Error("Android 操作回执与当前任务不匹配。");
        await assertReady();
        const content = formatOutput(result, deviceId);
        if (result.status === "completed" && options.resolveAssets) {
          const images = await canSeeImages();
          const resolved = await options.resolveAssets({ ...scope, deviceId, supportsImages: images, ...(stageForUser ? { stageForUser: true } : {}) }, result);
          const mediaItems = Array.isArray(resolved) ? resolved : resolved.images;
          const stagedAssets = Array.isArray(resolved) ? [] : resolved.stagedAssets;
          content.push(...mediaItems.filter((item) => item.type !== "image" || images));
          if (stagedAssets.length) content.push({ type: "text", text: JSON.stringify({ stagedForUser: true, stagedAssets }) });
        }
        await assertReady();
        return { output: content, ...(result.status === "completed" ? {} : { isError: true }) };
      },
    });
  });
}

export function createAndroidToolsExtension(options: AndroidToolsOptions) {
  return defineExtension({
    name: "kulo-android",
    tools: createAndroidTools(options),
    hooks: [hook(GenerationTask, { beforeRequest: (req) => { const m = foldAndroidScreenMessages(req.messages); return m ? { messages: m } : undefined; } })],
  });
}

const deferredTierExtension = (name: string, tools: readonly string[]) =>
  defineExtension({ name, wraps: tools.map((tool) => ({ tool, wrap: (reg: ToolRegistration): ToolRegistration => ({ ...reg, deferred: true }) })) });
export const createComputerMixedAndroidTierExtension = () => deferredTierExtension("kulo-computer-mixed-android-tier", ANDROID_INITIAL_TOOLS);
export const createReadOnlyAndroidTierExtension = () => deferredTierExtension("kulo-readonly-android-tier", ANDROID_INITIAL_ACTION_TOOLS);
