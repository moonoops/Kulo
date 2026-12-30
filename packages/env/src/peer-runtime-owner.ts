import { createHmac } from "node:crypto";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { DevicePeerConfig } from "@kulo/protocol";
import { discoverLocalInstance, LocalInstanceInUseError, LocalInstanceOwner, type LocalInstanceStatus } from "./local-instance.js";
import { getPeerConfigPath, localPeerProof, localPeerProxyToken, localPeerScopes, peerScopeHubId, sha256Json } from "./peer-config.js";
import { eqToken } from "./peer-http-helpers.js";

export class DevicePeerInUseError extends LocalInstanceInUseError {}
type Lease = { owner: LocalInstanceOwner; token: string; hint: string };
type Pub = { address: AddressInfo; rels: Array<() => void> };

const hintOf = (tok: string, val: string) => createHmac("sha256", tok).update(JSON.stringify(["kulo-local-peer-discovery", val])).digest("hex");
function peerInstances(cfg: DevicePeerConfig, cfgPath: string) {
  const f = path.resolve(cfgPath);
  return localPeerScopes(cfg).map((scope) => ({
    files: {
      directory: path.dirname(f),
      name: `peer-${sha256Json([path.basename(f), ...scope.slice(1)]).slice(0, 32)}`,
      identity: localPeerProof(cfg, "instance-owner", scope),
    },
    token: localPeerProxyToken(cfg, scope),
  }));
}
function runAll(fns: Array<() => void>) {
  const errs: unknown[] = [];
  for (const fn of fns) try { fn(); } catch (e) { errs.push(e); }
  if (errs.length) throw new AggregateError(errs, "无法完整清理本机设备运行信息。");
}

export class DevicePeerOwner {
  readonly #leases = new Map<string, Lease>();
  readonly #pubs = new Set<Pub>();
  readonly #explicit?: string;
  readonly #pair: Pick<DevicePeerConfig, "deviceId" | "clientToken" | "envToken" | "rootDir">;
  #hubId?: string; #hubUrl?: string; #prefTok: string; #stable?: string; #closed = false;

  constructor(cfg: DevicePeerConfig, private readonly cfgPath: string, authToken?: string) {
    this.#pair = { deviceId: cfg.deviceId, clientToken: cfg.clientToken, envToken: cfg.envToken, rootDir: path.resolve(cfg.rootDir) };
    this.#explicit = authToken?.trim() || undefined;
    this.#prefTok = this.#explicit ?? localPeerProxyToken(cfg);
    this.updateConfig(cfg);
  }

  get authToken(): string { return this.#prefTok; }
  acceptsToken(v?: string): boolean { return [...this.#leases.values()].some((l) => eqToken(v, l.token)); }

  updateConfig(next: DevicePeerConfig): void {
    if (this.#closed) throw new Error("设备客户端已关闭。");
    const hubId = peerScopeHubId(next);
    if (next.deviceId !== this.#pair.deviceId || next.clientToken !== this.#pair.clientToken || next.envToken !== this.#pair.envToken ||
        path.resolve(next.rootDir) !== this.#pair.rootDir || (this.#hubId !== undefined && this.#hubId !== hubId) || (next.cluster && next.cluster.hubId !== hubId)) {
      throw new Error("设备连接身份已改变，请重新接入主脑。");
    }
    if (this.#hubId === hubId && this.#hubUrl === next.hubUrl) return;
    const insts = peerInstances(next, this.cfgPath), added = new Map<string, Lease>();
    const pubd: Array<{ pub: Pub; rel: () => void }> = [];
    try {
      for (const { files, token } of insts) {
        if (this.#leases.has(files.name)) continue;
        const owner = LocalInstanceOwner.acquire(files, "这台 Kulo 设备客户端已在运行。"), tok = this.#explicit ?? token;
        added.set(files.name, { owner, token: tok, hint: hintOf(next.clientToken, tok) });
        for (const pub of this.#pubs) pubd.push({ pub, rel: owner.publish(pub.address) });
      }
    } catch (e) {
      runAll([...added.values()].map(({ owner }) => () => owner.close()));
      if (e instanceof LocalInstanceInUseError) throw new DevicePeerInUseError(e.directory, e.message);
      throw e;
    }
    for (const [n, l] of added) this.#leases.set(n, l);
    for (const { pub, rel } of pubd) pub.rels.push(rel);
    this.#hubId = hubId; this.#hubUrl = next.hubUrl;
    this.#prefTok = this.#explicit ?? insts[0]!.token;
    this.#stable = hubId === undefined ? undefined : insts[0]!.files.name;
  }

  publish(address: AddressInfo): () => void {
    if (this.#closed) throw new Error("设备客户端已关闭。");
    const pub: Pub = { address, rels: [] };
    try { for (const { owner } of this.#leases.values()) pub.rels.push(owner.publish(address)); }
    catch (e) { runAll(pub.rels); throw e; }
    this.#pubs.add(pub);
    return () => { if (this.#pubs.delete(pub)) runAll(pub.rels); };
  }

  proveLocalIdentity(req: http.IncomingMessage, res: http.ServerResponse, status: Omit<LocalInstanceStatus, "pid">): boolean {
    const details = this.#stable ? { ...status, peerScope: this.#stable } : status;
    const hint = new URL(req.url ?? "/", "http://localhost").searchParams.get("peerCredential");
    const reqL = hint && [...this.#leases.values()].find((l) => eqToken(hint, l.hint));
    return [...this.#leases.values()].some(({ owner, token }) => owner.proveLocalIdentity(req, res, reqL ? reqL.token : token, details));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true; this.#pubs.clear();
    const fns = [...this.#leases.values()].map(({ owner }) => () => owner.close());
    this.#leases.clear(); runAll(fns);
  }
}

export const claimDevicePeer = (cfg: DevicePeerConfig, cfgPath: string, authToken?: string) => new DevicePeerOwner(cfg, cfgPath, authToken);

export async function discoverDevicePeer(cfg: DevicePeerConfig, localToken?: string, cfgPath = getPeerConfigPath(), timeoutMs?: number) {
  const insts = peerInstances(cfg, cfgPath), tok = localToken?.trim() || undefined;
  const stable = insts.length > 1 ? insts[0]!.files.name : undefined;
  const route = tok ? `/_kulo/instance?peerCredential=${hintOf(cfg.clientToken, tok)}` : "/_kulo/instance";
  for (const inst of insts) {
    const found = await discoverLocalInstance(inst.files, route, tok ?? inst.token, timeoutMs);
    if (!found) continue;
    if (stable && "peerScope" in found.status && found.status.peerScope !== stable) throw new Error("本机设备客户端正在使用其他主脑或工作目录。");
    return found;
  }
}
