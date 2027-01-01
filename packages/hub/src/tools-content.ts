import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import type { ChatAttachment, DiagramMotionMode, UiCardInput } from "@kulo/protocol";
import { jsonToolResult, optBool, optEnum, optStr, reqStr, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { PublishedDiagramResult } from "./asset-publication.js";
import { attachmentDeliveryGuard } from "./attachment-delivery.js";
import { KULO_UI_DIAGRAM_DESCRIPTION, KULO_UI_SHOW_DESCRIPTION } from "./prompts/tool-descriptions.js";
import { KuloStateDoc, isOrchestratorConversation } from "./state.js";
import { resolveDeferredAddTools } from "./tool-surface.js";
import { reportMainProgressInTx } from "./work-progress.js";
import { KuloUiCards, type UiAssetPublicationInput, type UiCardSource, type UiDiagramPublicationInput } from "./ui-cards.js";

export interface ContentToolsOptions {
  redact?: (text: string) => string;
  delivery?: Parameters<typeof attachmentDeliveryGuard>;
  get: () => KuloUiCards;
  scope: (api: ToolExecutionApi) => UiCardSource | Promise<UiCardSource>;
  /** Workers stage privately; only the main Agent may publish to the user. */
  publishAsset?: (input: UiAssetPublicationInput, api: ToolExecutionApi, context: Context) => Promise<ChatAttachment>;
  publishDiagram?: (input: UiDiagramPublicationInput, api: ToolExecutionApi, context: Context) => Promise<PublishedDiagramResult>;
  inspectAsset?: (input: UiAssetPublicationInput & { offset?: number; limit?: number }, api: ToolExecutionApi, context: Context) => ToolExecutionResult | Promise<ToolExecutionResult>;
}

const CARD_FIELDS = {
  title: reqStr(), spec: unknown(),
  actions: arr(obj({ id: str(), label: str(), kind: oneOf(["submit", "cancel"]), fields: opt(arr(unknown())) })),
  fallback_text: optStr(),
};
const cardInput = (a: { title: string; spec: unknown; actions: unknown[]; fallback_text?: string }): UiCardInput =>
  compact({ title: a.title, spec: a.spec, actions: a.actions, fallbackText: a.fallback_text || undefined }) as unknown as UiCardInput;
const ASSET_REF = { asset_id: optStr(), ticket_id: optStr(), path: optStr(), env_id: optStr() };
const assetInput = (a: {
  path?: string; env_id?: string; asset_id?: string; ticket_id?: string; name?: string; mime_type?: string; caption?: string;
}): UiAssetPublicationInput => compact({
  path: a.path ?? (a.asset_id ? `asset:${a.asset_id}` : ""), assetId: a.asset_id || undefined,
  ticketId: a.ticket_id || undefined, envId: a.env_id?.trim() || undefined, name: a.name || undefined,
  mimeType: a.mime_type || undefined, caption: a.caption || undefined,
});
const toResult = (value: unknown) => jsonToolResult(value, { details: value as never });
const tryRun = async (fn: () => Promise<ToolExecutionResult>, fallback: string): Promise<ToolExecutionResult> => {
  try {
    return await fn();
  } catch (error) {
    return toolErrorResult(error instanceof Error ? error.message : fallback);
  }
};

export function createContentToolsExtension(options: ContentToolsOptions) {
  const queues = new Map<number, Promise<unknown>>();
  const ordered = <T>(api: ToolExecutionApi, run: () => Promise<T>): Promise<T> => {
    const id = Number(api.conversationId);
    const next = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    queues.set(id, next);
    void next.finally(() => queues.get(id) === next && queues.delete(id)).catch(() => {});
    return next;
  };
  const publishAsset = (input: UiAssetPublicationInput, api: ToolExecutionApi, context: Context): Promise<ChatAttachment> =>
    ordered(api, async () => {
      if (!options.publishAsset) {
        throw new Error("当前环境无法发送文件。");
      }
      return options.publishAsset(input, api, context);
    });

  const tools = [
    defineTool({
      name: "kulo_report_progress", deferred: true, replay: "safe",
      description: "Use the user's preferences and context to decide when a new verified finding is worth sharing. Keep working. No logs, approvals or final answers. 关键词：汇报进展 新发现",
      parameters: toolObj({
        text: str({ minLength: 1, maxLength: 240, description: "Quote the fact. Optional ‘我发现’ or ‘I found’." }),
        evidence: str({ minLength: 1, maxLength: 480, description: "Exact full sentence in a successful web result from this turn." }),
      }),
      execute: (args, api, context) => ordered(api, () => tryRun(async () => {
        const src = await options.scope(api);
        if (src.topicId !== "root" || src.conversationId !== Number(api.conversationId)) return toolErrorResult("只有主会话可以发表进展。");
        return toResult(await api.commit(tx => reportMainProgressInTx(tx, {
          conversationId: src.conversationId, callId: api.callId, args, signal: context.abortSignal,
          origin: { kind: "builtin", taskId: api.taskId, redact: options.redact },
        }, api.now()), context));
      }, "未能发表进展。")),
    }),
    defineTool({
      name: "kulo_ui_show", description: KULO_UI_SHOW_DESCRIPTION, parameters: toolObj(CARD_FIELDS), replay: "safe",
      execute: (args, api, context) => ordered(api, async () => {
        const shown = await options.get().show(cardInput(args), await options.scope(api));
        const addTools = await resolveDeferredAddTools(api, context, ["kulo_ui_update"]);
        return jsonToolResult(shown, compact({ details: shown as never, control: addTools.length ? { addTools } : undefined }));
      }),
    }),
    defineTool({
      name: "kulo_ui_update", deferred: true, replay: "safe",
      description:
        "Update an unsubmitted `ready` card in the active conversation by `card_id` and current `revision` "
        + "without appending duplicate entries. 关键词：更新卡片 刷新面板 修改交互卡片",
      parameters: toolObj({ card_id: reqStr(), revision: int({ minimum: 1 }), ...CARD_FIELDS }),
      execute: (args, api) => ordered(api, async () => toResult(await options.get().update(
        { cardId: args.card_id, revision: args.revision, ...cardInput(args) }, await options.scope(api),
      ))),
    }),
    ...(options.publishDiagram ? [defineTool({
      name: "kulo_ui_diagram", description: KULO_UI_DIAGRAM_DESCRIPTION, deferred: true, replay: "safe",
      parameters: toolObj({
        title: reqStr(), svg: reqStr(), fallback_text: reqStr(),
        caption: optStr(), motion: optEnum(["none", "reveal", "step"]), allow_geometry_warnings: optBool(),
      }),
      execute: (args, api, context) => ordered(api, () => tryRun(async () => toResult(await options.publishDiagram!(compact({
        title: args.title, svg: args.svg, fallbackText: args.fallback_text, caption: args.caption,
        motion: args.motion as DiagramMotionMode | undefined, allowGeometryWarnings: args.allow_geometry_warnings,
      }), api, context)), "图示发布失败。")),
    })] : []),
    ...(options.publishAsset ? [defineTool({
      name: "kulo_publish_asset", deferred: true, replay: "safe",
      description:
        "Publish a requested file to chat. Reuse current checks. Choose one source only. Use `asset_id` directly for a submitted original, "
        + "`ticket_id` + `path` for a task file, or `env_id` + `path` for a workspace file. "
        + "Always give user-facing files a clean, descriptive `name` in the user's language (avoid raw UUID or temp names). "
        + "Only a matching `published` receipt confirms each chat attachment. Tasks return `pending_review`. Never link a local path. 关键词：发送文件 发布附件 导出图片 交付产物 分享文档",
      parameters: toolObj({
        ...ASSET_REF,
        name: optStr("Clean, concise, user-facing filename in the user's language (e.g. '手机设置截图.jpg'). Pass a descriptive name whenever the source has a temporary, generic, or UUID-like name."),
        mime_type: optStr(), caption: optStr(),
      }),
      execute: (args, api, context) => tryRun(async () => {
        const asset = await publishAsset(assetInput(args), api, context);
        const state = await api.snapshot(KuloStateDoc, context);
        return toResult({ ...asset, status: isOrchestratorConversation(api.conversationId, state) ? "published" : "pending_review" });
      }, "文件发送失败，未送达聊天。"),
    })] : []),
    ...(options.inspectAsset ? [defineTool({
      name: "kulo_inspect_asset", replay: "safe",
      description:
        "Inspect an image or text page as needed via asset_id (or user_avatar / agent_avatar for profile avatars), ticket_id + path or env_id + path. limit is a ceiling. Continue with offset=nextOffset. Metadata alone cannot verify content. Send only on request via kulo_publish_asset.",
      parameters: toolObj({ ...ASSET_REF, offset: opt(int({ minimum: 0 })), limit: opt(int({ minimum: 1, maximum: 24000 })) }),
      execute: (args, api, context) => tryRun(async () =>
        options.inspectAsset!(compact({ ...assetInput(args), offset: args.offset, limit: args.limit }), api, context),
      "本次未能读取附件内容。"),
    })] : []),
  ];

  const hooks = options.delivery ? [attachmentDeliveryGuard(...options.delivery)] : [];
  return Object.assign(defineExtension({ name: "kulo-content", tools, hooks }), { publishAsset });
}
