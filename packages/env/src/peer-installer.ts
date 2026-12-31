export const PEER_RUNTIME_DEPS = [
  "undici@8.14.1", "@anthropic-ai/claude-agent-sdk@0.3.358", "@earendil-works/pi-env@1.12.0",
  "ws@8.23.4", "agent-browser@0.45.1", "agent-desktop@1.4.1", "opusscript@0.1.1",
] as const;

export const INSTALL_STAGE_MARKER = "KULO-INSTALL-STAGE:";

const ver = (p: string) => PEER_RUNTIME_DEPS.find((s) => s.startsWith(`${p}@`))!.slice(p.length + 1);
const SDK_V = ver("@anthropic-ai/claude-agent-sdk"), BR_V = ver("agent-browser");
const OPTIONAL_DEPS: Record<string, readonly string[]> = Object.fromEntries(
  ["x64", "arm64"].flatMap((a): Array<[string, readonly string[]]> => {
    const d = (s: string, b?: string) => [`@anthropic-ai/claude-agent-sdk-${s}@${SDK_V}`, ...(b ? [`@agent-browser/cli-${b}@${BR_V}`] : [])];
    return [[`linux-${a}-glibc`, d(`linux-${a}`, `linux-${a}-gnu`)], [`linux-${a}-musl`, d(`linux-${a}`, `linux-${a}-musl`)],
      [`darwin-${a}`, d(`darwin-${a}`, `darwin-${a}`)], [`win32-${a}`, d(`win32-${a}`, a === "x64" ? "win32-x64-msvc" : undefined)]];
  }),
);

export interface PeerInstallerRenderOptions {
  deps?: readonly string[]; optionalPlatformDeps?: Record<string, readonly string[]>;
  registries?: readonly [string, string]; attemptTimeoutsMs?: readonly [number, number];
  probePath?: string; probeMinBytes?: number; probeTimeoutMs?: number;
}

function buildDepsScript(o: PeerInstallerRenderOptions = {}) {
  const cfg = {
    deps: [...(o.deps ?? PEER_RUNTIME_DEPS)], opt: o.optionalPlatformDeps ?? OPTIONAL_DEPS,
    regs: [...(o.registries ?? ["https://registry.npmjs.org", "https://registry.npmmirror.com"])],
    ms: [...(o.attemptTimeoutsMs ?? [120_000, 150_000])],
    probe: o.probePath ?? "undici/-/undici-8.14.1.tgz", minB: o.probeMinBytes ?? 100_000, probeMs: o.probeTimeoutMs ?? 6_000,
  };
  return `const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), cp = require("node:child_process");
const C = ${JSON.stringify(cfg)}, dir = process.argv[1];
if (!dir) process.exit(1);
const win = process.platform === "win32", j = (...p) => path.join(dir, ...p);
const lock = j(".install.lock"), mark = j(".kulo-deps.json"), run = (fn) => { try { return fn(); } catch {} };
const rj = (p) => run(() => JSON.parse(fs.readFileSync(p, "utf8"))) ?? null;
let held = false, cancel = false, child = null, kt = null;
const plat = process.platform !== "linux" ? process.platform + "-" + process.arch
  : "linux-" + process.arch + "-" + ((run(() => Boolean(process.report?.getReport?.()?.header?.glibcVersionRuntime)) ?? true) ? "glibc" : "musl");
const specs = [...C.deps, ...(C.opt[plat] || [])];
const ok = () => specs.every((s) => {
  const i = s.lastIndexOf("@");
  return rj(j("node_modules", ...(i > 0 ? s.slice(0, i) : s).split("/"), "package.json"))?.version === (i > 0 ? s.slice(i + 1) : "");
});
const markOk = () => { const d = rj(mark); return d?.platform === plat && JSON.stringify(d.deps) === JSON.stringify(specs); };
const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
const release = () => { if (held) { held = false; if (rj(lock)?.pid === process.pid) run(() => fs.unlinkSync(lock)); } };
const quit = () => { release(); process.exit(143); };
async function acquire() {
  for (const end = Date.now() + 15_000; ;) {
    if (cancel) throw new Error("Install cancelled.");
    try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 }); held = true; return; }
    catch (e) {
      if (e?.code !== "EEXIST") throw e;
      const cur = rj(lock), age = typeof cur?.at === "number" ? Date.now() - cur.at : Infinity;
      if (!(alive(cur?.pid) && age >= 0 && age < 600_000)) { run(() => fs.unlinkSync(lock)); continue; }
      if (Date.now() >= end) throw new Error("Install already running.");
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
function clean() {
  run(() => fs.unlinkSync(j("package-lock.json")));
  const sweep = (d, root) => {
    for (const e of run(() => fs.readdirSync(d, { withFileTypes: true })) || []) {
      const f = path.join(d, e.name);
      if (root && e.name[0] === "@" && e.isDirectory()) sweep(f, false);
      else if (e.name[0] === "." && e.name.includes("-") && (!root || (e.name !== ".bin" && e.name !== ".package-lock.json"))) run(() => fs.rmSync(f, { recursive: true, force: true }));
    }
  };
  sweep(j("node_modules"), true);
}
const norm = (v) => { const t = typeof v === "string" ? v.trim().replace(/^[\\x22\\x27]|[\\x22\\x27]$/g, "").replace(/\\/+$/, "") : ""; return /^https?:\\/\\//i.test(t) ? t : ""; };
function customReg() {
  const k = Object.keys(process.env).find((x) => x.toLowerCase() === "npm_config_registry");
  const env = norm(process.env.KULO_NPM_REGISTRY) || (k ? norm(process.env[k]) : "");
  if (env) return env;
  for (const rc of [j(".npmrc"), path.join(os.homedir(), ".npmrc")]) {
    const v = norm(run(() => fs.readFileSync(rc, "utf8").match(/^\\s*registry\\s*=\\s*([^\\s#]+)/m)?.[1]));
    if (v) return v;
  }
  return "";
}
async function probeRegs(cands) {
  if (cands.length < 2 || !C.probe) return null;
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), C.probeMs).unref();
  try {
    return await Promise.any(cands.map(async (reg) => {
      const res = await fetch(reg + "/" + C.probe.replace(/^\\/+/, ""), { redirect: "follow", signal: ac.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const b = Buffer.from(await res.arrayBuffer());
      if (b.byteLength < C.minB || b[0] !== 0x1f || b[1] !== 0x8b) throw new Error("Bad probe");
      ac.abort(); return reg;
    }));
  } catch { return null; } finally { clearTimeout(t); ac.abort(); }
}
function killTree(c) {
  if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return;
  if (win) {
    const r = process.env.SystemRoot || process.env.windir;
    cp.spawn(r ? path.join(r, "System32", "taskkill.exe") : "taskkill.exe", ["/pid", String(c.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => run(() => c.kill()));
    return;
  }
  const sig = (s) => { try { process.kill(-c.pid, s); } catch { run(() => c.kill(s)); } };
  sig("SIGTERM"); kt = setTimeout(() => sig("SIGKILL"), 400).unref();
}
const NPM_FLAGS = "install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock --no-prefer-offline --fetch-retries=1 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=10000 --fetch-timeout=20000".split(" ");
function npmErrDetail(txt) {
  const lines = txt.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  const errs = lines
    .filter((l) => /^npm (?:error|ERR!)\\b/i.test(l))
    .map((l) => l.replace(/^npm (?:error|ERR!)\\s*/i, "").trim())
    .filter((l) => l && !/^(?:errno\\b|A complete log of this run\\b|notarget (?:In most cases|a package version)\\b|For a full report\\b)/i.test(l));
  return (errs.length ? errs.slice(0, 3).join("; ") : lines.at(-1) || "").slice(0, 240);
}
function runNpm(reg, ms, online) {
  return new Promise((resolve) => {
    const args = [...NPM_FLAGS, ...(online ? ["--prefer-online"] : []), "--prefix", dir, ...(reg ? ["--registry=" + reg] : []), ...C.deps];
    const cli = path.join(path.dirname(process.execPath), ...(win ? ["node_modules"] : ["..", "lib", "node_modules"]), "npm", "bin", "npm-cli.js");
    const q = (a) => /[\\s\\x22&|<>^()%]/.test(a) ? "\\"" + a.replace(/\\x22/g, "\\"\\"") + "\\"" : a;
    const sp = fs.existsSync(cli) ? [process.execPath, [cli, ...args], {}]
      : win ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "\\"npm.cmd " + args.map(q).join(" ") + "\\""], { windowsVerbatimArguments: true }] : ["npm", args, {}];
    const c = cp.spawn(sp[0], sp[1], { stdio: ["ignore", "pipe", "pipe"], detached: !win, windowsHide: true, ...sp[2] });
    child = c; let to = false, done = false, log = "";
    const out = (b) => { process.stderr.write(b); log = (log + b.toString("utf8")).slice(-8192); };
    c.stdout.on("data", out); c.stderr.on("data", out);
    const t = setTimeout(() => { to = true; killTree(c); }, ms).unref();
    const fin = (code) => {
      if (done) return; done = true; clearTimeout(t); clearTimeout(kt); kt = null;
      if (child === c) child = null;
      const okCode = !to && !cancel && code === 0;
      resolve({ ok: okCode, to, code, etarget: !okCode && !to && !cancel && /\\b(?:ETARGET|notarget)\\b/i.test(log), detail: okCode ? "" : npmErrDetail(log) });
    };
    c.once("error", (e) => { if (!log && e?.message) log = e.message; fin(1); }).once("close", (code) => fin(code ?? 1));
    if (cancel) killTree(c);
  });
}
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => {
  if (cancel) return; cancel = true;
  if (!child) return quit();
  const c = child; killTree(c);
  const t = setTimeout(quit, 600).unref();
  c.once("close", () => { clearTimeout(t); quit(); });
});
(async () => {
  const ready = () => markOk() && ok();
  if (ready()) return;
  await acquire();
  try {
    if (ready()) return;
    const base = C.regs.map(norm).filter(Boolean), pref = customReg() || (await probeRegs(base));
    const plan = pref ? [pref, ...base.filter((r) => r !== pref)] : [undefined, base[1] || base[0]].filter((v, i, a) => i === 0 || v !== a[0]);
    let reason = "npm install failed.";
    for (let i = 0; i < plan.length; i++) {
      if (cancel) quit(); clean();
      const ms = C.ms[Math.min(i, C.ms.length - 1)] || 150_000, t0 = Date.now();
      let r = await runNpm(plan[i], ms, false);
      if (!cancel && !r.ok && !r.to && r.etarget) { clean(); r = await runNpm(plan[i], Math.max(15_000, ms - (Date.now() - t0)), true); }
      if (cancel) quit();
      if (r.ok && ok()) {
        const tmp = mark + "." + process.pid + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ platform: plat, deps: specs, updatedAt: Date.now() }), { mode: 0o600 });
        fs.renameSync(tmp, mark); return;
      }
      reason = r.to ? "npm timeout " + Math.round(ms / 1000) + "s" : r.ok ? "missing platform deps" : "npm exit " + r.code + (r.detail ? ": " + r.detail : "");
    }
    throw new Error(reason);
  } finally { release(); }
})().catch((e) => { console.error(e?.message || String(e)); process.exitCode = 1; });`;
}

export function buildPeerDepsScript(options?: PeerInstallerRenderOptions): string {
  return buildDepsScript(options);
}

export function renderPeerInstaller(platform: "posix" | "powershell", options?: PeerInstallerRenderOptions): string {
  const depsJs = buildDepsScript(options), nodeReq = "Kulo requires Node.js 22.24 or newer.";
  const nodeCheck = `const [a,b]=process.versions.node.split('.').map(Number);if(a<22||(a===22&&b<24))process.exit(1)`;
  if (platform === "powershell") {
    return [
      "param([Parameter(Mandatory=$true)][string]$HubUrl,[string]$InviteToken=$env:KULO_PEER_INVITE)",
      "if (-not $InviteToken) { throw 'Missing invitation' }", "$ErrorActionPreference='Stop'",
      `function st([string]$s) { if ($env:KULO_INSTALL_PROGRESS -eq '1') { Write-Output ('${INSTALL_STAGE_MARKER}'+$s) } }`,
      `& node -e "${nodeCheck}"`, `if ($LASTEXITCODE -ne 0) { throw '${nodeReq}' }`,
      "$R=Join-Path $HOME '.kulo/runtime'; $P=Join-Path $R 'peer.mjs'", "New-Item -ItemType Directory -Force $R | Out-Null",
      "st 'downloading-peer'",
      "Invoke-WebRequest -MaximumRedirection 0 -Uri ($HubUrl.TrimEnd('/')+'/connect/peer.mjs') -OutFile ($P+'.download')",
      "Move-Item -Force ($P+'.download') $P", "st 'installing-deps'", "$D=@'", depsJs, "'@",
      "& node -e $D $R", "if ($LASTEXITCODE -ne 0) { throw 'Kulo runtime dependency installation failed.' }",
      "st 'pairing'", "$env:KULO_PEER_INVITE=$InviteToken",
      "& node $P install --hub $HubUrl", "if ($LASTEXITCODE -ne 0) { throw 'Kulo device pairing failed.' }", "",
    ].join("\n");
  }
  return [
    "#!/bin/sh", "set -eu", "umask 077", "KULO_PEER_HUB_URL=${1:?Missing Hub URL}",
    'while [ "${KULO_PEER_HUB_URL%/}" != "$KULO_PEER_HUB_URL" ]; do KULO_PEER_HUB_URL=${KULO_PEER_HUB_URL%/}; done',
    "KULO_PEER_INVITE=${2:-${KULO_PEER_INVITE:?Missing invitation}}", "export KULO_PEER_INVITE",
    `st() { [ "\${KULO_INSTALL_PROGRESS:-}" = "1" ] && printf '${INSTALL_STAGE_MARKER}%s\\n' "$1" || true; }`,
    `command -v node >/dev/null 2>&1 && node -e "${nodeCheck}" || { echo '${nodeReq}' >&2; exit 1; }`,
    'R="$HOME/.kulo/runtime"; P="$R/peer.mjs"; mkdir -p "$R"; chmod 700 "$HOME/.kulo" "$R"',
    'st downloading-peer; U="$KULO_PEER_HUB_URL/connect/peer.mjs"',
    'if command -v curl >/dev/null 2>&1; then curl -fsS --connect-timeout 15 --max-time 60 "$U" -o "$P.download"',
    `else node -e "fetch(process.argv[1],{redirect:'error',signal:AbortSignal.timeout(30000)}).then(async r=>{if(!r.ok)throw new Error('HTTP '+r.status);require('node:fs').writeFileSync(process.argv[2],await r.text())}).catch(e=>{console.error(e.message);process.exit(1)})" "$U" "$P.download"; fi`,
    'mv "$P.download" "$P"; st installing-deps',
    "D=$(cat <<'KULO_DEPS_EOF'", depsJs, "KULO_DEPS_EOF", ")",
    'node -e "$D" "$R"; st pairing; node "$P" install --hub "$KULO_PEER_HUB_URL"', "",
  ].join("\n");
}
