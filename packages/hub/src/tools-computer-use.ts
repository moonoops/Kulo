import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, opt } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import { optBool, optEnum, optInt, optNum, optStr, optStrArr, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";

export interface ComputerUseToolsOptions {
  execute(
    tool: P.ComputerUseTool,
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<unknown>;
}

const SHARED_BROWSER_FIELDS = {
  rootRef: optStr("Optional current snapshot ref for the read_all container."),
  rowRole: optEnum(P.BROWSER_READ_ALL_ROW_ROLES),
  fields: opt(arr(toolObj({
    key: reqStr("Unique output field name."),
    role: optStr("Optional descendant role."),
    value: strEnum(P.BROWSER_READ_ALL_FIELD_VALUES),
  }), { minItems: 1, maxItems: 16 })),
  limit: optInt("read_all row limit (1..300, default 100)."),
  cursor: optStr("Continuation cursor from read_all."),
  ref: optStr("Current snapshot element ref (`@eN`)."),
  text: optStr("Input text for `fill`/`type`/`set-value`, or substring for `wait`."),
  key: optStr("Key or chord for `press` (e.g. Enter, Tab, Escape, Control+a)."),
  values: optStrArr("Option values (1..32) for `select`."),
  direction: optEnum(P.COMPUTER_SCROLL_DIRECTIONS),
  amount: optInt("Scroll pixels (`1..4000`, default `500`) for `scroll`."),
};

const browserBatchStepSchema = toolObj({
  action: strEnum(P.KULO_BROWSER_BATCH_ACTIONS),
  ...SHARED_BROWSER_FIELDS,
  timeout_ms: optInt("Bounded wait timeout in ms (`100..15000`, cumulative <= 15000) for `wait`."),
  mode: optEnum(P.BROWSER_SNAPSHOT_MODES, { description: "Snapshot mode for `action='snapshot'` step only." }),
});

function formatPiComputerResult(raw: unknown) {
  if (P.isKuloMcpMultimodalResult(raw)) {
    const encoded = JSON.stringify(raw.data);
    const text = encoded.length <= 64_000 ? encoded : `${encoded.slice(0, 60_000)}…`;
    const ok = isRecord(raw.data) ? raw.data.ok !== false : true;
    return {
      output: [
        { type: "text" as const, text },
        ...raw.images.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data })),
      ],
      ...(ok ? {} : { isError: true }),
    };
  }
  const encoded = JSON.stringify(raw);
  const ok = isRecord(raw) ? raw.ok !== false : true;
  if (encoded.length <= 64_000) {
    return { output: [{ type: "text" as const, text: encoded }], ...(ok ? {} : { isError: true }) };
  }
  const rec = isRecord(raw) ? raw : {};
  const fallback = JSON.stringify({
    envId: rec.envId,
    tool: rec.tool,
    action: rec.action,
    ok,
    error: rec.error,
    truncated: true,
    data: JSON.stringify(rec.data).slice(0, 60_000),
  });
  return { output: [{ type: "text" as const, text: fallback }], ...(ok ? {} : { isError: true }) };
}

/** Thin Pi built-in adapter for `kulo_browser` and `kulo_desktop` backed by unified `ComputerService`. */
export function createComputerUseTools(options: ComputerUseToolsOptions) {
  return [
    defineTool({
      name: "kulo_browser",
      deferred: true,
      replay: "unsafe",
      description: `${P.KULO_BROWSER_TOOL_DESCRIPTION} 关键词：浏览器 网页自动化 打开网页 动态渲染页面 网页快照`,
      parameters: toolObj({
        action: strEnum(P.KULO_BROWSER_ACTIONS),
        device: optStr("Target computer device ID or name (omit for default routing)."),
        session: optStr("Surface name within this topic (default: main / live / task-<id>)."),
        mode: optEnum(P.BROWSER_SURFACE_MODES, { description: "'managed' (default background browser) or 'live' (user's active Chrome)." }),
        url: optStr("HTTP(S) URL for `open` or `tabs(tab_op='new')`."),
        ...SHARED_BROWSER_FIELDS,
        files: optStrArr("Allowed file paths (1..16) for `upload`."),
        x: optNum("Viewport CSS X coordinate for `click_xy`."),
        y: optNum("Viewport CSS Y coordinate for `click_xy`."),
        button: optEnum(P.BROWSER_MOUSE_BUTTONS),
        full_page: optBool("Capture full-page screenshot when true."),
        tab_op: optEnum(P.BROWSER_TAB_OPS),
        tab_index: optInt("Tab index for `tabs` select/close."),
        cdp_port: optInt("Optional Chrome remote debugging port for `open(mode='live')`."),
        timeout_ms: optInt("Bounded wait timeout in ms (`100..15000`) for `wait`."),
        snapshot: optBool("Whether to return a fresh snapshot after the action."),
        snapshot_mode: optEnum(P.BROWSER_SNAPSHOT_MODES),
        steps: opt(arr(browserBatchStepSchema, { minItems: 1, maxItems: P.BROWSER_BATCH_MAX_STEPS })),
        reason: optStr("Concise reason for `request_user` (login, CAPTCHA, OTP)."),
      }),
      execute: async (args, api, context) => formatPiComputerResult(
        await options.execute("browser", args as Record<string, unknown>, api, context),
      ),
    }),
    defineTool({
      name: "kulo_desktop",
      deferred: true,
      replay: "unsafe",
      description: `${P.KULO_DESKTOP_TOOL_DESCRIPTION} 关键词：桌面操作 电脑GUI自动化 应用控制 鼠标点击键盘输入`,
      parameters: toolObj({
        action: strEnum(P.KULO_DESKTOP_ACTIONS),
        device: optStr("Target computer device ID or name (omit for default routing)."),
        app: optStr("Target application name."),
        ref: optStr("Qualified snapshot ref (`@s...:e...`)."),
        text: optStr("Input text for `type`/`set-value`, or `role:text` wait selector for `wait`."),
        direction: optEnum(P.COMPUTER_SCROLL_DIRECTIONS),
        amount: optInt("Scroll ticks (`1..20`, default `3`) for `scroll`."),
        timeout_ms: optInt("Bounded wait timeout in ms (`200..15000`, default `5000`) for `wait`."),
        reason: optStr("Concise reason for `request_user`."),
      }),
      execute: async (args, api, context) => formatPiComputerResult(
        await options.execute("desktop", args as Record<string, unknown>, api, context),
      ),
    }),
  ];
}

export const createComputerUseExtension = (options: ComputerUseToolsOptions) =>
  defineExtension({ name: "kulo-computer-use", tools: createComputerUseTools(options) });
