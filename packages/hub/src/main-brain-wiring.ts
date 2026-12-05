import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { EnvManager } from "@kulo/env";
import type { ExternalAgentInputAttachment, HindsightMemoryConfig, TicketRecord } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { EXECUTION_FILE_CHUNK_BYTES, writeExecutionFile } from "./execution-files.js";
import { executeHindsightTool } from "./hindsight.js";
import { readIdentityContext } from "./identity-files.js";
import {
  MainBrainAcpRunner,
  type MainBrainSettingsSlice,
} from "./main-brain-acp-runner.js";
import { selectMainBrainInlineImageIds, type MainBrainUploadReader } from "./main-brain-attachments.js";
import { createMainBrainMcpDispatcher } from "./main-brain-mcp-dispatch.js";
import { findMatchingForgottenTerm, type ForgottenTermEntry } from "./memory-forget.js";
import type { KuloProjects } from "./projects.js";
import { KuloStateDoc, isTicketUnfinished } from "./state.js";
import type { TicketControlService } from "./ticket-control-service.js";
import type { TicketDispatchService } from "./ticket-dispatch-service.js";
import { sanitizeDiskFilename, type KuloUploadStore } from "./uploads.js";

export interface MainBrainWiringDeps {
  harness: Harness;
  envManager: EnvManager;
  getSettings: () => MainBrainSettingsSlice;
  getIdentityDir: () => string;
  ambientModel: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  memory: {
    getEffectiveConfig: () => HindsightMemoryConfig;
    builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">;
    getForgottenTerms: () => Promise<ForgottenTermEntry[]>;
  };
  history: Pick<KuloConversationHistory, "search">;
  uploads: MainBrainUploadReader;
  projects: Pick<KuloProjects, "list">;
  tickets: {
    dispatch: Pick<TicketDispatchService, "dispatchTicketForModel">;
    stop: Pick<TicketControlService, "stopTicket">;
  };
  onLiveChange: (topicId: string, conversationId: number) => void;
  redact: (text: string) => string;
}

export interface MainBrainWiring {
  runner: MainBrainAcpRunner;
  close(): Promise<void>;
}

function summarizeTicket(ticket: TicketRecord, redact: (text: string) => string) {
  return {
    id: ticket.id,
    title: redact(ticket.title),
    status: ticket.status,
    role: ticket.role,
    envId: ticket.envId,
    ...(ticket.projectId ? { projectId: ticket.projectId } : {}),
    waiting: Boolean(ticket.waiting),
    updatedAt: ticket.updatedAt,
    ...(ticket.latestReport?.summary ? { summary: redact(ticket.latestReport.summary).slice(0, 400) } : {}),
  };
}

async function materializeMainBrainImages(
  envManager: EnvManager,
  uploads: Pick<KuloUploadStore, "getUpload">,
  envId: string,
  conversationId: number,
  attachmentIds: readonly string[],
  runEpoch: number,
): Promise<ExternalAgentInputAttachment[]> {
  if (!attachmentIds.length) return [];
  const { eligibleIds } = selectMainBrainInlineImageIds(uploads, attachmentIds);
  if (!eligibleIds.length) return [];
  const envDesc = envManager.getEnvDescriptor(envId);
  if (!envDesc?.online || !envDesc.rootDir) return [];
  const pathApi = envDesc.platform === "win32" ? path.win32 : path.posix;
  const cleanRoot = envDesc.rootDir.replace(/[\\/]+$/, "") || envDesc.rootDir;
  const taskId = `main-brain-conv-${conversationId}`;
  const scratchDir = pathApi.join(cleanRoot, "scratch", taskId);
  const inputsDir = pathApi.join(scratchDir, "inputs");
  const env = envManager.createExecutionEnv(envId, scratchDir);
  try {
    getOrThrow(await env.createDir(inputsDir, { recursive: true }, BACKGROUND_CONTEXT));
  } catch {
    return [];
  }
  const results: ExternalAgentInputAttachment[] = [];
  for (const [index, id] of eligibleIds.entries()) {
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.kind !== "image" || loaded.record.internalOnly) continue;
    const safeName = `e${Math.max(1, runEpoch)}-${String(index + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`;
    const targetPath = pathApi.join(inputsDir, safeName);
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      let sha = loaded.record.sha256;
      if (!sha) {
        const hasher = createHash("sha256");
        let pos = 0;
        while (pos < stat.size) {
          const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, stat.size - pos));
          const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
          if (bytesRead <= 0) break;
          pos += bytesRead;
          hasher.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        }
        sha = hasher.digest("hex");
      }
      const activeHandle = handle;
      async function* chunks(): AsyncGenerator<Uint8Array> {
        let offset = 0;
        while (offset < stat.size) {
          const buffer = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, stat.size - offset));
          const { bytesRead } = await activeHandle.read(buffer, 0, buffer.length, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
          yield bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
        }
      }
      const written = await writeExecutionFile({
        env, root: scratchDir, target: targetPath, size: stat.size, hash: sha,
        chunks: chunks(), overwrite: true, assertActive: async () => {}, context: BACKGROUND_CONTEXT,
      });
      results.push({ id: loaded.record.id, name: loaded.record.name, mimeType: loaded.record.mimeType, path: written.path, size: stat.size, sha256: sha });
    } catch {
      // Non-fatal: omit from materialized list so the prompt truthfully reports the image was not inlined.
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return results;
}

/**
 * Constructs and binds the ACP Main Brain runner + Hub MCP dispatcher onto `envManager`
 * without adding business logic to `hub.ts`.
 */
export function createMainBrainWiring(deps: MainBrainWiringDeps): MainBrainWiring {
  const runner = new MainBrainAcpRunner({
    harness: deps.harness,
    envManager: deps.envManager,
    getSettings: deps.getSettings,
    ambientModel: deps.ambientModel,
    listProjects: () => deps.projects.list(BACKGROUND_CONTEXT),
    getIdentityDocuments: () => {
      try { return readIdentityContext(deps.getIdentityDir()); }
      catch { return []; }
    },
    getTopicMeta: async (topicId) => {
      const state = await deps.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      const topic = state?.topics?.[topicId];
      return topic ? { projectId: topic.projectId ?? undefined, targetDeviceId: topic.targetDeviceId } : undefined;
    },
    uploads: deps.uploads,
    materializeImageAttachments: (envId, conversationId, attachmentIds, runEpoch) =>
      materializeMainBrainImages(deps.envManager, deps.uploads, envId, conversationId, attachmentIds, runEpoch),
    onLiveChange: deps.onLiveChange,
    redact: deps.redact,
  });

  const dispatcher = createMainBrainMcpDispatcher({
    authorizeToolCall: (scope) => runner.authorizeToolCall(scope),
    dispatchTicketForModel: (params, ctx) => deps.tickets.dispatch.dispatchTicketForModel(params, ctx),
    stopTicket: (ticketId, reason, ctx, origin) => deps.tickets.stop.stopTicket(ticketId, reason, ctx, origin),
    listTickets: async (conversationId, taskId) => {
      const state = await deps.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      const all = Object.values(state?.tickets ?? {});
      if (taskId) {
        const found = state?.tickets?.[taskId];
        return found ? { tickets: [summarizeTicket(found, deps.redact)] } : { tickets: [], message: `未找到任务 ${taskId}。` };
      }
      const relevant = all
        .filter((t) => t.originConversationId === conversationId || isTicketUnfinished(t))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 15)
        .map((t) => summarizeTicket(t, deps.redact));
      return { tickets: relevant };
    },
    memoryRecall: async (query, budget) => {
      const memCfg = deps.memory.getEffectiveConfig();
      if (memCfg.enabled) {
        const res = await executeHindsightTool({
          toolName: "hindsight_recall",
          args: { query, ...(budget ? { budget } : {}) },
          bank: "private",
          config: memCfg,
          caller: { role: "router", conversationId: "main-brain" },
        });
        return { engine: "hindsight", text: res.text, ...(res.isError ? { isError: true } : {}) };
      }
      if (deps.memory.builtinMemory.isEffectiveActive()) {
        const limit = budget === "high" ? 10 : budget === "low" ? 4 : 6;
        const hits = await deps.memory.builtinMemory.recallForTool(
          { caller: { role: "router", conversationId: "main-brain" }, bank: "private", query, limit },
          BACKGROUND_CONTEXT,
        );
        return { engine: "builtin", hits };
      }
      return { ok: false, message: "长期记忆服务当前未启用。" };
    },
    memoryRetain: async (content) => {
      const memCfg = deps.memory.getEffectiveConfig();
      if (memCfg.enabled) {
        const title = content.split(/\r?\n/, 1)[0]?.trim().slice(0, 80) || "个人记忆";
        const terms = await deps.memory.getForgottenTerms();
        const matched = findMatchingForgottenTerm(`${title}\n${content}`, terms);
        if (matched) {
          return { engine: "hindsight", isError: true, text: `拒绝写入私有记忆：内容命中用户已遗忘词条「${matched.term}」。` };
        }
        const res = await executeHindsightTool({
          toolName: "hindsight_retain",
          args: { title, content },
          bank: "private",
          config: memCfg,
          caller: { role: "router", conversationId: "main-brain" },
        });
        return { engine: "hindsight", text: res.text, ...(res.isError ? { isError: true } : {}) };
      }
      if (deps.memory.builtinMemory.isEffectiveActive()) {
        const saved = await deps.memory.builtinMemory.retainFromTool(
          {
            caller: { role: "router", conversationId: "main-brain" },
            bank: "private",
            content,
            callId: `main-brain-${randomUUID()}`,
          },
          BACKGROUND_CONTEXT,
        );
        return { engine: "builtin", ...saved };
      }
      return { ok: false, message: "长期记忆服务当前未启用。" };
    },
    historySearch: async (conversationId, query) =>
      deps.history.search(conversationId, { query, scope: "conversation", limit: 8 }, BACKGROUND_CONTEXT),
    redact: deps.redact,
  });

  deps.envManager.setMainBrainToolHandler(dispatcher);

  return {
    runner,
    async close() {
      deps.envManager.setMainBrainToolHandler(undefined);
      await runner.close();
    },
  };
}
