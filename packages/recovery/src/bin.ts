#!/usr/bin/env node
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { restoreMacApplication } from "./mac-rescue.js";
import { RecoveryManager } from "./manager.js";
import { inspectRuntime } from "./runtime-inspection.js";
import {
  fail, HASH_RE, isPlainFile, isStr, readJson, recoverCustomizationExecutions,
  RecoveryError, redact, sha256, withReadFd,
} from "./manifest.js";

const runExec = promisify(execFile), BIN = "macos-worker-cleanup";
const HELP = "kulo-rescue <inspect|versions|rollback|export|gc|safe-mode|cleanup|restore-app> --data-dir <dir> [--json]\nrestore-app --backup <path> [--apply]\n";
const META_KEYS = new Set(["formatVersion", "file", "sha256"]), SCOPE_RE = /^[a-z0-9.-]{24,160}$/;
const STR_OPTS = ["data-dir", "release", "output", "shell-version", "backup"] as const;
const CLI_OPTS = {
  help: { type: "boolean" as const, short: "h" }, json: { type: "boolean" as const }, apply: { type: "boolean" as const },
  ...Object.fromEntries(STR_OPTS.map((k) => [k, { type: "string" as const }])),
};

function bundledCleanup(): (scope: { marker: string; negative: string }) => Promise<void> {
  if (process.platform !== "darwin") fail("cleanup_runtime_unavailable", "无独立清理组件。");
  const dir = dirname(fileURLToPath(import.meta.url));
  const metaFile = join(dir, "kulo-cleanup-runtime.json"), bin = join(dir, BIN);
  if (!fs.existsSync(metaFile) || !fs.existsSync(bin)) fail("cleanup_runtime_unavailable", "缺少清理组件。");
  function invalid(msg = "清理清单无效。"): never { fail("cleanup_runtime_invalid", msg); }
  let raw: unknown;
  try { raw = readJson(metaFile, 4096); } catch { invalid(); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  const meta = raw as Record<string, unknown>;
  if (Object.keys(meta).some((k) => !META_KEYS.has(k)) || meta.formatVersion !== 1 || meta.file !== BIN || !isStr(meta.sha256, HASH_RE)) invalid();
  const st = fs.lstatSync(bin);
  if (!isPlainFile(st) || st.size <= 0 || st.size > 4 * 1024 * 1024 || !(st.mode & 0o111)) invalid("清理组件无效。");
  withReadFd(bin, (fd, op) => {
    if (!op.isFile() || op.ino !== st.ino || op.dev !== st.dev || op.size !== st.size || sha256(fs.readFileSync(fd)) !== meta.sha256) invalid("摘要不一致。");
  });
  return async ({ marker, negative }) => {
    if (!SCOPE_RE.test(marker) || !SCOPE_RE.test(negative) || marker === negative) fail("invalid_cleanup_scope", "清理范围无效。");
    try {
      await runExec(bin, ["--cleanup", marker, negative], {
        cwd: dir, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8", timeout: 10_000, maxBuffer: 4096, windowsHide: true,
      });
    } catch { fail("customization_cleanup_failed", "清理失败。"); }
  };
}

export async function runRecoveryCli(args: readonly string[]): Promise<{ exitCode: number; output: string }> {
  try {
    let parsed: ReturnType<typeof parseArgs>;
    try { parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: CLI_OPTS }); }
    catch { return fail("invalid_arguments", "参数无效。"); }
    const v = parsed.values;
    if (v.help) return { exitCode: 0, output: HELP };
    const [dataDirOpt, releaseOpt, outputOpt, shellVer, backupOpt] = STR_OPTS.map((k) => {
      const val = v[k];
      if (typeof val === "string" && (!val || val.startsWith("--"))) fail("invalid_arguments", "参数不完整。");
      return typeof val === "string" ? val : undefined;
    });
    const cmd = parsed.positionals[0] ?? "inspect";
    if (cmd === "help" && parsed.positionals.length <= 1) return { exitCode: 0, output: HELP };
    if (parsed.positionals.length > 1) fail("invalid_arguments", "命令无效。");
    const dataDir = dataDirOpt ?? process.env.KULO_DESKTOP_DATA_DIR;
    if (!dataDir) fail("missing_data_directory", "请指定数据目录。");
    const init = await new RecoveryManager(dataDir).inspect(), base = init.baseline?.manifest ?? init.current?.manifest;
    const mgr = new RecoveryManager(dataDir, {
      shellVersion: shellVer ?? base?.shellVersion,
      protocolVersion: base?.protocolVersion,
      dataVersion: base?.dataVersion,
    });
    const insp = await mgr.inspect();
    let exitCode = 0;
    const cmds: Record<string, () => Promise<unknown>> = {
      "restore-app": async () => {
        if (!backupOpt || !dataDirOpt || shellVer || releaseOpt || outputOpt) fail("invalid_arguments", "请明确提供备份路径和数据目录。");
        return restoreMacApplication(dataDir, backupOpt, v.apply === true);
      },
      inspect: async () => ({ ...insp, runtime: await inspectRuntime(dataDir, insp) }),
      versions: async () => ({
        current: insp.current?.id ?? null, pending: insp.pending?.id ?? null,
        history: insp.history.map((r) => r.id), releases: insp.releases, warnings: insp.warnings,
      }),
      rollback: async () => ({ restored: (await mgr.rollback(releaseOpt)).id, restartRequired: true }),
      "safe-mode": async () => {
        if (!insp.baseline) fail("no_baseline", "无基础版本。");
        return { restored: (await mgr.rollback(insp.baseline.id)).id, restartRequired: true, mode: "baseline" };
      },
      cleanup: async () => {
        const cleaned = await mgr.withOfflineMaintenance(() => recoverCustomizationExecutions({ dataDir: mgr.dataDir, cleanup: bundledCleanup() }));
        if (cleaned.pending.length) exitCode = 1;
        return cleaned;
      },
      gc: () => mgr.gc({ dryRun: !v.apply }),
      export: () => mgr.exportDiagnostics(outputOpt),
    };
    const handler = Object.hasOwn(cmds, cmd) ? cmds[cmd] : undefined;
    if (!handler) fail("invalid_arguments", "命令无效。");
    const result = await handler();
    return { exitCode, output: JSON.stringify(result, null, v.json ? undefined : 2) + "\n" };
  } catch (e) {
    const code = e instanceof RecoveryError ? e.code : "recovery_failed";
    return { exitCode: 1, output: JSON.stringify({ error: { code, message: redact(e instanceof Error ? e.message : "恢复失败。") } }) + "\n" };
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await runRecoveryCli(process.argv.slice(2));
  (res.exitCode ? process.stderr : process.stdout).write(res.output);
  process.exitCode = res.exitCode;
}
