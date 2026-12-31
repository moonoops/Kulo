import { randomBytes } from "node:crypto";
import type { EnvManager, EnvVoiceEdgeHandlers } from "@kulo/env";
import {
  isValidSpkiSha256, validatePublicHost, VOICE_EDGE_TLS_SNI,
  type EnvVoiceEdgeClosedMessage, type EnvVoiceEdgeEventMessage, type EnvVoiceEdgeReadyMessage,
  type VoiceAudioCodec, type VoiceCallEdgeTarget, type VoiceCallEvent, type VoiceEdgeCommand,
  type VoiceEdgeControlEvent, type VoiceLiveProvider, type VoicePlaybackReport,
} from "@kulo/protocol";
import { compact } from "./core/validation.js";

export interface VoiceEdgeCandidateNode {
  nodeId: string;
  nodeName: string;
  origins: string[];
  spkiSHA256: string;
  listenPort?: number;
}

export interface VoiceEdgePrepareInput {
  callId: string;
  provider: VoiceLiveProvider;
  baseUrl?: string;
  modelId: string;
  voice: string;
  apiKey: string;
  vertexProject?: string;
  vertexLocation?: string;
  instructions: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  audioCodec: VoiceAudioCodec;
  inputSampleRate: number;
  outputSampleRate: number;
  videoTransport?: "frames";
  liveMode?: "voice" | "video";
  speechEagerness?: "low" | "medium" | "high";
  autoAttachFrame?: boolean;
  connectTimeoutMs?: number;
}

export interface VoiceEdgeLiveProxy {
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly closed: Promise<void>;
  sendAudio(data: string): void;
  setMuted(muted: boolean): void;
  sendTaskResult(id: string, text: string, final?: boolean, options?: { silent?: boolean }): void;
  sendContext(text: string): void;
  sendNotification(text: string, speak?: boolean): void;
  sendClientEvent(event: VoiceCallEvent): void;
  close(reason?: string): void;
}

export interface VoiceEdgeCallSink {
  onClientConnected(callId: string, proxy: VoiceEdgeLiveProxy): void;
  onControlEvent(callId: string, event: VoiceEdgeControlEvent): void;
  onClosed(callId: string, reason?: string, playback?: VoicePlaybackReport): void;
}

export function mapVoiceEdgeEventToCallEvent(ev: VoiceEdgeControlEvent): VoiceCallEvent | undefined {
  switch (ev.kind) {
    case "state": return { type: "state", state: ev.state };
    case "transcript": return compact({ type: "transcript" as const, role: ev.role, text: ev.text, final: ev.final, id: ev.id, incomplete: ev.incomplete });
    case "standby": return { type: "standby", active: ev.active };
    case "usage": return { type: "usage", seconds: ev.seconds, estimatedUsd: ev.estimatedUsd };
    case "notice": return { type: "notice", message: ev.message };
    case "error": return compact({ type: "error" as const, message: ev.message, code: ev.code });
    default: return undefined;
  }
}

export interface VoiceEdgeCoordinatorHandle {
  prepareCall(input: VoiceEdgePrepareInput, sink: VoiceEdgeCallSink): Promise<VoiceCallEdgeTarget | undefined>;
  cancelCall(callId: string, reason?: string): void;
}

/** Smart routing policy: ONLY remote cloud models with public non-LAN upstream hosts
 * are eligible for overseas Voice Edge. Local models (`minicpmo` or LAN/loopback `baseUrl`)
 * MUST always stay on the local Hub. */
export function isCloudLiveConfigEligibleForEdge(cfg: { provider: VoiceLiveProvider; baseUrl?: string }): boolean {
  if (cfg.provider !== "openai" && cfg.provider !== "gemini" && cfg.provider !== "vertex") return false;
  if (!cfg.baseUrl?.trim()) return true;
  try {
    const parsed = new URL(cfg.baseUrl.trim());
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/gu, "");
    return validatePublicHost(host).ok;
  } catch {
    return false;
  }
}

function originSortRank(origin: string): number {
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/gu, "");
    if (host.includes(":")) return 0; // IPv6 preferred
    const parsed = validatePublicHost(host);
    return parsed.ok && parsed.kind === "domain" ? 1 : 2;
  } catch {
    return 3;
  }
}

interface ActiveEdgeCall {
  callId: string;
  envId: string;
  sink: VoiceEdgeCallSink;
  proxy: VoiceEdgeLiveProxy;
  resolveClosed: () => void;
  attached: boolean;
  closed: boolean;
}

export interface VoiceEdgeCoordinatorOptions {
  env: Pick<EnvManager, "sendVoiceEdgeOpen" | "sendVoiceEdgeCommand" | "sendVoiceEdgeClose">;
  listCandidates: () => VoiceEdgeCandidateNode[];
  armTimeoutMs?: number;
  clientConnectTimeoutMs?: number;
}

export class VoiceEdgeCoordinator implements VoiceEdgeCoordinatorHandle {
  readonly #o: VoiceEdgeCoordinatorOptions;
  readonly #arming = new Map<string, { envId: string; resolve: (msg: EnvVoiceEdgeReadyMessage | undefined) => void; timer: NodeJS.Timeout }>();
  readonly #calls = new Map<string, ActiveEdgeCall>();
  #closed = false;

  constructor(options: VoiceEdgeCoordinatorOptions) {
    this.#o = options;
  }

  get envHandlers(): EnvVoiceEdgeHandlers {
    return {
      onReady: (envId, msg) => this.#onReady(envId, msg),
      onEvent: (envId, msg) => this.#onEvent(envId, msg),
      onClosed: (envId, msg) => this.#onClosed(envId, msg),
      onEnvDisconnected: (envId) => this.#onEnvDisconnected(envId),
    };
  }

  async prepareCall(input: VoiceEdgePrepareInput, sink: VoiceEdgeCallSink): Promise<VoiceCallEdgeTarget | undefined> {
    if (this.#closed || !isCloudLiveConfigEligibleForEdge(input)) return undefined;
    const candidates = this.#o.listCandidates()
      .filter((c) => c.origins.length > 0 && isValidSpkiSha256(c.spkiSHA256))
      .map((c) => ({ ...c, origins: [...c.origins].sort((a, b) => originSortRank(a) - originSortRank(b)) }))
      .sort((a, b) => originSortRank(a.origins[0]!) - originSortRank(b.origins[0]!));
    if (!candidates.length) return undefined;

    const armTimeoutMs = this.#o.armTimeoutMs ?? 2_500;
    const clientTimeoutMs = this.#o.clientConnectTimeoutMs ?? 3_000;

    for (const candidate of candidates) {
      if (this.#closed) return undefined;
      const edgeToken = randomBytes(32).toString("base64url");
      const ready = await this.#armOnNode(candidate.nodeId, {
        callId: input.callId,
        edgeToken,
        provider: input.provider as Exclude<VoiceLiveProvider, "minicpmo">,
        modelId: input.modelId,
        voice: input.voice,
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        vertexProject: input.vertexProject,
        vertexLocation: input.vertexLocation,
        instructions: input.instructions,
        history: input.history,
        audioCodec: input.audioCodec,
        inputSampleRate: input.inputSampleRate,
        outputSampleRate: input.outputSampleRate,
        videoTransport: input.videoTransport,
        liveMode: input.liveMode,
        speechEagerness: input.speechEagerness,
        autoAttachFrame: input.autoAttachFrame,
        connectTimeoutMs: input.connectTimeoutMs ?? 30_000,
      }, armTimeoutMs);
      if (!ready?.ok) continue;

      const spkiSHA256 = ready.spkiSHA256 && isValidSpkiSha256(ready.spkiSHA256) ? ready.spkiSHA256 : candidate.spkiSHA256;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((r) => { resolveClosed = r; });
      const sendCmd = (command: VoiceEdgeCommand) => {
        const entry = this.#calls.get(input.callId);
        if (!entry || entry.closed) return;
        this.#o.env.sendVoiceEdgeCommand(entry.envId, { callId: input.callId, command });
      };
      const proxy: VoiceEdgeLiveProxy = {
        inputSampleRate: input.inputSampleRate,
        outputSampleRate: input.outputSampleRate,
        closed: closedPromise,
        sendAudio: () => { /* Audio terminates directly on Voice Edge. */ },
        setMuted: () => { /* Mute is handled directly on Voice Edge. */ },
        sendTaskResult: (delegationId, text, final = true, opts) =>
          sendCmd(compact({ kind: "task_result" as const, delegationId, text, final, silent: opts?.silent })),
        sendContext: (text) => sendCmd({ kind: "context", text }),
        sendNotification: (text, speak = true) => sendCmd({ kind: "notification", text, speak }),
        sendClientEvent: (event) => sendCmd({ kind: "client_event", event }),
        close: (reason) => this.cancelCall(input.callId, reason ?? "hub_closed"),
      };
      this.#calls.set(input.callId, {
        callId: input.callId,
        envId: candidate.nodeId,
        sink,
        proxy,
        resolveClosed,
        attached: false,
        closed: false,
      });
      return {
        origin: candidate.origins[0]!,
        spkiSHA256,
        wsPath: `/api/voice/edge/${input.callId}/socket`,
        token: edgeToken,
        connectTimeoutMs: clientTimeoutMs,
        nodeId: candidate.nodeId,
        nodeName: candidate.nodeName,
        sniHost: VOICE_EDGE_TLS_SNI,
      };
    }
    return undefined;
  }

  cancelCall(callId: string, reason = "hub_cancelled"): void {
    const pending = this.#arming.get(callId);
    if (pending) {
      clearTimeout(pending.timer);
      this.#arming.delete(callId);
      pending.resolve(undefined);
    }
    const entry = this.#calls.get(callId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    this.#calls.delete(callId);
    this.#o.env.sendVoiceEdgeClose(entry.envId, { callId, reason });
    entry.resolveClosed();
  }

  cancelAll(reason = "interconnection_disabled"): void {
    for (const callId of [...this.#calls.keys()]) this.cancelCall(callId, reason);
    for (const [callId, p] of this.#arming) {
      clearTimeout(p.timer);
      this.#arming.delete(callId);
      p.resolve(undefined);
    }
  }

  close(): void {
    this.#closed = true;
    this.cancelAll("coordinator_closed");
  }

  #armOnNode(
    envId: string,
    payload: Omit<import("@kulo/protocol").HubVoiceEdgeOpenMessage, "type">,
    timeoutMs: number,
  ): Promise<EnvVoiceEdgeReadyMessage | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.#arming.get(payload.callId)?.envId === envId) {
          this.#arming.delete(payload.callId);
          this.#o.env.sendVoiceEdgeClose(envId, { callId: payload.callId, reason: "arm_timeout" });
          resolve(undefined);
        }
      }, timeoutMs).unref();
      this.#arming.set(payload.callId, { envId, resolve, timer });
      const sent = this.#o.env.sendVoiceEdgeOpen(envId, payload);
      if (!sent) {
        clearTimeout(timer);
        this.#arming.delete(payload.callId);
        resolve(undefined);
      }
    });
  }

  #onReady(envId: string, msg: EnvVoiceEdgeReadyMessage): void {
    const pending = this.#arming.get(msg.callId);
    if (!pending || pending.envId !== envId) return;
    clearTimeout(pending.timer);
    this.#arming.delete(msg.callId);
    pending.resolve(msg);
  }

  #onEvent(envId: string, msg: EnvVoiceEdgeEventMessage): void {
    const entry = this.#calls.get(msg.callId);
    if (!entry || entry.closed || entry.envId !== envId) return;
    if (msg.event.kind === "client_connected") {
      if (entry.attached) return;
      entry.attached = true;
      entry.sink.onClientConnected(msg.callId, entry.proxy);
      return;
    }
    entry.sink.onControlEvent(msg.callId, msg.event);
  }

  #onClosed(envId: string, msg: EnvVoiceEdgeClosedMessage): void {
    const entry = this.#calls.get(msg.callId);
    if (!entry || entry.closed || entry.envId !== envId) return;
    entry.closed = true;
    this.#calls.delete(msg.callId);
    entry.resolveClosed();
    entry.sink.onClosed(msg.callId, msg.reason, msg.playback);
  }

  #onEnvDisconnected(envId: string): void {
    for (const [callId, p] of this.#arming) {
      if (p.envId !== envId) continue;
      clearTimeout(p.timer);
      this.#arming.delete(callId);
      p.resolve(undefined);
    }
    for (const entry of [...this.#calls.values()]) {
      if (entry.envId !== envId || entry.closed) continue;
      entry.closed = true;
      this.#calls.delete(entry.callId);
      entry.resolveClosed();
      entry.sink.onClosed(entry.callId, "edge_env_disconnected");
    }
  }
}
