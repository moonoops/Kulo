// Run from the operator's independent, built checkout. No controller is
// installed or started automatically and neither proposal nor Hub can select
// the files, VM, ledger directory or authentication program.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openTrialLab } from "./evolver/trial-lab.mjs";
import { copyOwner, dispatchGuest, trialOwner } from "./evolver/trial-machine.mjs";

const { values: opts } = parseArgs({ options: {
  "source-copy": { type: "string" }, target: { type: "string" }, allow: { type: "string", multiple: true },
  app: { type: "string" }, "data-dir": { type: "string" }, "ledger-dir": { type: "string" },
} });
if (process.platform !== "darwin" || !/^[a-zA-Z0-9][\w.-]{0,95}$/.test(opts.target ?? "") || !opts.allow?.length) {
  console.error("请在 Mac 上指定一次性试验机的 SSH 名称和允许的文件。\nnode --import tsx scripts/serve-evolver-lab.mjs --target <guest> --allow <path>");
  process.exitCode = 1;
} else {
  const support = join(homedir(), "Library/Application Support");
  const app = realpathSync(opts.app ?? "/Applications/Kulo.app");
  const sourceCopy = opts["source-copy"] && realpathSync(opts["source-copy"]);
  const close = await openTrialLab({
    base: realpathSync(fileURLToPath(new URL("../", import.meta.url))),
    dataDir: realpathSync(opts["data-dir"] ?? join(support, "Kulo")),
    ledgerDir: resolve(opts["ledger-dir"] ?? join(support, "KuloTrialLedger")),
    owner: String(process.getuid()), allowed: opts.allow, target: opts.target, dispatch: dispatchGuest,
    authorize: trialOwner(app), ...(sourceCopy && { sourceCopy, authorizeCopy: copyOwner(app) }),
  });
  console.log("独立控制端已就绪。按 Ctrl+C 关闭。");
  if (sourceCopy) console.log("另行确认后可修改的开发副本", sourceCopy);
  const stop = () => { void close().catch(() => { process.exitCode = 1; }); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
