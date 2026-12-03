import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PublicFirewallBackend, PublicFirewallStatus } from "@kulo/protocol";

const DEFAULT_COMMAND_TIMEOUT_MS = 8_000;
const TAG_PREFIX = "kulo-public-ingress";
const STATE_FILENAME = "public-firewall.json";
const UFW_PATHS = ["/usr/sbin/ufw", "/sbin/ufw", "/usr/bin/ufw"] as const;
const FIREWALLD_PATHS = ["/usr/bin/firewall-cmd", "/bin/firewall-cmd", "/usr/sbin/firewall-cmd"] as const;
const STANDARD_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

export interface PublicFirewallController {
  readonly status?: PublicFirewallStatus;
  sync(port: number | null): Promise<PublicFirewallStatus>;
}

export interface FirewallCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type FirewallCommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<FirewallCommandResult>;

export interface PublicFirewallOptions {
  stateDir?: string;
  instanceTag?: string;
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
  existsSync?: (filePath: string) => boolean;
  runCommand?: FirewallCommandRunner;
  commandTimeoutMs?: number;
  disabled?: boolean;
  onLog?: (message: string) => void;
}

export interface ParsedUfwRule {
  index: number;
  to: string;
  action: "ALLOW" | "DENY" | "REJECT" | "LIMIT";
  direction: "IN" | "OUT" | "FWD";
  from: string;
  ipv6: boolean;
  iface?: string;
  target: string;
  comment?: string;
  ownedPort?: number;
}

export interface ParsedUfwStatus {
  active: boolean;
  rules: ParsedUfwRule[];
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function buildTag(options: Pick<PublicFirewallOptions, "stateDir" | "instanceTag">): string {
  if (options.instanceTag) {
    const clean = options.instanceTag.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 24);
    if (clean) return `${TAG_PREFIX}-${clean}`;
  }
  if (options.stateDir) {
    const digest = createHash("sha256").update(path.resolve(options.stateDir)).digest("hex").slice(0, 12);
    return `${TAG_PREFIX}-${digest}`;
  }
  return TAG_PREFIX;
}

function mergedPathEnv(): string {
  const existing = process.env.PATH ?? "";
  if (!existing) return STANDARD_PATH;
  const parts = existing.split(":").filter(Boolean);
  for (const dir of STANDARD_PATH.split(":")) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(":");
}

function defaultRunCommand(file: string, args: readonly string[], timeoutMs: number): Promise<FirewallCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C", LANG: "C", PATH: mergedPathEnv() },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const execError = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
        if (typeof execError.code === "number") {
          resolve({ exitCode: execError.code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        reject(error);
      },
    );
  });
}

function targetMatchesTcpPort(target: string, port: number): boolean {
  if (target === "Anywhere") return true;
  const match = /^([0-9,:]+)(?:\/(tcp|udp))?$/iu.exec(target);
  if (!match) return false;
  const proto = match[2]?.toLowerCase();
  if (proto === "udp") return false;
  for (const part of match[1]!.split(",")) {
    if (/^\d+$/u.test(part)) {
      if (Number(part) === port) return true;
    } else {
      const range = /^(\d+):(\d+)$/u.exec(part);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (port >= start && port <= end) return true;
      }
    }
  }
  return false;
}

export function parseUfwNumberedStatus(output: string): ParsedUfwStatus | undefined {
  const statusMatch = /^Status:\s*(active|inactive)\b/im.exec(output);
  if (!statusMatch) return undefined;
  const active = statusMatch[1]!.toLowerCase() === "active";
  if (!active) return { active: false, rules: [] };

  const rules: ParsedUfwRule[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const lineMatch = /^\[\s*(\d+)\]\s+(.+)$/u.exec(rawLine.trim());
    if (!lineMatch) continue;
    const index = Number(lineMatch[1]);
    if (!Number.isSafeInteger(index) || index < 1) continue;

    const rest = lineMatch[2]!.trim();
    const commentIndex = rest.search(/\s+#(?:\s|$)/u);
    const body = (commentIndex === -1 ? rest : rest.slice(0, commentIndex)).trim();
    const comment = commentIndex === -1 ? undefined : rest.slice(commentIndex).replace(/^\s+#\s*/u, "").trim() || undefined;

    const parts = /^(.*?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+)$/u.exec(body);
    if (!parts) continue;
    const rawTo = parts[1]!.trim();
    const action = parts[2] as ParsedUfwRule["action"];
    const direction = (parts[3] ?? "IN") as ParsedUfwRule["direction"];
    const rawFrom = parts[4]!.trim();

    const ipv6 = /\(v6\)/iu.test(rawTo) || /\(v6\)/iu.test(rawFrom);
    const cleanTo = rawTo.replace(/\s*\(v6\)/giu, "").trim();
    const cleanFrom = rawFrom.replace(/\s*\((?:v6|log|log-all|out)\)/giu, "").trim();
    const ifaceMatch = /^(.*?)\s+on\s+(\S+)$/u.exec(cleanTo);
    const target = (ifaceMatch ? ifaceMatch[1]! : cleanTo).trim();
    const iface = ifaceMatch?.[2];
    const ownedPortMatch = !iface ? /^(\d+)\/tcp$/iu.exec(target) : null;
    const ownedPort = ownedPortMatch ? Number(ownedPortMatch[1]) : undefined;

    rules.push({
      index,
      to: cleanTo,
      action,
      direction,
      from: cleanFrom,
      ipv6,
      ...(iface ? { iface } : {}),
      target,
      ...(comment ? { comment } : {}),
      ...(ownedPort !== undefined && validPort(ownedPort) ? { ownedPort } : {}),
    });
  }
  return { active: true, rules };
}

export function hasPreexistingUfwPublicTcpAllow(rules: readonly ParsedUfwRule[], port: number, tag: string): boolean {
  return rules.some(
    (rule) =>
      rule.comment !== tag &&
      !rule.ipv6 &&
      !rule.iface &&
      rule.direction === "IN" &&
      (rule.action === "ALLOW" || rule.action === "LIMIT") &&
      (rule.from === "Anywhere" || rule.from === "0.0.0.0/0") &&
      targetMatchesTcpPort(rule.target, port),
  );
}

function summarizeCommandError(result: FirewallCommandResult, fallback: string): string {
  const detail = (result.stderr || result.stdout).trim().replace(/\s+/gu, " ");
  return detail ? detail.slice(0, 240) : fallback;
}

export class PublicFirewallManager implements PublicFirewallController {
  readonly #tag: string;
  readonly #stateFile?: string;
  readonly #platform: NodeJS.Platform;
  readonly #getuid: () => number | undefined;
  readonly #existsSync: (filePath: string) => boolean;
  readonly #runCommand: FirewallCommandRunner;
  readonly #timeoutMs: number;
  readonly #disabled: boolean;
  readonly #onLog?: (message: string) => void;
  readonly #firewalldOwned = new Set<number>();
  #firewalldLoaded = false;
  #queue: Promise<void> = Promise.resolve();
  #status?: PublicFirewallStatus;

  constructor(options: PublicFirewallOptions = {}) {
    this.#tag = buildTag(options);
    this.#stateFile = options.stateDir ? path.join(options.stateDir, STATE_FILENAME) : undefined;
    this.#platform = options.platform ?? process.platform;
    this.#getuid = options.getuid ?? (() => (typeof process.getuid === "function" ? process.getuid() : undefined));
    this.#existsSync = options.existsSync ?? fs.existsSync;
    this.#runCommand = options.runCommand ?? defaultRunCommand;
    this.#timeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#disabled = options.disabled ?? process.env.KULO_DISABLE_PUBLIC_FIREWALL === "1";
    this.#onLog = options.onLog;
  }

  get tag(): string {
    return this.#tag;
  }

  get status(): PublicFirewallStatus | undefined {
    return this.#status ? { ...this.#status } : undefined;
  }

  sync(port: number | null): Promise<PublicFirewallStatus> {
    const next = this.#queue.then(() => this.#syncInternal(port));
    this.#queue = next.then(() => {}, () => {});
    return next;
  }

  #findBinary(candidates: readonly string[]): string | undefined {
    return candidates.find((candidate) => this.#existsSync(candidate));
  }

  async #syncInternal(port: number | null): Promise<PublicFirewallStatus> {
    const result = await this.#executeSync(port);
    this.#status = result;
    return { ...result };
  }

  async #executeSync(port: number | null): Promise<PublicFirewallStatus> {
    if (port !== null && !validPort(port)) {
      return { state: "error", error: "Invalid public firewall port" };
    }
    if (this.#disabled) return { state: "noop" };
    if (this.#platform !== "linux") return { state: "unsupported" };

    const ufwBin = this.#findBinary(UFW_PATHS);
    const firewalldBin = this.#findBinary(FIREWALLD_PATHS);
    if (!ufwBin && !firewalldBin) return { state: "noop" };

    const uid = this.#getuid();
    if (uid !== 0) {
      if (port === null) return { state: "noop" };
      const backend: PublicFirewallBackend = ufwBin ? "ufw" : "firewalld";
      return {
        state: "manual_required",
        backend,
        port,
        error: `需要 root 权限才能自动配置 ${backend} 防火墙。`,
      };
    }

    if (ufwBin) {
      const ufwResult = await this.#tryUfw(ufwBin, port);
      if (ufwResult) return ufwResult;
    }

    if (firewalldBin) {
      const firewalldResult = await this.#tryFirewalld(firewalldBin, port);
      if (firewalldResult) return firewalldResult;
    }

    return { state: "noop" };
  }

  async #tryUfw(ufwBin: string, port: number | null): Promise<PublicFirewallStatus | undefined> {
    let statusRun: FirewallCommandResult;
    try {
      statusRun = await this.#runCommand(ufwBin, ["status", "numbered"], this.#timeoutMs);
    } catch (error) {
      return {
        state: "error",
        backend: "ufw",
        ...(port !== null ? { port } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (statusRun.exitCode !== 0) {
      return {
        state: "error",
        backend: "ufw",
        ...(port !== null ? { port } : {}),
        error: summarizeCommandError(statusRun, "ufw status failed"),
      };
    }
    const parsed = parseUfwNumberedStatus(statusRun.stdout);
    if (!parsed) {
      return {
        state: "error",
        backend: "ufw",
        ...(port !== null ? { port } : {}),
        error: "Unable to parse ufw status output",
      };
    }
    if (!parsed.active) return undefined;

    if (port === null) {
      const delError = await this.#deleteUfwRules(
        ufwBin,
        parsed.rules.filter((rule) => rule.comment === this.#tag && rule.ownedPort !== undefined),
      );
      if (delError) return { state: "error", backend: "ufw", error: delError };
      return { state: "noop", backend: "ufw" };
    }

    const preexisting = hasPreexistingUfwPublicTcpAllow(parsed.rules, port, this.#tag);
    if (preexisting) {
      const stale = parsed.rules.filter((rule) => rule.comment === this.#tag && rule.ownedPort !== undefined);
      const delError = await this.#deleteUfwRules(ufwBin, stale);
      if (delError) return { state: "error", backend: "ufw", port, error: delError };
      return { state: "preexisting", backend: "ufw", port };
    }

    const ownedForPort = parsed.rules.some(
      (rule) =>
        rule.comment === this.#tag &&
        !rule.ipv6 &&
        rule.direction === "IN" &&
        rule.action === "ALLOW" &&
        rule.ownedPort === port,
    );
    const hadStaleOwned = parsed.rules.some(
      (rule) => rule.comment === this.#tag && rule.ownedPort !== undefined && rule.ownedPort !== port,
    );

    if (!ownedForPort) {
      let allowRun: FirewallCommandResult;
      try {
        allowRun = await this.#runCommand(ufwBin, ["allow", `${port}/tcp`, "comment", this.#tag], this.#timeoutMs);
      } catch (error) {
        return {
          state: "error",
          backend: "ufw",
          port,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (allowRun.exitCode !== 0) {
        return {
          state: "error",
          backend: "ufw",
          port,
          error: summarizeCommandError(allowRun, `ufw allow ${port}/tcp failed`),
        };
      }
      this.#onLog?.(`[PublicFirewall] Opened ${port}/tcp via ufw`);
    }

    if (hadStaleOwned) {
      let refreshRun: FirewallCommandResult;
      try {
        refreshRun = await this.#runCommand(ufwBin, ["status", "numbered"], this.#timeoutMs);
      } catch (error) {
        return {
          state: "error",
          backend: "ufw",
          port,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (refreshRun.exitCode !== 0) {
        return {
          state: "error",
          backend: "ufw",
          port,
          error: summarizeCommandError(refreshRun, "ufw status refresh failed"),
        };
      }
      const refreshed = parseUfwNumberedStatus(refreshRun.stdout);
      if (refreshed?.active) {
        const stale = refreshed.rules.filter(
          (rule) => rule.comment === this.#tag && rule.ownedPort !== undefined && rule.ownedPort !== port,
        );
        const delError = await this.#deleteUfwRules(ufwBin, stale);
        if (delError) return { state: "error", backend: "ufw", port, error: delError };
      }
    }

    return { state: "managed", backend: "ufw", port };
  }

  async #deleteUfwRules(ufwBin: string, rules: readonly ParsedUfwRule[]): Promise<string | undefined> {
    if (!rules.length) return undefined;
    const descending = [...rules].sort((a, b) => b.index - a.index);
    const closedPorts = new Set<number>();
    for (const rule of descending) {
      let delRun: FirewallCommandResult;
      try {
        delRun = await this.#runCommand(ufwBin, ["--force", "delete", String(rule.index)], this.#timeoutMs);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      if (delRun.exitCode !== 0) {
        return summarizeCommandError(delRun, `ufw delete ${rule.index} failed`);
      }
      if (rule.ownedPort !== undefined) closedPorts.add(rule.ownedPort);
    }
    if (closedPorts.size) {
      this.#onLog?.(`[PublicFirewall] Closed ${[...closedPorts].map((p) => `${p}/tcp`).join(", ")} via ufw`);
    }
    return undefined;
  }

  #loadFirewalldState(): void {
    if (this.#firewalldLoaded) return;
    this.#firewalldLoaded = true;
    if (!this.#stateFile) return;
    try {
      if (!this.#existsSync(this.#stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.#stateFile, "utf8")) as { backend?: unknown; ports?: unknown };
      if (raw?.backend === "firewalld" && Array.isArray(raw.ports)) {
        for (const item of raw.ports) {
          if (typeof item === "number" && validPort(item)) this.#firewalldOwned.add(item);
        }
      }
    } catch {
      // Ignore unreadable or corrupt cache files.
    }
  }

  #saveFirewalldState(): void {
    if (!this.#stateFile) return;
    try {
      if (!this.#firewalldOwned.size) {
        fs.rmSync(this.#stateFile, { force: true });
        return;
      }
      const dir = path.dirname(this.#stateFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.#stateFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, backend: "firewalld", ports: [...this.#firewalldOwned].sort((a, b) => a - b) }),
        { mode: 0o600 },
      );
      fs.renameSync(tmp, this.#stateFile);
    } catch (error) {
      this.#onLog?.(`[PublicFirewall] Could not persist firewalld state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #tryFirewalld(firewalldBin: string, port: number | null): Promise<PublicFirewallStatus | undefined> {
    let stateRun: FirewallCommandResult;
    try {
      stateRun = await this.#runCommand(firewalldBin, ["--state"], this.#timeoutMs);
    } catch (error) {
      return {
        state: "error",
        backend: "firewalld",
        ...(port !== null ? { port } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (stateRun.exitCode !== 0 || stateRun.stdout.trim() !== "running") return undefined;

    this.#loadFirewalldState();

    const removeStale = async (keepPort: number | null): Promise<string | undefined> => {
      const toRemove = [...this.#firewalldOwned].filter((owned) => owned !== keepPort);
      try {
        for (const oldPort of toRemove) {
          let permRun: FirewallCommandResult;
          try {
            permRun = await this.#runCommand(firewalldBin, ["--permanent", `--query-port=${oldPort}/tcp`], this.#timeoutMs);
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
          if (permRun.exitCode === 0) {
            // User permanently enabled this port outside Kulo; stop managing it without closing it.
            this.#firewalldOwned.delete(oldPort);
            continue;
          }
          let removeRun: FirewallCommandResult;
          try {
            removeRun = await this.#runCommand(firewalldBin, [`--remove-port=${oldPort}/tcp`], this.#timeoutMs);
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
          const alreadyGone = removeRun.exitCode === 11 || /NOT_ENABLED/iu.test(removeRun.stderr);
          if (removeRun.exitCode !== 0 && !alreadyGone) {
            return summarizeCommandError(removeRun, `firewall-cmd remove ${oldPort}/tcp failed`);
          }
          this.#firewalldOwned.delete(oldPort);
          this.#onLog?.(`[PublicFirewall] Closed ${oldPort}/tcp via firewalld`);
        }
        return undefined;
      } finally {
        this.#saveFirewalldState();
      }
    };

    if (port === null) {
      const removeError = await removeStale(null);
      if (removeError) return { state: "error", backend: "firewalld", error: removeError };
      return { state: "noop", backend: "firewalld" };
    }

    let queryRun: FirewallCommandResult;
    try {
      queryRun = await this.#runCommand(firewalldBin, [`--query-port=${port}/tcp`], this.#timeoutMs);
    } catch (error) {
      return {
        state: "error",
        backend: "firewalld",
        port,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (queryRun.exitCode !== 0 && queryRun.exitCode !== 1) {
      return {
        state: "error",
        backend: "firewalld",
        port,
        error: summarizeCommandError(queryRun, `firewall-cmd query ${port}/tcp failed`),
      };
    }

    if (queryRun.exitCode === 0) {
      const owned = this.#firewalldOwned.has(port);
      const removeError = await removeStale(owned ? port : null);
      if (removeError) return { state: "error", backend: "firewalld", port, error: removeError };
      return { state: owned ? "managed" : "preexisting", backend: "firewalld", port };
    }

    let addRun: FirewallCommandResult;
    try {
      addRun = await this.#runCommand(firewalldBin, [`--add-port=${port}/tcp`], this.#timeoutMs);
    } catch (error) {
      return {
        state: "error",
        backend: "firewalld",
        port,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (addRun.exitCode !== 0) {
      return {
        state: "error",
        backend: "firewalld",
        port,
        error: summarizeCommandError(addRun, `firewall-cmd add ${port}/tcp failed`),
      };
    }
    this.#firewalldOwned.add(port);
    this.#saveFirewalldState();
    this.#onLog?.(`[PublicFirewall] Opened ${port}/tcp via firewalld`);

    const removeError = await removeStale(port);
    if (removeError) return { state: "error", backend: "firewalld", port, error: removeError };
    return { state: "managed", backend: "firewalld", port };
  }
}
