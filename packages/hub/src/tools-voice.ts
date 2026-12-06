import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, type JsonObject, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ChatAttachment, MediaJobSource } from "@kulo/protocol";
import { jsonToolResult, reqStr, toolObj } from "./core/tool-helpers.js";
import type { KuloUploadStore } from "./uploads.js";
import { VoiceError, type KuloVoiceService } from "./voice-service.js";
import { MAX_VOICE_TTS_TEXT, VoiceTtsError, cloneDoc } from "./voice-tts.js";

interface SpeechReceipt {
  fingerprint: string; status: "submitting" | "generated" | "published" | "pending_review" | "failed";
  asset?: ChatAttachment; error?: { code: string; message: string };
}
export const KuloSpeechGenerationsDoc = defineDoc<{ operations: Record<string, SpeechReceipt> } & JsonObject>({
  kind: "kulo.speech-generations", version: 1, scope: "session",
  initial: () => ({ operations: {} }) as { operations: Record<string, SpeechReceipt> } & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface VoiceToolsOptions {
  service: () => KuloVoiceService;
  uploads: () => KuloUploadStore;
  scope: (api: ToolExecutionApi) => Promise<MediaJobSource>;
  assertActive: (source: MediaJobSource) => Promise<void>;
  publish: (asset: ChatAttachment, source: MediaJobSource, callId: string) => Promise<void>;
  onOutwardAction?: (source: MediaJobSource, label: string) => void | Promise<void>;
}
interface SpeechResult { status: "published" | "pending_review"; assetId: string; reused: boolean }

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const formatRes = (v: SpeechResult) => jsonToolResult(v, { details: v as never });
const requireSame = (r: SpeechReceipt, fp: string) => {
  if (r.fingerprint !== fp) throw new VoiceError(409, "voice_speech_call_conflict", "同一工具调用不能合成不同内容。");
};
const generationError = (e: unknown): VoiceError =>
  e instanceof VoiceError ? e : e instanceof VoiceTtsError ? new VoiceError(e.status, e.code, e.message)
    : new VoiceError(502, "voice_speech_generation_failed", "语音合成未完成，未再次提交生成。");

export function createVoiceToolsExtension(options: VoiceToolsOptions) {
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<SpeechResult> }>();

  const updateReceipt = (api: ToolExecutionApi, key: string, fp: string, fn: (state: Record<string, SpeechReceipt>, cur: SpeechReceipt) => void) =>
    api.commit(async (tx) => {
      const ops = (await tx.doc(KuloSpeechGenerationsDoc)).operations;
      const cur = ops[key];
      if (!cur) throw new VoiceError(409, "voice_speech_receipt_missing", "语音合成记录不可用。");
      requireSame(cur, fp);
      fn(ops, cur);
    }, BACKGROUND_CONTEXT);

  const synthesize = async (text: string, api: ToolExecutionApi, source: MediaJobSource, key: string, fp: string, context: Context): Promise<SpeechResult> => {
    const assertActive = async () => {
      context.abortSignal?.throwIfAborted();
      await options.assertActive(source);
      if (!(await options.service().snapshot()).tts.enabled) throw new VoiceError(409, "voice_tts_disabled", "语音合成已关闭。");
      context.abortSignal?.throwIfAborted();
    };
    const reservation = await api.commit(async (tx) => {
      const ops = (await tx.doc(KuloSpeechGenerationsDoc)).operations;
      const prev = Object.hasOwn(ops, key) ? ops[key] : undefined;
      if (prev) { requireSame(prev, fp); return { created: false, receipt: cloneDoc(prev) }; }
      const receipt: SpeechReceipt = { fingerprint: fp, status: "submitting" };
      ops[key] = receipt;
      return { created: true, receipt: cloneDoc(receipt) };
    }, BACKGROUND_CONTEXT);
    let receipt = reservation.receipt;
    await assertActive();
    if (receipt.status === "failed") {
      throw new VoiceError(409, receipt.error?.code ?? "voice_speech_generation_failed", receipt.error?.message ?? "此调用未完成，未再次提交生成。");
    }
    if (!reservation.created && receipt.status === "submitting") {
      throw new VoiceError(409, "voice_speech_submission_unknown", "原语音合成的提交状态待核实，未重复计费生成。");
    }
    if (reservation.created) {
      try {
        if (source.ticketId) await options.onOutwardAction?.(source, "voice:synthesize");
        const audio = await options.service().synthesize(text, context.abortSignal);
        await assertActive();
        const asset = options.uploads().saveUpload({
          bytes: audio.bytes, mimeType: audio.mimeType, name: audio.mimeType === "audio/wav" ? "语音.wav" : "语音.mp3",
          ownerId: `agent:${source.conversationId}`, idempotencyKey: `voice-speech:${source.conversationId}:${api.callId}`, presentation: "voice",
        });
        if (asset.kind !== "audio") throw new VoiceError(502, "voice_speech_invalid_audio", "合成服务没有返回有效音频。");
        receipt = { fingerprint: fp, status: "generated", asset };
        await updateReceipt(api, key, fp, (ops) => { ops[key] = cloneDoc(receipt); });
      } catch (cause) {
        const error = generationError(cause);
        await api.commit(async (tx) => {
          const cur = (await tx.doc(KuloSpeechGenerationsDoc)).operations[key];
          if (cur?.fingerprint === fp && cur.status === "submitting") { cur.status = "failed"; cur.error = { code: error.code, message: error.message }; }
        }, BACKGROUND_CONTEXT);
        throw error;
      }
    }
    const asset = receipt.asset, loaded = asset ? options.uploads().getUpload(asset.id) : null;
    if (!asset || !loaded || loaded.record.kind !== "audio" || loaded.record.ownerId !== `agent:${source.conversationId}`) {
      throw new VoiceError(409, "voice_speech_asset_missing", "原语音资源已移除或不可用，未重新合成。");
    }
    await assertActive();
    const finalStatus = source.ticketId ? "pending_review" : "published";
    if (receipt.status === "published" || receipt.status === "pending_review") return { status: finalStatus, assetId: asset.id, reused: true };
    options.uploads().bindAttachments([asset], `conversation:${source.conversationId}`, `agent:${source.conversationId}`);
    await assertActive();
    try {
      await options.publish(asset, source, api.callId);
      await updateReceipt(api, key, fp, (_ops, cur) => { cur.status = finalStatus; });
    } catch {
      throw new VoiceError(502, "voice_speech_publication_failed", "语音已合成，发布未完成；重试会继续发布原语音。");
    }
    return { status: finalStatus, assetId: asset.id, reused: !reservation.created };
  };

  return defineExtension({
    name: "kulo-voice",
    tools: [defineTool({
      name: "kulo_synthesize_speech",
      description: "Synthesize verbatim spoken audio (`text`) using the configured TTS model and voice. Returns `published` when delivered by the coordinating assistant, or `pending_review` when staged privately by a Worker. Reuses in-flight/recovered calls without duplicate billing; if delivery is interrupted, report the status rather than issuing a duplicate call. 关键词：语音合成 文字转语音 朗读 配音 发语音消息 TTS",
      parameters: toolObj({ text: reqStr("Exact plain text to read aloud.") }),
      deferred: true, replay: "safe",
      execute: async (args, api, context) => {
        if (typeof args.text !== "string" || !args.text.trim() || args.text.length > MAX_VOICE_TTS_TEXT || /\x00/.test(args.text)) {
          throw new VoiceError(400, "invalid_voice_tts_text", `合成文本应为 1 至 ${MAX_VOICE_TTS_TEXT} 个字符。`);
        }
        const text = args.text.trim();
        context.abortSignal?.throwIfAborted();
        const source = await options.scope(api);
        if (source.readOnly || !Number.isSafeInteger(source.conversationId) || source.conversationId < 1 || source.conversationId !== Number(api.conversationId) || !api.callId) {
          throw new VoiceError(403, "voice_speech_scope_denied", "当前调用没有语音生成权限。");
        }
        await options.assertActive(source);
        context.abortSignal?.throwIfAborted();
        const settings = await options.service().snapshot();
        if (!settings.tts.enabled) throw new VoiceError(409, "voice_tts_disabled", "语音合成已关闭。");
        if (!settings.tts.hasCredential) throw new VoiceError(409, "voice_credential_required", "请先配置语音合成 API Key。");
        const key = digest([source.conversationId, api.callId]);
        const fp = digest([text, source.conversationId, source.topicId, source.ticketId, source.projectId]);
        const running = inFlight.get(key);
        if (running) {
          if (running.fingerprint !== fp) throw new VoiceError(409, "voice_speech_call_conflict", "同一工具调用不能合成不同内容。");
          return formatRes({ ...(await running.promise), reused: true });
        }
        const promise = synthesize(text, api, source, key, fp, context);
        inFlight.set(key, { fingerprint: fp, promise });
        try { return formatRes(await promise); }
        finally { inFlight.delete(key); }
      },
    })],
  });
}
