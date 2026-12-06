import { createHash } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, type Harness, type JsonObject, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { MediaJobSource } from "@kulo/protocol";
import { jsonToolResult, optBool, reqStr, toolObj } from "./core/tool-helpers.js";
import { EXECUTION_FILE_CHUNK_BYTES, ExecutionFileError, checkedExecutionPath, executionFileHash, executionFileInfo, writeExecutionFile } from "./execution-files.js";
import { MAX_VIDEO_UPLOAD_BYTES, type KuloUploadStore } from "./uploads.js";

interface ExportReceipt { fingerprint: string; target: string; assetId: string; hash: string; size: number; completed: boolean }
export const KuloMediaExportsDoc = defineDoc<{ operations: Record<string, ExportReceipt> } & JsonObject>({
  kind: "kulo.media-exports", version: 1, scope: "session",
  initial: () => ({ operations: {} }) as { operations: Record<string, ExportReceipt> } & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

export interface MediaExportOptions {
  scope: (api: ToolExecutionApi) => Promise<MediaJobSource>;
  validateInput: (assetId: string, source: MediaJobSource) => Promise<void>;
  assertActive: (source: MediaJobSource) => Promise<void>;
  uploads: () => KuloUploadStore;
  harness: () => Harness;
}
export interface MediaExportInput { asset_id: string; path: string; overwrite?: boolean }
export interface MediaExportResult { path: string; assetId: string; reused: boolean }

const digest = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
function check(cond: unknown, status: number, code: string, message: string): asserts cond {
  if (!cond) throw new ExecutionFileError(status, code, message);
}

export function createMediaExporter(options: MediaExportOptions) {
  const inFlight = new Map<string, { fp: string; promise: Promise<MediaExportResult> }>();
  return async (input: MediaExportInput, api: ToolExecutionApi, context: Context): Promise<MediaExportResult> => {
    const source = await options.scope(api);
    check(source.ticketId && !source.readOnly && api.env, 403, "media_export_scope_denied", "只能由有写资格的运行中 Worker 转存项目素材。");
    const { env } = api;
    const assertActive = () => options.assertActive(source);
    await assertActive();
    await options.validateInput(input.asset_id, source);
    const loaded = options.uploads().getUpload(input.asset_id);
    check(loaded, 404, "media_export_asset_missing", "受管资源不存在。");
    check(loaded.record.size <= MAX_VIDEO_UPLOAD_BYTES, 413, "media_export_asset_too_large", "资源超过转存大小上限。");
    const target = await checkedExecutionPath(env, env.cwd, input.path, context, { assertActive });
    const handle = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const initial = await handle.stat();
      check(initial.isFile() && initial.size === loaded.record.size, 409, "media_export_asset_changed", "受管资源已经变化。");
      async function* chunks(): AsyncGenerator<Uint8Array> {
        for (let offset = 0; offset < initial.size;) {
          await assertActive();
          check(!context.abortSignal?.aborted, 499, "media_export_aborted", "素材转存已停止。");
          const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, initial.size - offset));
          const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
          check(bytesRead === buf.length, 409, "media_export_asset_changed", "受管资源读取中断。");
          offset += bytesRead;
          yield buf;
        }
        const final = await handle.stat();
        check(final.size === initial.size && final.mtimeMs === initial.mtimeMs, 409, "media_export_asset_changed", "受管资源在转存期间发生变化。");
      }
      let hash = loaded.record.sha256;
      if (!hash) {
        const legacy = createHash("sha256");
        for await (const b of chunks()) legacy.update(b);
        hash = legacy.digest("hex");
      }
      const key = digest(`${Number(api.conversationId)}:${api.callId}`);
      const fp = digest(JSON.stringify({
        assetId: input.asset_id, target, hash, size: initial.size, overwrite: Boolean(input.overwrite),
        envId: env.id, ticketId: source.ticketId, projectId: source.projectId,
      }));
      const running = inFlight.get(key);
      if (running) {
        check(running.fp === fp, 409, "media_export_command_conflict", "同一工具调用不能转存不同的素材或路径。");
        return await running.promise;
      }
      const promise = (async (): Promise<MediaExportResult> => {
        const receipt = await options.harness().commit(async (tx) => {
          const ops = (await tx.doc(KuloMediaExportsDoc)).operations;
          if (!Object.hasOwn(ops, key)) return (ops[key] = { fingerprint: fp, target, assetId: input.asset_id, hash, size: initial.size, completed: false });
          check(ops[key]!.fingerprint === fp, 409, "media_export_command_conflict", "同一工具调用不能转存不同的素材或路径。");
          return JSON.parse(JSON.stringify(ops[key])) as ExportReceipt;
        }, BACKGROUND_CONTEXT);
        await assertActive();
        if (receipt.completed) {
          const info = await executionFileInfo(env, target, context);
          check(info?.kind === "file" && info.size === receipt.size && (await executionFileHash(env, target, receipt.size, context, assertActive)) === receipt.hash,
            409, "media_export_target_changed", "已转存文件已被修改或移除，未重复写入。");
          return { path: target, assetId: input.asset_id, reused: true };
        }
        const written = await writeExecutionFile({ env, root: env.cwd, target, size: initial.size, hash, chunks: chunks(), overwrite: input.overwrite, assertActive, context });
        await assertActive();
        await options.harness().commit(async (tx) => {
          const cur = (await tx.doc(KuloMediaExportsDoc)).operations[key];
          check(cur?.fingerprint === fp, 409, "media_export_command_conflict", "转存记录已变化。");
          cur.completed = true;
        }, BACKGROUND_CONTEXT);
        return { path: written.path, assetId: input.asset_id, reused: written.reused };
      })();
      inFlight.set(key, { fp, promise });
      try { return await promise; } finally { inFlight.delete(key); }
    } finally { await handle.close(); }
  };
}

export function createMediaExportExtension(options: MediaExportOptions) {
  const execute = createMediaExporter(options);
  return defineExtension({
    name: "kulo-media-export",
    tools: [defineTool({
      name: "kulo_media_export", deferred: true, replay: "safe",
      description: "Export a managed asset authorized for this task into the bound project workspace on its execution node and return the node file path (does not overwrite existing files unless overwrite=true). 关键词：导出素材 转存附件 保存生成图片到工作目录",
      parameters: toolObj({ asset_id: reqStr(), path: reqStr(), overwrite: optBool() }),
      execute: async (args, api, context) => {
        const v = await execute(args, api, context);
        return jsonToolResult(v, { details: { path: v.path, assetId: v.assetId, reused: v.reused } });
      },
    })],
  });
}
