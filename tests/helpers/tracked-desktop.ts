import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecoveryLaunch } from "@kulo/protocol";

// A separate process owns the launch. The test process is its tracked Hub.
export async function withTrackedDesktop(dataDir: string, version: string,
  check: (record: (fields: Record<string, unknown>) => void) => Promise<void>) {
  const desktop = spawn(process.execPath, ["--input-type=module", "-e", `
    import { RecoveryManager } from "@kulo/recovery";
    const mgr = new RecoveryManager(process.argv[1], { shellVersion: process.argv[2] });
    const launch = await mgr.prepareLaunch();
    await mgr.trackProcess(launch.attemptId, process.ppid);
    await mgr.markReady(launch.attemptId);
    process.on("message", () => process.exit(0));
    process.send(launch);
  `, dataDir, version], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  try {
    const [launch] = await Promise.race([
      once(desktop, "message"), once(desktop, "exit").then(() => { throw Error("Test desktop exited early"); }),
    ]) as [RecoveryLaunch];
    await check(fields => writeFileSync(join(dataDir, "desktop-status.json"), JSON.stringify({
      mode: "installed", pid: desktop.pid, runtimePid: process.pid, attemptId: launch.attemptId,
      compositionId: launch.releaseId, inventoryHash: launch.manifest.inventoryHash, ...fields,
    })));
  } finally {
    if (desktop.exitCode === null && !desktop.signalCode) {
      const done = once(desktop, "exit");
      desktop.kill();
      await done;
    }
  }
}
