import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PublicFirewallBackend as Backend, PublicFirewallStatus as FwStatus } from "@kulo/protocol";
import { writePrivateJsonAtomic } from "./platform-fs.js";

const TAG_PFX = "kulo-public-ingress";
const UFW_BINS = ["/usr/sbin/ufw", "/sbin/ufw", "/usr/bin/ufw"], FWD_BINS = ["/usr/bin/firewall-cmd", "/bin/firewall-cmd", "/usr/sbin/firewall-cmd"];

export interface PublicFirewallController { readonly status?: FwStatus; sync(port: number | null): Promise<FwStatus> }
export interface FirewallCommandResult { exitCode: number; stdout: string; stderr: string }
export type FirewallCommandRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<FirewallCommandResult>;
export interface PublicFirewallOptions {
  stateDir?: string; instanceTag?: string; platform?: NodeJS.Platform; getuid?: () => number | undefined;
  existsSync?: (p: string) => boolean; runCommand?: FirewallCommandRunner; commandTimeoutMs?: number; disabled?: boolean; onLog?: (m: string) => void;
}
export interface ParsedUfwRule {
  index: number; to: string; action: "ALLOW" | "DENY" | "REJECT" | "LIMIT"; direction: "IN" | "OUT" | "FWD";
  from: string; ipv6: boolean; iface?: string; target: string; comment?: string; ownedPort?: number;
}
export interface ParsedUfwStatus { active: boolean; rules: ParsedUfwRule[] }

const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65535;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function defaultRun(file: string, args: readonly string[], ms: number): Promise<FirewallCommandResult> {
  const pathEnv = [...new Set([...(process.env.PATH ?? "").split(":").filter(Boolean), "/usr/sbin", "/usr/bin", "/sbin", "/bin"])].join(":");
  return new Promise((res, rej) => {
    execFile(file, [...args], { timeout: ms, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C", LANG: "C", PATH: pathEnv } }, (err, out, serr) => {
      const code = err ? (err as NodeJS.ErrnoException & { code?: string | number }).code : 0;
      if (typeof code === "number") return res({ exitCode: code, stdout: String(out), stderr: String(serr) });
      rej(err);
    });
  });
}

function matchesTcp(target: string, port: number) {
  if (target === "Anywhere") return true;
  const m = /^([0-9,:]+)(?:\/(tcp|udp))?$/iu.exec(target);
  return Boolean(m && m[2]?.toLowerCase() !== "udp" && m[1]!.split(",").some((p) => {
    if (/^\d+$/u.test(p)) return Number(p) === port;
    const r = /^(\d+):(\d+)$/u.exec(p);
    return Boolean(r && port >= Number(r[1]) && port <= Number(r[2]));
  }));
}

export function parseUfwNumberedStatus(output: string): ParsedUfwStatus | undefined {
  const sm = /^Status:\s*(active|inactive)\b/im.exec(output);
  if (!sm) return;
  if (sm[1]!.toLowerCase() !== "active") return { active: false, rules: [] };
  const rules: ParsedUfwRule[] = [];
  for (const line of output.split(/\r?\n/u)) {
    const lm = /^\[\s*(\d+)\]\s+(.+)$/u.exec(line.trim()), index = lm ? Number(lm[1]) : 0;
    if (!lm || !Number.isSafeInteger(index) || index < 1) continue;
    const rest = lm[2]!.trim(), ci = rest.search(/\s+#(?:\s|$)/u);
    const body = (ci === -1 ? rest : rest.slice(0, ci)).trim();
    const comment = ci === -1 ? undefined : rest.slice(ci).replace(/^\s+#\s*/u, "").trim() || undefined;
    const m = /^(.*?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+)$/u.exec(body);
    if (!m) continue;
    const rTo = m[1]!.trim(), rFrom = m[4]!.trim(), ipv6 = /\(v6\)/iu.test(rTo) || /\(v6\)/iu.test(rFrom);
    const to = rTo.replace(/\s*\(v6\)/giu, "").trim(), from = rFrom.replace(/\s*\((?:v6|log|log-all|out)\)/giu, "").trim();
    const im = /^(.*?)\s+on\s+(\S+)$/u.exec(to), target = (im ? im[1]! : to).trim(), iface = im?.[2];
    const ownedPort = !iface ? Number(/^(\d+)\/tcp$/iu.exec(target)?.[1] ?? NaN) : NaN;
    rules.push({
      index, to, action: m[2] as ParsedUfwRule["action"], direction: (m[3] ?? "IN") as ParsedUfwRule["direction"],
      from, ipv6, target, ...(iface && { iface }), ...(comment && { comment }), ...(validPort(ownedPort) && { ownedPort }),
    });
  }
  return { active: true, rules };
}

export const hasPreexistingUfwPublicTcpAllow = (rules: readonly ParsedUfwRule[], port: number, tag: string): boolean =>
  rules.some((r) => r.comment !== tag && !r.iface && r.direction === "IN" && (r.action === "ALLOW" || r.action === "LIMIT") &&
    (r.from === "Anywhere" || (!r.ipv6 && r.from === "0.0.0.0/0") || (r.ipv6 && r.from === "::/0")) && matchesTcp(r.target, port));

export class PublicFirewallManager implements PublicFirewallController {
  readonly #tag: string; readonly #stateFile?: string; readonly #platform: NodeJS.Platform;
  readonly #getuid: () => number | undefined; readonly #exists: (p: string) => boolean;
  readonly #run: FirewallCommandRunner; readonly #ms: number; readonly #disabled: boolean; readonly #onLog?: (m: string) => void;
  readonly #fwdOwned = new Set<number>();
  #fwdLoaded = false; #q = Promise.resolve(); #status?: FwStatus;

  constructor(o: PublicFirewallOptions = {}) {
    const { stateDir, instanceTag, platform = process.platform, commandTimeoutMs = 8_000, onLog } = o;
    const clean = instanceTag?.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 24);
    this.#tag = clean ? `${TAG_PFX}-${clean}` : stateDir ? `${TAG_PFX}-${createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, 12)}` : TAG_PFX;
    this.#stateFile = stateDir ? path.join(stateDir, "public-firewall.json") : undefined;
    this.#platform = platform; this.#getuid = o.getuid ?? (() => (typeof process.getuid === "function" ? process.getuid() : undefined));
    this.#exists = o.existsSync ?? fs.existsSync; this.#run = o.runCommand ?? defaultRun;
    this.#ms = commandTimeoutMs; this.#disabled = o.disabled ?? process.env.KULO_DISABLE_PUBLIC_FIREWALL === "1"; this.#onLog = onLog;
  }

  get tag() { return this.#tag; }
  get status() { return this.#status ? { ...this.#status } : undefined; }
  sync(port: number | null): Promise<FwStatus> {
    const next = this.#q.then(async () => { const r = await this.#sync(port); this.#status = r; return { ...r }; });
    this.#q = next.then(() => {}, () => {}); return next;
  }

  async #exec(bin: string, args: readonly string[], fb?: string, ok?: (r: FirewallCommandResult) => boolean) {
    try {
      const res = await this.#run(bin, args, this.#ms);
      if (fb && !(ok ? ok(res) : res.exitCode === 0)) return { ok: false as const, error: (res.stderr || res.stdout).trim().replace(/\s+/gu, " ").slice(0, 240) || fb };
      return { ok: true as const, res };
    } catch (e) { return { ok: false as const, error: errMsg(e) }; }
  }
  #log = (m: string) => this.#onLog?.(`[PublicFirewall] ${m}`);
  #out = (backend: Backend, port: number | null, state: FwStatus["state"], error?: string): FwStatus =>
    ({ state: error ? "error" : state, backend, ...(port !== null && { port }), ...(error !== undefined && { error }) });

  async #sync(port: number | null): Promise<FwStatus> {
    if (port !== null && !validPort(port)) return { state: "error", error: "Invalid public firewall port" };
    if (this.#disabled) return { state: "noop" };
    if (this.#platform !== "linux") return { state: "unsupported" };
    const ufw = UFW_BINS.find((p) => this.#exists(p)), fwd = FWD_BINS.find((p) => this.#exists(p));
    if (!ufw && !fwd) return { state: "noop" };
    if (this.#getuid() !== 0) {
      if (port === null) return { state: "noop" };
      const b: Backend = ufw ? "ufw" : "firewalld";
      return { state: "manual_required", backend: b, port, error: `需要 root 权限配置 ${b} 防火墙。` };
    }
    return (ufw && (await this.#tryUfw(ufw, port))) || (fwd && (await this.#tryFwd(fwd, port))) || { state: "noop" };
  }

  async #tryUfw(bin: string, port: number | null) {
    const out = (s: FwStatus["state"], err?: string) => this.#out("ufw", port, s, err);
    const run = (a: readonly string[], fb?: string) => this.#exec(bin, a, fb);
    const st = await run(["status", "numbered"], "ufw status failed");
    if (!st.ok) return out("error", st.error);
    const parsed = parseUfwNumberedStatus(st.res.stdout);
    if (!parsed) return out("error", "Unable to parse ufw status");
    if (!parsed.active) return;
    const owned = (rs: readonly ParsedUfwRule[], keep?: number) => rs.filter((r) => r.comment === this.#tag && r.ownedPort !== undefined && r.ownedPort !== keep);
    const del = async (rs: readonly ParsedUfwRule[]) => {
      const closed = new Set<number>();
      for (const r of [...rs].sort((a, b) => b.index - a.index)) {
        const d = await run(["--force", "delete", String(r.index)], `ufw delete ${r.index} failed`);
        if (!d.ok) return d.error;
        closed.add(r.ownedPort!);
      }
      if (closed.size) this.#log(`Closed ${[...closed].map((p) => `${p}/tcp`).join(", ")} via ufw`);
    };
    if (port === null || hasPreexistingUfwPublicTcpAllow(parsed.rules, port, this.#tag)) return out(port === null ? "noop" : "preexisting", await del(owned(parsed.rules)));
    const hasOwned = (ipv6: boolean) => parsed.rules.some((r) => r.comment === this.#tag && r.ipv6 === ipv6 && r.direction === "IN" && r.action === "ALLOW" && r.ownedPort === port);
    const ufwHasIpv6 = parsed.rules.some((r) => r.ipv6);
    if (!hasOwned(false) || (ufwHasIpv6 && !hasOwned(true))) {
      const add = await run(["allow", `${port}/tcp`, "comment", this.#tag], `ufw allow ${port}/tcp failed`);
      if (!add.ok) return out("error", add.error);
      this.#log(`Opened ${port}/tcp via ufw`);
    }
    if (owned(parsed.rules, port).length) {
      const ref = await run(["status", "numbered"], "ufw refresh failed"), r2 = ref.ok ? parseUfwNumberedStatus(ref.res.stdout) : undefined;
      if (!ref.ok) return out("error", ref.error);
      if (r2?.active) return out("managed", await del(owned(r2.rules, port)));
    }
    return out("managed");
  }

  #saveFwd() {
    if (!this.#stateFile) return;
    try {
      if (!this.#fwdOwned.size) fs.rmSync(this.#stateFile, { force: true });
      else writePrivateJsonAtomic(this.#stateFile, { version: 1, backend: "firewalld", ports: [...this.#fwdOwned].sort((a, b) => a - b) }, { pretty: false, fsync: false });
    } catch (e) { this.#log(`firewalld state error: ${errMsg(e)}`); }
  }

  async #tryFwd(bin: string, port: number | null) {
    const out = (s: FwStatus["state"], err?: string) => this.#out("firewalld", port, s, err);
    const run = (a: readonly string[], fb?: string, ok?: (r: FirewallCommandResult) => boolean) => this.#exec(bin, a, fb, ok);
    const st = await run(["--state"]);
    if (!st.ok) return out("error", st.error);
    if (st.res.exitCode !== 0 || st.res.stdout.trim() !== "running") return;
    if (!this.#fwdLoaded) {
      this.#fwdLoaded = true;
      try {
        const raw = this.#stateFile && this.#exists(this.#stateFile) ? JSON.parse(fs.readFileSync(this.#stateFile, "utf8")) as { backend?: unknown; ports?: unknown } : null;
        if (raw?.backend === "firewalld" && Array.isArray(raw.ports)) for (const p of raw.ports) if (typeof p === "number" && validPort(p)) this.#fwdOwned.add(p);
      } catch {}
    }
    const owned = this.#fwdOwned, tcp = (p: number) => `${p}/tcp`, fail = (op: string, p: number) => `firewall-cmd ${op} ${tcp(p)} failed`;
    const clean = async (keep: number | null) => {
      try {
        for (const p of [...owned].filter((x) => x !== keep)) {
          const perm = await run(["--permanent", `--query-port=${tcp(p)}`]);
          if (!perm.ok) return perm.error;
          if (perm.res.exitCode === 0) { owned.delete(p); continue; }
          const rem = await run([`--remove-port=${tcp(p)}`], fail("remove", p), (r) => r.exitCode === 0 || r.exitCode === 11 || /NOT_ENABLED/iu.test(r.stderr));
          if (!rem.ok) return rem.error;
          owned.delete(p); this.#log(`Closed ${tcp(p)} via firewalld`);
        }
      } finally { this.#saveFwd(); }
    };
    if (port === null) return out("noop", await clean(null));
    const q = await run([`--query-port=${tcp(port)}`], fail("query", port), (r) => r.exitCode === 0 || r.exitCode === 1);
    if (!q.ok) return out("error", q.error);
    if (q.res.exitCode === 0) { const own = owned.has(port); return out(own ? "managed" : "preexisting", await clean(own ? port : null)); }
    const add = await run([`--add-port=${tcp(port)}`], fail("add", port));
    if (!add.ok) return out("error", add.error);
    owned.add(port); this.#saveFwd(); this.#log(`Opened ${tcp(port)} via firewalld`);
    return out("managed", await clean(port));
  }
}
