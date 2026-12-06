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
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export interface VoiceToolsOptions {
  service: () => KuloVoiceService; uploads: () => KuloUploadStore; scope: (api: ToolExecutionApi) => Promise<MediaJobSource>;
  assertActive: (source: MediaJobSource) => Promise<void>; publish: (asset: ChatAttachment, source: MediaJobSource, callId: string) => Promise<void>;
  onOutwardAction?: (source: MediaJobSource, label: string) => void | Promise<void>;
}
type SpeechResult = { status: "published" | "pending_review"; assetId: string; reused: boolean };

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const resOf = (v: SpeechResult) => jsonToolResult(v, { details: v as never });
function fail(s: number, c: string, m: string): never { throw new VoiceError(s, c, m); }
const sameFp = (r: SpeechReceipt, fp: string) => { if (r.fingerprint !== fp) fail(409, "voice_speech_call_conflict", "同一工具调用不能合成不同内容。"); };
const genErr = (e: unknown) =>
  e instanceof VoiceError ? e
    : e instanceof VoiceTtsError ? new VoiceError(e.status, e.code, e.message)
      : new VoiceError(502, "voice_speech_generation_failed", "语音合成未完成，未再次提交生成。");

export function createVoiceToolsExtension(opts: VoiceToolsOptions) {
  const inFlight = new Map<string, { fp: string; promise: Promise<SpeechResult> }>();

  const updRec = (api: ToolExecutionApi, k: string, fp: string, fn: (ops: Record<string, SpeechReceipt>, cur: SpeechReceipt) => void) =>
    api.commit(async (tx) => {
      const ops = (await tx.doc(KuloSpeechGenerationsDoc)).operations, cur = ops[k];
      if (!cur) fail(409, "voice_speech_receipt_missing", "语音合成记录不可用。");
      sameFp(cur, fp); fn(ops, cur);
    }, BACKGROUND_CONTEXT);

  const runSynth = async (text: string, api: ToolExecutionApi, src: MediaJobSource, k: string, fp: string, ctx: Context): Promise<SpeechResult> => {
    const active = async () => {
      ctx.abortSignal?.throwIfAborted(); await opts.assertActive(src);
      if (!(await opts.service().snapshot()).tts.enabled) fail(409, "voice_tts_disabled", "语音合成已关闭。");
      ctx.abortSignal?.throwIfAborted();
    };
    const res = await api.commit(async (tx) => {
      const ops = (await tx.doc(KuloSpeechGenerationsDoc)).operations;
      const prev = Object.hasOwn(ops, k) ? ops[k] : undefined;
      if (prev) { sameFp(prev, fp); return { created: false, rec: cloneDoc(prev) }; }
      const rec: SpeechReceipt = { fingerprint: fp, status: "submitting" }; ops[k] = rec;
      return { created: true, rec: cloneDoc(rec) };
    }, BACKGROUND_CONTEXT);
    let rec = res.rec;
    await active();
    if (rec.status === "failed") fail(409, rec.error?.code ?? "voice_speech_generation_failed", rec.error?.message ?? "此调用未完成，未再次提交生成。");
    if (!res.created && rec.status === "submitting") fail(409, "voice_speech_submission_unknown", "原语音合成的提交状态待核实，未重复计费生成。");
    if (res.created) {
      try {
        if (src.ticketId) await opts.onOutwardAction?.(src, "voice:synthesize");
        const audio = await opts.service().synthesize(text, ctx.abortSignal);
        await active();
        const asset = opts.uploads().saveUpload({
          bytes: audio.bytes, mimeType: audio.mimeType, name: audio.mimeType === "audio/wav" ? "语音.wav" : "语音.mp3",
          ownerId: `agent:${src.conversationId}`, idempotencyKey: `voice-speech:${src.conversationId}:${api.callId}`, presentation: "voice",
        });
        if (asset.kind !== "audio") fail(502, "voice_speech_invalid_audio", "合成服务没有返回有效音频。");
        rec = { fingerprint: fp, status: "generated", asset };
        await updRec(api, k, fp, (ops) => { ops[k] = cloneDoc(rec); });
      } catch (e) {
        const err = genErr(e);
        await api.commit(async (tx) => {
          const cur = (await tx.doc(KuloSpeechGenerationsDoc)).operations[k];
          if (cur?.fingerprint === fp && cur.status === "submitting") { cur.status = "failed"; cur.error = { code: err.code, message: err.message }; }
        }, BACKGROUND_CONTEXT);
        throw err;
      }
    }
    const asset = rec.asset, loaded = asset ? opts.uploads().getUpload(asset.id) : null;
    if (!asset || !loaded || loaded.record.kind !== "audio" || loaded.record.ownerId !== `agent:${src.conversationId}`) {
      fail(409, "voice_speech_asset_missing", "原语音资源已移除或不可用，未重新合成。");
    }
    await active();
    const finalStatus = src.ticketId ? "pending_review" : "published";
    if (rec.status === "published" || rec.status === "pending_review") return { status: finalStatus, assetId: asset.id, reused: true };
    opts.uploads().bindAttachments([asset], `conversation:${src.conversationId}`, `agent:${src.conversationId}`);
    await active();
    try { await opts.publish(asset, src, api.callId); await updRec(api, k, fp, (_o, cur) => { cur.status = finalStatus; }); }
    catch { fail(502, "voice_speech_publication_failed", "语音已合成，发布未完成；重试会继续发布原语音。"); }
    return { status: finalStatus, assetId: asset.id, reused: !res.created };
  };

  return defineExtension({
    name: "kulo-voice",
    tools: [defineTool({
      name: "kulo_synthesize_speech",
      description: "Synthesize verbatim spoken audio (`text`) using the configured TTS model and voice. Returns `published` when delivered by the coordinating assistant, or `pending_review` when staged privately by a Worker. Reuses in-flight/recovered calls without duplicate billing; if delivery is interrupted, report the status rather than issuing a duplicate call. 关键词：语音合成 文字转语音 朗读 配音 发语音消息 TTS",
      parameters: toolObj({ text: reqStr("Exact plain text to read aloud.") }), deferred: true, replay: "safe",
      execute: async (args, api, ctx) => {
        if (typeof args.text !== "string" || !args.text.trim() || args.text.length > MAX_VOICE_TTS_TEXT || /\x00/.test(args.text)) {
          fail(400, "invalid_voice_tts_text", `合成文本应为 1 至 ${MAX_VOICE_TTS_TEXT} 个字符。`);
        }
        const text = args.text.trim(); ctx.abortSignal?.throwIfAborted();
        const src = await opts.scope(api);
        if (src.readOnly || !Number.isSafeInteger(src.conversationId) || src.conversationId < 1 || src.conversationId !== Number(api.conversationId) || !api.callId) {
          fail(403, "voice_speech_scope_denied", "当前调用没有语音生成权限。");
        }
        await opts.assertActive(src); ctx.abortSignal?.throwIfAborted();
        const st = await opts.service().snapshot();
        if (!st.tts.enabled) fail(409, "voice_tts_disabled", "语音合成已关闭。");
        if (!st.tts.hasCredential) fail(409, "voice_credential_required", "请先配置语音合成 API Key。");
        const k = digest([src.conversationId, api.callId]), fp = digest([text, src.conversationId, src.topicId, src.ticketId, src.projectId]);
        const run = inFlight.get(k);
        if (run) { if (run.fp !== fp) fail(409, "voice_speech_call_conflict", "同一工具调用不能合成不同内容。"); return resOf({ ...(await run.promise), reused: true }); }
        const promise = runSynth(text, api, src, k, fp, ctx);
        inFlight.set(k, { fp, promise });
        try { return resOf(await promise); } finally { inFlight.delete(k); }
      },
    })],
  });
}
