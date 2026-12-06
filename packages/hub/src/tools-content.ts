import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import type { ChatAttachment, DiagramMotionMode, UiCardInput } from "@kulo/protocol";
import { jsonToolResult, optBool, optEnum, optStr, reqStr, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { PublishedDiagramResult } from "./diagram-publication.js";
import { KULO_UI_DIAGRAM_DESCRIPTION, KULO_UI_SHOW_DESCRIPTION } from "./prompts/tool-descriptions.js";
import { KuloStateDoc, isOrchestratorConversation } from "./state.js";
import { resolveDeferredAddTools } from "./tool-surface.js";
import { KuloUiCards, type UiAssetPublicationInput, type UiCardSource, type UiDiagramPublicationInput } from "./ui-cards.js";

export interface ContentToolsOptions {
  get: () => KuloUiCards;
  scope: (api: ToolExecutionApi) => UiCardSource | Promise<UiCardSource>;
  /** Workers stage privately; only the main Agent may publish to the user. */
  publishAsset?: (input: UiAssetPublicationInput, api: ToolExecutionApi, context: Context) => Promise<ChatAttachment>;
  publishDiagram?: (input: UiDiagramPublicationInput, api: ToolExecutionApi, context: Context) => Promise<PublishedDiagramResult>;
  inspectAsset?: (input: UiAssetPublicationInput & { offset?: number; limit?: number }, api: ToolExecutionApi, context: Context) => ToolExecutionResult | Promise<ToolExecutionResult>;
}

const CARD_FIELDS = {
  title: reqStr(),
  spec: unknown(),
  actions: arr(obj({ id: str(), label: str(), kind: oneOf(["submit", "cancel"]), fields: opt(arr(unknown())) })),
  fallback_text: optStr(),
};
const cardInput = (args: { title: string; spec: unknown; actions: unknown[]; fallback_text?: string }): UiCardInput =>
  compact({ title: args.title, spec: args.spec, actions: args.actions, fallbackText: args.fallback_text || undefined }) as unknown as UiCardInput;
const assetInput = (args: { path?: string; asset_id?: string; ticket_id?: string; name?: string; mime_type?: string; caption?: string }): UiAssetPublicationInput =>
  compact({
    path: args.path ?? (args.asset_id ? `asset:${args.asset_id}` : ""),
    assetId: args.asset_id || undefined,
    ticketId: args.ticket_id || undefined,
    name: args.name || undefined,
    mimeType: args.mime_type || undefined,
    caption: args.caption || undefined,
  });
const toResult = (value: unknown) => jsonToolResult(value, { details: value as never });

export function createContentToolsExtension(options: ContentToolsOptions) {
  const queues = new Map<number, Promise<unknown>>();
  const ordered = <T>(api: ToolExecutionApi, run: () => Promise<T>): Promise<T> => {
    const id = Number(api.conversationId);
    const next = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    queues.set(id, next);
    void next.finally(() => { if (queues.get(id) === next) queues.delete(id); }).catch(() => {});
    return next;
  };
  const publishAsset = (input: UiAssetPublicationInput, api: ToolExecutionApi, context: Context): Promise<ChatAttachment> =>
    ordered(api, async () => {
      if (!options.publishAsset) throw new Error("当前环境无法发送文件。");
      return options.publishAsset(input, api, context);
    });

  const tools = [
    defineTool({
      name: "kulo_ui_show",
      description: KULO_UI_SHOW_DESCRIPTION,
      parameters: toolObj(CARD_FIELDS),
      replay: "safe",
      execute: (args, api, context) => ordered(api, async () => {
        const shown = await options.get().show(cardInput(args), await options.scope(api));
        const addTools = await resolveDeferredAddTools(api, context, ["kulo_ui_update"]);
        return jsonToolResult(shown, compact({ details: shown as never, control: addTools.length ? { addTools } : undefined }));
      }),
    }),
    defineTool({
      name: "kulo_ui_update",
      deferred: true,
      replay: "safe",
      description: "Update an unsubmitted `ready` card in the active conversation by `card_id` and current `revision` without appending duplicate entries. 关键词：更新卡片 刷新面板 修改交互卡片",
      parameters: toolObj({ card_id: reqStr(), revision: int({ minimum: 1 }), ...CARD_FIELDS }),
      execute: (args, api) => ordered(api, async () =>
        toResult(await options.get().update({ cardId: args.card_id, revision: args.revision, ...cardInput(args) }, await options.scope(api)))),
    }),
    ...(options.publishDiagram ? [defineTool({
      name: "kulo_ui_diagram",
      description: KULO_UI_DIAGRAM_DESCRIPTION,
      deferred: true,
      replay: "safe",
      parameters: toolObj({
        title: reqStr(), svg: reqStr(), fallback_text: reqStr(),
        caption: optStr(), motion: optEnum(["none", "reveal", "step"]), allow_geometry_warnings: optBool(),
      }),
      execute: (args, api, context) => ordered(api, async () => {
        try {
          return toResult(await options.publishDiagram!(compact({
            title: args.title, svg: args.svg, fallbackText: args.fallback_text, caption: args.caption,
            motion: args.motion as DiagramMotionMode | undefined, allowGeometryWarnings: args.allow_geometry_warnings,
          }), api, context));
        } catch (error) { return toolErrorResult(error instanceof Error ? error.message : "图示发布失败。"); }
      }),
    })] : []),
    ...(options.publishAsset ? [defineTool({
      name: "kulo_publish_asset",
      deferred: true,
      replay: "safe",
      description: "Publish a verified file/media asset to chat (`status: \"published\"` confirms delivery; failed calls mean undelivered). When called by a Worker, stages privately as `pending_review` without delivering to the user. Pass `asset_id` for staged/existing assets, or `ticket_id` + `path` for prior ticket files. 关键词：发送文件 发布附件 导出图片 交付产物 分享文档",
      parameters: toolObj({ path: optStr(), asset_id: optStr(), ticket_id: optStr(), name: optStr(), mime_type: optStr(), caption: optStr() }),
      execute: async (args, api, context) => {
        try {
          const asset = await publishAsset(assetInput(args), api, context);
          const state = await api.snapshot(KuloStateDoc, context);
          return toResult({ ...asset, status: isOrchestratorConversation(api.conversationId, state) ? "published" : "pending_review" });
        } catch (error) { return toolErrorResult(error instanceof Error ? error.message : "文件发送失败，未送达聊天。"); }
      },
    })] : []),
    ...(options.inspectAsset ? [defineTool({
      name: "kulo_inspect_asset",
      replay: "safe",
      description: "Inspect an image or paginated text of a staged artifact (`asset_id`, or `ticket_id` + `path`) without publishing to the user.",
      parameters: toolObj({ asset_id: optStr(), ticket_id: optStr(), path: optStr(), offset: opt(int({ minimum: 0 })), limit: opt(int({ minimum: 1, maximum: 24000 })) }),
      execute: async (args, api, context) => {
        try { return await options.inspectAsset!(compact({ ...assetInput(args), offset: args.offset, limit: args.limit }), api, context); }
        catch (error) { return toolErrorResult(error instanceof Error ? error.message : "产物未能读取，尚未审核。"); }
      },
    })] : []),
  ];

  return Object.assign(defineExtension({ name: "kulo-content", tools }), { publishAsset });
}
