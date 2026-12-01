import { createHash, createHmac } from "node:crypto";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { DevicePeerConfig } from "@kulo/protocol";
import { discoverLocalInstance, LocalInstanceInUseError, LocalInstanceOwner, type LocalInstanceStatus } from "./local-instance.js";
import { getPeerConfigPath, localPeerProof, localPeerProxyToken, localPeerScopes, peerScopeHubId } from "./peer-config.js";
import { equalPeerToken } from "./peer-http-helpers.js";

function peerInstances(config: DevicePeerConfig, configPath: string) {
  const filename = path.resolve(configPath);
  return localPeerScopes(config).map((scope) => {
    // Both generations of the CLI use the original, unprefixed tuple in their lock filenames.
    const id = createHash("sha256").update(JSON.stringify([path.basename(filename), ...scope.slice(1)])).digest("hex").slice(0, 32);
    const files = { directory: path.dirname(filename), name: "peer-" + id, identity: localPeerProof(config, "instance-owner", scope) };
    return { files, token: localPeerProxyToken(config, scope) };
  });
}

export class DevicePeerInUseError extends LocalInstanceInUseError {}

type PeerLease = { owner: LocalInstanceOwner; token: string; credentialHint: string };
type Publication = { address: AddressInfo; releases: Array<() => void> };

// A client can ask for proof of a still-valid legacy token without transmitting that bearer to the listener.
function credentialHint(clientToken: string, token: string): string {
  return createHmac("sha256", clientToken).update(JSON.stringify(["kulo-local-peer-discovery", token])).digest("hex");
}

function releaseAll(releases: Array<() => void>): void {
  const failures: unknown[] = [];
  for (const release of releases) {
    try { release(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "无法完整清理本机设备运行信息。");
}

export class DevicePeerOwner {
  readonly #leases = new Map<string, PeerLease>();
  readonly #publications = new Set<Publication>();
  readonly #explicitToken?: string;
  readonly #pairing: Pick<DevicePeerConfig, "deviceId" | "clientToken" | "envToken" | "rootDir">;
  #hubId?: string;
  #hubUrl?: string;
  #preferredToken: string;
  #stableName?: string;
  #closed = false;

  constructor(config: DevicePeerConfig, private readonly configPath: string, authToken?: string) {
    this.#pairing = { deviceId: config.deviceId, clientToken: config.clientToken, envToken: config.envToken, rootDir: path.resolve(config.rootDir) };
    this.#explicitToken = authToken?.trim() || undefined;
    this.#preferredToken = this.#explicitToken ?? localPeerProxyToken(config);
    this.updateConfig(config);
  }

  get authToken(): string { return this.#preferredToken; }

  acceptsToken(value: string | undefined): boolean {
    for (const { token } of this.#leases.values()) {
      if (equalPeerToken(value, token)) return true;
    }
    return false;
  }

  updateConfig(next: DevicePeerConfig): void {
    if (this.#closed) throw new Error("设备客户端已关闭。");
    const hubId = peerScopeHubId(next);
    if (next.deviceId !== this.#pairing.deviceId || next.clientToken !== this.#pairing.clientToken || next.envToken !== this.#pairing.envToken ||
        path.resolve(next.rootDir) !== this.#pairing.rootDir || (this.#hubId !== undefined && this.#hubId !== hubId) ||
        (next.cluster !== undefined && next.cluster.hubId !== hubId)) {
      throw new Error("设备连接身份已改变，请重新接入主脑。");
    }
    if (this.#hubId === hubId && this.#hubUrl === next.hubUrl) return;

    const instances = peerInstances(next, this.configPath);
    const added = new Map<string, PeerLease>();
    const published: Array<{ publication: Publication; release: () => void }> = [];
    try {
      for (const { files, token } of instances) {
        if (this.#leases.has(files.name)) continue;
        const owner = LocalInstanceOwner.acquire(files, "这台 Kulo 设备客户端已在运行。");
        const accepted = this.#explicitToken ?? token;
        added.set(files.name, { owner, token: accepted, credentialHint: credentialHint(next.clientToken, accepted) });
        for (const publication of this.#publications) {
          published.push({ publication, release: owner.publish(publication.address) });
        }
      }
    } catch (error) {
      releaseAll(Array.from(added.values(), ({ owner }) => () => owner.close()));
      if (error instanceof LocalInstanceInUseError) throw new DevicePeerInUseError(error.directory, error.message);
      throw error;
    }
    // Retain earlier URL leases: a legacy launcher may already be holding that configuration.
    for (const [name, lease] of added) this.#leases.set(name, lease);
    for (const { publication, release } of published) publication.releases.push(release);
    this.#hubId = hubId;
    this.#hubUrl = next.hubUrl;
    this.#preferredToken = this.#explicitToken ?? instances[0]!.token;
    this.#stableName = hubId === undefined ? undefined : instances[0]!.files.name;
  }

  publish(address: AddressInfo): () => void {
    if (this.#closed) throw new Error("设备客户端已关闭。");
    const publication: Publication = { address, releases: [] };
    try {
      for (const { owner } of this.#leases.values()) publication.releases.push(owner.publish(address));
    } catch (error) {
      releaseAll(publication.releases);
      throw error;
    }
    this.#publications.add(publication);
    return () => {
      if (this.#publications.delete(publication)) releaseAll(publication.releases);
    };
  }

  proveLocalIdentity(req: http.IncomingMessage, res: http.ServerResponse, status: Omit<LocalInstanceStatus, "pid">): boolean {
    const details = this.#stableName ? { ...status, peerScope: this.#stableName } : status;
    const hint = new URL(req.url ?? "/", "http://localhost").searchParams.get("peerCredential");
    const requested = hint && Array.from(this.#leases.values()).find((lease) => equalPeerToken(hint, lease.credentialHint));
    for (const { owner, token } of this.#leases.values()) {
      if (owner.proveLocalIdentity(req, res, requested ? requested.token : token, details)) return true;
    }
    return false;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#publications.clear();
    const releases = Array.from(this.#leases.values(), ({ owner }) => () => owner.close());
    this.#leases.clear();
    releaseAll(releases);
  }
}

export function claimDevicePeer(config: DevicePeerConfig, configPath: string, authToken?: string): DevicePeerOwner {
  return new DevicePeerOwner(config, configPath, authToken);
}

export async function discoverDevicePeer(config: DevicePeerConfig, localToken?: string, configPath = getPeerConfigPath()) {
  const instances = peerInstances(config, configPath);
  const token = localToken?.trim() || undefined;
  const stableName = instances.length > 1 ? instances[0]!.files.name : undefined;
  const route = token ? "/_kulo/instance?peerCredential=" + credentialHint(config.clientToken, token) : "/_kulo/instance";
  for (const instance of instances) {
    const found = await discoverLocalInstance(instance.files, route, token ?? instance.token);
    if (!found) continue;
    // The signed status lets a current owner distinguish another known Hub even on the shared v1 filename.
    if (stableName && "peerScope" in found.status && found.status.peerScope !== stableName) {
      throw new Error("本机设备客户端正在使用其他主脑或工作目录。");
    }
    return found;
  }
}
