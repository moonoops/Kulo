import { isIP } from "node:net";
import type { WebSocket } from "ws";
import {
  classifyIpAddress,
  type EnvPublicProbeResult,
  type EnvRelayStatusReport,
  type EnvToHubControlMessage,
  type HubPublicProbeRequest,
  type HubRelayConfigDirective,
  type PublicFirewallStatus,
} from "@kulo/protocol";

type RelayMessage = Extract<EnvToHubControlMessage, { type: "env.relay_status" | "env.public_probe_result" }>;

interface PendingPublicProbe {
  envId: string;
  configRevision: number;
  origin: string;
  resolve: (result: EnvPublicProbeResult) => void;
  reject: (error: Error) => void;
}

function publicIp(value: unknown): value is string {
  return typeof value === "string" && !value.includes("%") && isIP(value) !== 0 && classifyIpAddress(value) === "public";
}

export function validRegistrationPublicIps(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(publicIp);
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validError(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= 2000);
}

const FIREWALL_STATES = new Set(["managed", "preexisting", "noop", "manual_required", "unsupported", "error"]);
const FIREWALL_BACKENDS = new Set(["ufw", "firewalld"]);

function readFirewallStatus(value: unknown): PublicFirewallStatus | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { state, backend, port, error } = value as Record<string, unknown>;
  if (typeof state !== "string" || !FIREWALL_STATES.has(state)) return null;
  if (backend !== undefined && (typeof backend !== "string" || !FIREWALL_BACKENDS.has(backend))) return null;
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) return null;
  if (!validError(error)) return null;
  const status: PublicFirewallStatus = { state: state as PublicFirewallStatus["state"] };
  if (backend !== undefined) status.backend = backend as PublicFirewallStatus["backend"];
  if (port !== undefined) status.port = port;
  if (error !== undefined) status.error = error;
  return status;
}

function readRelayStatus(message: EnvRelayStatusReport): EnvRelayStatusReport | undefined {
  const { configRevision, state, activeConnections, listenPort, backhaulMode, firewall: rawFirewall, error, errorCode } = message;
  const firewall = readFirewallStatus(rawFirewall);
  if (firewall === null || !validCount(configRevision) || !validCount(activeConnections) || !["stopped", "listening", "error"].includes(state) ||
      (listenPort !== undefined && (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535)) ||
      (backhaulMode !== undefined && backhaulMode !== "direct-tcp" && backhaulMode !== "ws-relay") ||
      (errorCode !== undefined && !["public_port_in_use", "backhaul_unavailable", "relay_error"].includes(errorCode)) ||
      !validError(error)) return;

  const report: EnvRelayStatusReport = { configRevision, state, activeConnections };
  if (listenPort !== undefined) report.listenPort = listenPort;
  if (backhaulMode !== undefined) report.backhaulMode = backhaulMode;
  if (firewall !== undefined) report.firewall = firewall;
  if (error !== undefined) report.error = error;
  if (errorCode !== undefined) report.errorCode = errorCode;
  return report;
}

function readProbeResult(message: EnvPublicProbeResult): EnvPublicProbeResult | undefined {
  const { requestId, configRevision, origin, ok, resolvedIp, addressFamily, rttMs, error, proofHmac } = message;
  if (typeof ok !== "boolean" || !validError(error) ||
      (addressFamily !== undefined && addressFamily !== "ipv4" && addressFamily !== "ipv6") ||
      (rttMs !== undefined && (!Number.isFinite(rttMs) || rttMs < 0)) ||
      (proofHmac !== undefined && (typeof proofHmac !== "string" || proofHmac.length > 256))) return;
  if (resolvedIp !== undefined) {
    if (typeof resolvedIp !== "string" || (ok && !publicIp(resolvedIp))) return;
    const family = isIP(resolvedIp);
    if (!family || (addressFamily !== undefined && addressFamily !== (family === 4 ? "ipv4" : "ipv6"))) return;
  }

  const result: EnvPublicProbeResult = { requestId, configRevision, origin, ok };
  if (resolvedIp !== undefined) result.resolvedIp = resolvedIp;
  if (addressFamily !== undefined) result.addressFamily = addressFamily;
  if (rttMs !== undefined) result.rttMs = rttMs;
  if (error !== undefined) result.error = error;
  if (proofHmac !== undefined) result.proofHmac = proofHmac;
  return result;
}

export class BridgeRelayControl {
  // Reconnection can reuse both the Env ID and a request ID. The old socket cannot finish the new probe.
  readonly #pending = new Map<WebSocket, Map<string, PendingPublicProbe>>();

  constructor(
    private readonly currentSocket: (envId: string) => WebSocket | undefined,
    private readonly onRelayStatus: (envId: string, status: EnvRelayStatusReport) => void,
  ) {}

  sendConfig(envId: string, directive: HubRelayConfigDirective): boolean {
    const ws = this.currentSocket(envId);
    if (!ws) return false;
    const payload = JSON.stringify({ ...directive, type: "hub.relay_config" });
    try {
      ws.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  async requestProbe(envId: string, request: HubPublicProbeRequest): Promise<EnvPublicProbeResult> {
    const ws = this.currentSocket(envId);
    if (!ws) throw new Error("Public probe requires an online relay-capable Env");
    const { requestId, configRevision, origin, timeoutMs } = request;
    if (typeof requestId !== "string" || !requestId || !validCount(configRevision) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fff_ffff) {
      throw new Error("Invalid public probe request or timeout");
    }
    const probes = this.#pending.get(ws) ?? new Map<string, PendingPublicProbe>();
    if (probes.has(requestId)) throw new Error("Public probe request ID is already pending");

    return new Promise((resolve, reject) => {
      const finish = () => {
        if (probes.get(requestId) !== pending) return false;
        clearTimeout(timer);
        probes.delete(requestId);
        if (!probes.size) this.#pending.delete(ws);
        return true;
      };
      const pending: PendingPublicProbe = {
        envId, configRevision, origin,
        resolve: (result) => { if (finish()) resolve(result); },
        reject: (error) => { if (finish()) reject(error); },
      };
      const timer = setTimeout(() => pending.reject(new Error("Public probe timed out")), timeoutMs);
      timer.unref();
      probes.set(requestId, pending);
      this.#pending.set(ws, probes);
      try {
        ws.send(JSON.stringify({ ...request, type: "hub.public_probe" }), (error) => {
          if (error) pending.reject(error);
        });
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error("Could not send public probe"));
      }
    });
  }

  receive(envId: string, ws: WebSocket, message: RelayMessage): void {
    if (this.currentSocket(envId) !== ws) return;
    if (message.type === "env.relay_status") {
      const status = readRelayStatus(message);
      if (!status) {
        ws.close(4002, "Invalid relay status");
        return;
      }
      this.onRelayStatus(envId, status);
      return;
    }

    const pending = this.#pending.get(ws)?.get(message.requestId);
    if (!pending || pending.envId !== envId || pending.configRevision !== message.configRevision || pending.origin !== message.origin) return;
    const result = readProbeResult(message);
    if (result) pending.resolve(result);
    else pending.reject(new Error("Invalid public probe result"));
  }

  disconnect(ws: WebSocket | null | undefined, reason: string): void {
    if (!ws) return;
    for (const probe of this.#pending.get(ws)?.values() ?? []) probe.reject(new Error(reason));
  }

  close(reason: string): void {
    for (const ws of this.#pending.keys()) this.disconnect(ws, reason);
  }
}
