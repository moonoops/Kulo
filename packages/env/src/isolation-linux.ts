import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { WorkerNetworkPolicy, WorkerSandboxOptions } from "./isolation.js";
import { standaloneFunctionSource } from "./worker-supervisor.js";

const BWRAP_PATHS = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
const SYS_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];
const ETC_BINDS = ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group", "/etc/ssl", "/etc/ca-certificates"];
const RESTRICTED_IP_RE = /^(?:127\.|0\.|::1?$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|fe[89ab]|f[cd]|ff)/;
const bubblewrap = () => BWRAP_PATHS.find((c) => fs.existsSync(c));
const setenvArgs = (env: Record<string, string>) => Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]);
let isolationAvailable: boolean | undefined;

export function linuxSandboxAvailable(): boolean {
  if (isolationAvailable !== undefined) return isolationAvailable;
  const exe = bubblewrap();
  if (!exe || !["x64", "arm64"].includes(process.arch)) return (isolationAvailable = false);
  const res = spawnSync(
    exe, ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--ro-bind", "/", "/", "--seccomp", "0", "--", "/bin/true"],
    { input: buildLinuxSeccompFilter(process.arch), timeout: 5_000, stdio: ["pipe", "pipe", "pipe"] },
  );
  return (isolationAvailable = !res.error && res.status === 0);
}

// Keep a trusted process's project directories and network. Only the
// registered program and state mounts are read-only in its process tree.
export function linuxManagedCommand(command: readonly string[], roots: readonly string[]): readonly string[] {
  const exe = bubblewrap();
  if (!exe) throw new Error("Linux managed execution requires bubblewrap");
  return [
    exe, "--unshare-user", "--unshare-pid", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
    ...roots.filter(p => fs.existsSync(p)).flatMap(p => ["--ro-bind", p, p]),
    "--", ...command,
  ];
}

/** The filter is installed after bubblewrap has created its namespaces. */
export function buildLinuxSeccompFilter(architecture: string): Buffer {
  const arm = architecture === "arm64";
  if (!arm && architecture !== "x64") throw new Error("Linux Worker isolation supports x64 and arm64");
  const ins: Array<[number, number, number, number]> = [
    [0x20, 0, 0, 4], [0x15, 1, 0, arm ? 0xc00000b7 : 0xc000003e], [0x06, 0, 0, 0x80000000], [0x20, 0, 0, 0],
    ...(arm ? [] : [[0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x00050001]] as Array<[number, number, number, number]>),
    // Returning ENOSYS lets libc use its ordinary clone fallback without permitting clone3 namespaces.
    [0x15, 0, 1, 435], [0x06, 0, 0, 0x00050026],
    [0x15, 0, 4, arm ? 220 : 56], [0x20, 0, 0, 16], [0x45, 0, 1, 0x7e020000], [0x06, 0, 0, 0x00050001],
    [0x06, 0, 0, 0x7fff0000], [0x20, 0, 0, 0],
  ];
  const denied = arm
    ? [117, 40, 39, 41, 97, 268, 280, 241, 270, 271, 219, 217, 218, 265]
    : [101, 165, 166, 155, 272, 308, 321, 298, 310, 311, 250, 248, 249, 304];
  for (const syscall of denied) ins.push([0x15, 0, 1, syscall], [0x06, 0, 0, 0x00050001]);
  ins.push([0x06, 0, 0, 0x7fff0000]);
  const filter = Buffer.alloc(ins.length * 8);
  ins.forEach(([code, jt, jf, k], i) => {
    filter.writeUInt16LE(code, i * 8);
    filter[i * 8 + 2] = jt;
    filter[i * 8 + 3] = jf;
    filter.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  return filter;
}

function createPrivatePlaceholders(controlDir: string): { privateDir: string; privateFile: string } {
  const privateDir = path.join(controlDir, "private-directory");
  const privateFile = path.join(controlDir, "private-file");
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o000 });
  fs.writeFileSync(privateFile, "", { mode: 0o000 });
  return { privateDir, privateFile };
}

export function buildLinuxSandboxArguments(
  options: WorkerSandboxOptions & { temporaryDir: string; executable: string; port: number; nodeExecutable?: string; controlDir?: string },
): string[] {
  const args = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run"];
  const mounted = new Set<string>();
  const bind = (source: string, target: string, readOnly: boolean) => {
    const parents: string[] = [];
    for (let cur = path.dirname(target); cur !== path.dirname(cur); cur = path.dirname(cur)) parents.unshift(cur);
    for (const p of parents) if (!mounted.has(p)) { args.push("--dir", p); mounted.add(p); }
    args.push(readOnly ? "--ro-bind" : "--bind", source, target);
    mounted.add(target);
  };
  for (const dir of [...SYS_DIRS, ...ETC_BINDS]) if (fs.existsSync(dir)) bind(dir, dir, true);
  bind(options.workspaceDir, options.workspaceDir, Boolean(options.readOnly));
  if (options.scratchDir) bind(options.scratchDir, options.scratchDir, false);
  bind(options.temporaryDir, options.temporaryDir, false);
  for (const dir of options.runtimePaths ?? []) bind(dir, dir, true);
  for (const exe of [options.executable, options.nodeExecutable ?? process.execPath]) {
    if (!SYS_DIRS.some((d) => exe.startsWith(`${d}/`)) && !exe.startsWith(`${options.workspaceDir}/`)) bind(exe, exe, true);
  }
  const visibleCanonical = (entries: readonly string[], roots: ReadonlyArray<string | undefined>) =>
    entries.flatMap((entry) => {
      if (!fs.existsSync(entry)) return [];
      const actual = fs.realpathSync(entry);
      return actual !== options.executable && roots.some((r) => Boolean(r) && (actual === r || actual.startsWith(`${r}/`))) ? [actual] : [];
    });
  for (const actual of visibleCanonical([...(options.protectedPaths ?? []), "/usr/local/etc", "/usr/local/var"], [options.workspaceDir, options.scratchDir, options.temporaryDir, ...SYS_DIRS])) {
    const isDir = fs.statSync(actual).isDirectory();
    if (options.controlDir) args.push("--ro-bind", path.join(options.controlDir, isDir ? "private-directory" : "private-file"), actual);
    else args.push(...(isDir ? ["--tmpfs", actual] : ["--ro-bind", "/dev/null", actual]));
  }
  for (const actual of visibleCanonical(options.writeDeniedPaths ?? [], [options.workspaceDir, options.scratchDir, options.temporaryDir])) {
    args.push("--ro-bind", actual, actual);
  }
  const offline = Boolean(options.network?.offline);
  if (!offline) args.push("--bind", path.join(options.temporaryDir, "network"), "/run/kulo-network");
  args.push("--chdir", options.workspaceDir, ...setenvArgs({
    PATH: "/usr/local/bin:/usr/bin:/bin", HOME: path.join(options.temporaryDir, "home"),
    KULO_HOST_HOME: os.homedir(), TMPDIR: path.join(options.temporaryDir, "tmp"), LANG: "C.UTF-8", PORT: String(options.port),
    ...(offline ? {} : {
      HTTP_PROXY: "http://127.0.0.1:3128", HTTPS_PROXY: "http://127.0.0.1:3128",
      http_proxy: "http://127.0.0.1:3128", https_proxy: "http://127.0.0.1:3128",
      NO_PROXY: "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1",
    }),
  }), "--seccomp", "3");
  return args;
}

function normalizeLinuxProxyAddress(value: string): string {
  let s = value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!s.includes(":")) return s;
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.includes(".", lastColon)) {
    const v4 = s.slice(lastColon + 1).split(".");
    if (v4.length === 4 && v4.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
      const hi = ((Number(v4[0]) << 8) | Number(v4[1])).toString(16);
      const lo = ((Number(v4[2]) << 8) | Number(v4[3])).toString(16);
      s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }
  const halves = s.split("::");
  if (halves.length <= 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
    const parts = halves.length === 2 ? [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right] : left;
    if (missing >= 0 && parts.length === 8 && parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const g = parts.map((p) => Number.parseInt(p, 16));
      const toV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
      const z5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
      if (z5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return g[7] === 0 ? "::" : "::1";
      if (z5 && (g[5] === 0xffff || g[5] === 0)) return toV4(g[6]!, g[7]!);
      if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return toV4(g[6]!, g[7]!);
      if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return toV4(g[6]!, g[7]!);
      if (g[0] === 0x2002) return toV4(g[1]!, g[2]!);
      return g.map((x) => x.toString(16).padStart(4, "0")).join(":");
    }
  }
  return s.replace(/^::ffff:/, "");
}

export function isRestrictedLinuxProxyAddress(value: string, hostAddresses: ReadonlySet<string> = new Set()): boolean {
  const address = normalizeLinuxProxyAddress(value);
  if (hostAddresses.has(address) || RESTRICTED_IP_RE.test(address)) return true;
  for (const h of hostAddresses) if (normalizeLinuxProxyAddress(h) === address) return true;
  return false;
}

async function linuxInside(): Promise<void> {
  const net = await import("node:net"), cp = await import("node:child_process");
  const [configuration, ...args] = process.argv.slice(1);
  const config = JSON.parse(configuration!) as { executable: string; port: number; offline?: boolean };
  const listen = (connect: () => import("node:net").Socket, target: string | { host: string; port: number }) =>
    new Promise<void>((res, rej) => {
      const srv = net.createServer((c) => {
        const up = connect();
        c.on("error", () => up.destroy()); up.on("error", () => c.destroy());
        c.pipe(up).pipe(c);
      });
      srv.once("error", rej);
      if (typeof target === "string") srv.listen(target, res); else srv.listen(target.port, target.host, res);
    });
  if (!config.offline) {
    await Promise.all([
      listen(() => net.createConnection("/run/kulo-network/proxy.sock"), { host: "127.0.0.1", port: 3128 }),
      listen(() => net.createConnection({ host: "127.0.0.1", port: config.port }), "/run/kulo-network/development.sock"),
    ]);
  }
  const child = cp.spawn(config.executable, args, { stdio: "inherit", env: process.env });
  child.once("error", () => process.exit(1));
  child.once("exit", (code) => process.exit(code ?? 1));
}

async function linuxOutside(): Promise<void> {
  const fs = await import("node:fs"), http = await import("node:http"), net = await import("node:net");
  const os = await import("node:os"), dns = await import("node:dns/promises"), cp = await import("node:child_process");
  const [configuration, ...args] = process.argv.slice(1);
  const config = JSON.parse(configuration!) as {
    bwrap: string; args: string[]; inside: string; insideConfig: string; node: string;
    proxySocket: string; developmentSocket: string; seccomp: string; port: number;
    allowedPorts: number[]; offline?: boolean;
  };
  let proxy: import("node:http").Server | undefined, dev: import("node:net").Server | undefined;
  if (!config.offline) {
    const norm = (v: string) => {
      let s = v.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
      if (!s.includes(":")) return s;
      const lc = s.lastIndexOf(":");
      if (lc >= 0 && s.includes(".", lc)) {
        const v4 = s.slice(lc + 1).split(".");
        if (v4.length === 4 && v4.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
          s = `${s.slice(0, lc + 1)}${((Number(v4[0]) << 8) | Number(v4[1])).toString(16)}:${((Number(v4[2]) << 8) | Number(v4[3])).toString(16)}`;
        }
      }
      const halves = s.split("::");
      if (halves.length <= 2) {
        const left = halves[0] ? halves[0].split(":") : [];
        const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
        const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
        const parts = halves.length === 2 ? [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right] : left;
        if (missing >= 0 && parts.length === 8 && parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
          const g = parts.map((p) => Number.parseInt(p, 16));
          const toV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
          const z5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
          if (z5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return g[7] === 0 ? "::" : "::1";
          if (z5 && (g[5] === 0xffff || g[5] === 0)) return toV4(g[6]!, g[7]!);
          if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return toV4(g[6]!, g[7]!);
          if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return toV4(g[6]!, g[7]!);
          if (g[0] === 0x2002) return toV4(g[1]!, g[2]!);
          return g.map((x) => x.toString(16).padStart(4, "0")).join(":");
        }
      }
      return s.replace(/^::ffff:/, "");
    };
    const hostAddrs = new Set(Object.values(os.networkInterfaces()).flatMap((l) => (l ?? []).map((a) => norm(a.address))));
    const hostRe = /^(?:127\.|0\.|::1?$|169\.254\.|fe[89ab])/;
    const lanRe = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd]|ff)/;
    const resolveDest = async (hostname: string, port: number) => {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid proxy destination");
      const addrs = await dns.lookup(hostname, { all: true });
      if (!addrs.length) throw new Error("Proxy destination did not resolve");
      if (addrs.some((a) => lanRe.test(norm(a.address)))) throw new Error("Private network destination is not authorized");
      if (addrs.some((a) => { const n = norm(a.address); return hostAddrs.has(n) || hostRe.test(n); }) && !config.allowedPorts.includes(port)) {
        throw new Error("Host network destination is not authorized");
      }
      return addrs[0]!;
    };
    proxy = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url!);
        if (url.protocol !== "http:") throw new Error("Use CONNECT for TLS destinations");
        const port = Number(url.port || 80), addr = await resolveDest(url.hostname, port);
        const headers: import("node:http").OutgoingHttpHeaders = { ...req.headers, host: url.host };
        delete headers["proxy-authorization"]; delete headers["proxy-connection"];
        const up = http.request(
          { hostname: addr.address, family: addr.family, port, path: `${url.pathname}${url.search}`, method: req.method, headers },
          (inc) => { res.writeHead(inc.statusCode ?? 502, inc.headers); inc.pipe(res); },
        );
        up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(up);
      } catch { res.writeHead(403); res.end("Network destination is not authorized"); }
    });
    proxy.on("connect", async (req, client, head) => {
      try {
        const url = new URL(`http://${req.url}`), port = Number(url.port || 443);
        const addr = await resolveDest(url.hostname.replace(/^\[|\]$/g, ""), port);
        const up = net.createConnection({ host: addr.address, family: addr.family, port });
        up.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) up.write(head);
          client.pipe(up).pipe(client);
        });
        up.on("error", () => client.destroy());
        client.on("error", () => up.destroy());
      } catch { client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
    });
    dev = net.createServer((client) => {
      const up = net.createConnection(config.developmentSocket);
      up.on("error", () => client.destroy()); client.on("error", () => up.destroy());
      client.pipe(up).pipe(client);
    });
    await Promise.all([
      new Promise<void>((res, rej) => { proxy!.once("error", rej); proxy!.listen(config.proxySocket, res); }),
      new Promise<void>((res, rej) => { dev!.once("error", rej); dev!.listen(config.port, "127.0.0.1", res); }),
    ]);
    fs.chmodSync(config.proxySocket, 0o600);
  }
  const child = cp.spawn(
    config.bwrap,
    [...config.args, config.node, "--input-type=module", "-e", config.inside, config.insideConfig, ...args],
    { stdio: ["pipe", "pipe", "pipe", "pipe"], detached: true, env: { PATH: "/usr/bin:/bin" } },
  );
  (child.stdio[3] as import("node:stream").Writable).end(Buffer.from(config.seccomp, "base64"));
  process.stdin.pipe(child.stdin!);
  child.stdout!.pipe(process.stdout);
  child.stderr!.pipe(process.stderr);
  const killGroup = (sig: NodeJS.Signals) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, sig); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
  };
  const stop = () => {
    killGroup("SIGTERM");
    proxy?.close();
    dev?.close();
    setTimeout(() => killGroup("SIGKILL"), 300).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdin.once("end", stop);
  child.once("error", () => { stop(); process.exit(1); });
  child.once("close", (code) => { stop(); process.exit(code ?? 1); });
}

export function createLinuxSandboxCommand(
  options: WorkerSandboxOptions & { temporaryDir: string; controlDir: string; executable: string; protectedPaths: readonly string[]; port: number; network?: WorkerNetworkPolicy },
): readonly string[] {
  const executable = bubblewrap();
  if (!executable) throw new Error("Linux Worker isolation requires bubblewrap; unrestricted host execution is disabled");
  const offline = Boolean(options.network?.offline);
  const networkDir = path.join(options.temporaryDir, "network");
  if (!offline) fs.mkdirSync(networkDir, { mode: 0o700 });
  createPrivatePlaceholders(options.controlDir);
  const config = {
    bwrap: executable, args: buildLinuxSandboxArguments(options), inside: standaloneFunctionSource(linuxInside),
    insideConfig: JSON.stringify({ executable: options.executable, port: options.port, offline }), node: process.execPath,
    proxySocket: path.join(networkDir, "proxy.sock"), developmentSocket: path.join(networkDir, "development.sock"),
    seccomp: buildLinuxSeccompFilter(process.arch).toString("base64"), port: options.port,
    allowedPorts: [...new Set([options.port, ...(options.network?.localConnectPorts ?? [])])], offline,
  };
  return [process.execPath, "--input-type=module", "-e", standaloneFunctionSource(linuxOutside), JSON.stringify(config)];
}

/** Credential-isolated Linux bwrap invocation for host maintenance commands. */
export function createLinuxHostMaintenanceCommand(options: {
  cwd: string; controlDir: string; protectedPaths: readonly string[]; pathEnv: string; proxyEnv: readonly string[]; command: string;
}): readonly string[] {
  const executable = bubblewrap();
  if (!executable) throw new Error("Linux host maintenance requires bubblewrap; unrestricted host execution is disabled");
  const { privateDir, privateFile } = createPrivatePlaceholders(options.controlDir);
  const args = ["--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv", "--dev-bind", "/", "/", "--proc", "/proc", "--dev", "/dev"];
  for (const entry of options.protectedPaths) {
    if (!fs.existsSync(entry)) continue;
    try {
      const actual = fs.realpathSync(entry);
      if (actual !== "/") args.push("--ro-bind", fs.statSync(actual).isDirectory() ? privateDir : privateFile, actual);
    } catch { /* ignore vanished path */ }
  }
  const homeDir = os.homedir();
  const proxyEntries = Object.fromEntries(options.proxyEnv.flatMap((p) => {
    const eq = p.indexOf("=");
    return eq > 0 ? [[p.slice(0, eq), p.slice(eq + 1)]] : [];
  }));
  args.push("--chdir", options.cwd, ...setenvArgs({
    PATH: options.pathEnv, HOME: homeDir, KULO_HOST_HOME: homeDir,
    TMPDIR: os.tmpdir(), LANG: "C.UTF-8", SHELL: "/bin/bash", ...proxyEntries,
  }));
  return [executable, ...args, "--", "/bin/bash", "-lc", options.command];
}
