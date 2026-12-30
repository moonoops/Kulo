import { randomUUID } from "node:crypto";
import type { DeviceChatInvitation, DevicePeerConfig, DeviceRoleTransition } from "@kulo/protocol";
import {
  activateStagedPeer, authenticatedPeerHub, detachActivePeer, getPeerConfigPath,
  invalidDeviceInvitation, pairingFingerprint, savePeerConfig, stageDevicePeer, stagedPeerForAction,
} from "./peer-config.js";

export interface PreparedDeviceRoleChange { receipt: DeviceRoleTransition; start(): Promise<void>; cancel(): void }
interface RoleRuntime {
  configPath?: string; rootDir?: string; startHub?: () => Promise<unknown> | void;
  startPeer?: (config: DevicePeerConfig) => Promise<{ ready?: Promise<void> } | void> | void; onRecoveryFailure?: (err: Error) => void;
}
interface CurrentPeer { config: DevicePeerConfig; isSameHub(): Promise<boolean> }

const PUBLIC_CODES = new Set(["local_tasks_running", "device_invitation_invalid", "device_host_unreachable", "device_tls_error"]);
const err409 = (m: string, code?: string) => Object.assign(new Error(m), { status: 409, ...(code && { code }) });
const pubCode = (e: unknown) => { const c = (e as { code?: unknown })?.code; return typeof c === "string" && PUBLIC_CODES.has(c) ? c : undefined; };

export async function waitForPeerReady(peer: { ready?: Promise<unknown> } | void): Promise<void> {
  if (!peer?.ready) return;
  let t: NodeJS.Timeout | undefined;
  try { await Promise.race([peer.ready, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("主机连接超时。")), 30_000).unref(); })]); }
  finally { clearTimeout(t); }
}

export class DeviceRoleTransitions {
  #cur?: { key: string; change: PreparedDeviceRoleChange };
  readonly #receipts = new Map<string, { key: string; receipt: DeviceRoleTransition }>();
  #settling = Promise.resolve();

  constructor(private readonly rt: RoleRuntime) {}
  get canJoin() { return Boolean(this.rt.startPeer); }
  get canLeave() { return Boolean(this.rt.startHub); }
  settled() { return this.#settling; }
  lookup(id: string) { const r = this.#receipts.get(id)?.receipt; return r && { ...r }; }
  #cfgPath = () => this.rt.configPath ?? getPeerConfigPath();

  #prepare(key: string, targetRole: DeviceRoleTransition["targetRole"], run: () => Promise<void>, reqId?: string, resume = false): PreparedDeviceRoleChange {
    const recs = this.#receipts, prior = reqId && recs.get(reqId);
    if (prior && prior.receipt.status !== "switching" && !(resume && prior.receipt.status === "failed")) {
      if (prior.key !== key) throw err409("切换请求与原记录不一致。");
      return { receipt: { ...prior.receipt }, start: async () => {}, cancel: () => {} };
    }
    if (this.#cur?.change.receipt.status === "switching") {
      if (this.#cur.key === key && (!reqId || reqId === this.#cur.change.receipt.id)) return this.#cur.change;
      throw err409("正在切换运行模式，请稍候。", "role_switch_busy");
    }
    const receipt: DeviceRoleTransition = { id: reqId ?? randomUUID(), targetRole, status: "switching" };
    let done: Promise<void> | undefined;
    const clear = () => { if (this.#cur?.change.receipt === receipt) this.#cur = undefined; };
    const change: PreparedDeviceRoleChange = {
      receipt,
      start: () => {
        if (receipt.status !== "switching" || done) return done ?? Promise.resolve();
        done = run().then(() => { receipt.status = "ready"; }, (e: unknown) => {
          receipt.status = "failed"; receipt.error = e instanceof Error ? e.message : "切换失败，请重试。";
          const code = pubCode(e); if (code) receipt.code = code;
        }).finally(clear);
        return (this.#settling = done);
      },
      cancel: () => {
        if (done || receipt.status !== "switching") return;
        receipt.status = "failed"; receipt.error = "接入确认未保存。"; recs.delete(receipt.id); clear();
      },
    };
    this.#cur = { key, change };
    if (recs.size >= 32) recs.delete(recs.keys().next().value!);
    recs.set(receipt.id, { key, receipt });
    return change;
  }

  async #restore<T>(fn?: () => T | Promise<T>) {
    if (!fn) throw new Error("未能切换运行模式。");
    try { return await fn(); } catch { const f = new Error("运行服务未能恢复，请重新打开 Kulo。"); this.rt.onRecoveryFailure?.(f); throw f; }
  }

  join(input: DeviceChatInvitation, checkTasks: () => Promise<void>, reqId?: string, rootDir = this.rt.rootDir, cur?: CurrentPeer) {
    const cfgPath = this.#cfgPath();
    return this.#join(`${pairingFingerprint(input)}:${input.hubId ?? ""}`, async () => {
      let cfg: DevicePeerConfig;
      try { cfg = await stageDevicePeer({ ...input, configPath: cfgPath, rootDir }, reqId, cur?.config); }
      catch (e) { if (pubCode(e)) throw e; throw new Error("设备配对失败，请重试。"); }
      if (input.hubId && (await authenticatedPeerHub(cfg, 8_000)).hubId !== input.hubId) throw invalidDeviceInvitation();
      return cfg;
    }, checkTasks, reqId, cur);
  }
  resumeJoin(actionId: string, hubUrl: string, checkTasks: () => Promise<void>) {
    const st = stagedPeerForAction(this.#cfgPath(), actionId, hubUrl);
    return st ? this.#join(actionId, async () => st, checkTasks, actionId, undefined, true) : undefined;
  }
  canResumeJoin = (actionId: string, hubUrl: string) => Boolean(stagedPeerForAction(this.#cfgPath(), actionId, hubUrl));

  #join(key: string, getCfg: () => Promise<DevicePeerConfig>, checkTasks: () => Promise<void>, reqId?: string, cur?: CurrentPeer, resume = false) {
    const { startPeer, startHub } = this.rt, cfgPath = this.#cfgPath();
    if (!startPeer) throw err409("不支持接入其他主机。");
    return this.#prepare(key, "joined", async () => {
      if (cur) { if (await cur.isSameHub()) return; await checkTasks(); }
      const cfg = await getCfg(); await checkTasks();
      let ok = false;
      try { await waitForPeerReady(await startPeer(cfg)); ok = true; activateStagedPeer(cfg, cfgPath); }
      catch {
        await this.#restore(cur ? () => startPeer(cur.config) : startHub);
        if (ok) throw new Error("未能保存设备连接，已恢复原模式。");
        throw Object.assign(new Error(cur ? "未能连接目标主机，已恢复原连接。" : "未能连接目标主机，已恢复本机独立运行。"), { code: "device_host_unreachable" });
      }
    }, reqId, resume);
  }

  #toHub(key: string, cfg: DevicePeerConfig, msgs: [string, string], onErr: (e: unknown) => Error, before?: () => Promise<void>, reqId?: string) {
    const { startHub, startPeer } = this.rt, cfgPath = this.#cfgPath();
    if (!startHub) throw err409(msgs[0]);
    return this.#prepare(key, "hub", async () => {
      await before?.();
      try { await startHub(); detachActivePeer(cfg, cfgPath); }
      catch (e) {
        const peer = await this.#restore(startPeer && (() => startPeer(cfg)));
        try { await waitForPeerReady(peer); } catch { throw new Error(msgs[1]); }
        throw onErr(e);
      }
    }, reqId);
  }
  leave(cfg: DevicePeerConfig, reqId?: string) {
    return this.#toHub("leave", cfg, ["不支持在线退出主机。", "未能启动本机主机，远程主机不可达。"], () => new Error("未能启动本机主机，已恢复原设备连接。"), undefined, reqId);
  }
  promote(cfg: DevicePeerConfig, prepareReplica: () => Promise<void>, reqId?: string) {
    return this.#toHub(`promote:${reqId ?? "self"}`, cfg, ["不支持切换为主机。", "切换主机失败，已恢复备用入口。"], (e) => (e instanceof Error ? e : new Error("切换主机失败。")), prepareReplica, reqId);
  }
  demoteToPeer(nextCfg: DevicePeerConfig, reqId?: string): PreparedDeviceRoleChange {
    if (!this.rt.startPeer) throw err409("不支持降级为备用主机。");
    const prev = this.#cur?.change;
    const ch = this.#prepare(`demote:${nextCfg.hubUrl}:${nextCfg.cluster?.epoch ?? 0}`, "joined", async () => { await waitForPeerReady(await this.rt.startPeer!(nextCfg)); }, reqId);
    if (ch === prev || ch.receipt.status !== "switching") return ch;
    try { savePeerConfig(nextCfg, this.#cfgPath()); } catch (e) { ch.cancel(); throw e; }
    return ch;
  }
}
