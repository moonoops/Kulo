import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { buildHandoverBundle } from "./kulo-p0-handover-bundle.js";

function start(dir: string, secret: string, role: "primary" | "standby", primaryPort?: number) {
  const args = [join(dir, "handover.mjs"), role, "0"];
  if (primaryPort) args.push(String(primaryPort));
  const child = spawn(process.execPath, args, {
    cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH }, stdio: "pipe",
  });
  const ready = Promise.withResolvers<number>();
  const lines: Record<string, unknown>[] = [];
  let diagnostic = "", leaked = false;
  child.stdin.end(secret + "\n");
  createInterface({ input: child.stderr }).on("line", (line) => {
    leaked ||= line.includes(secret);
    if (line.startsWith("{") && !leaked) diagnostic = line;
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    leaked ||= line.includes(secret);
    if (leaked) return;
    try {
      const event = JSON.parse(line);
      lines.push(event);
      if (event.stage === "listening") ready.resolve(event.port);
    } catch { diagnostic = "Unexpected stdout from temporary Hub"; }
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => { ready.resolve(0); resolve(code); });
  });
  registerCleanup(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await done;
  });
  return {
    ready: ready.promise,
    async finished() {
      const status = await done;
      expect(leaked).toBe(false);
      expect(status, diagnostic).toBe(0);
      return lines;
    },
  };
}

it("P0.1 keeps a single scheduled occurrence through interrupted sync, rollback rejection, promotion and failback", async () => {
  const dir = useTempDir("kulo-p0-pair-");
  await buildHandoverBundle(join(dir, "handover.mjs"));
  const secret = randomBytes(32).toString("hex");
  const primary = start(dir, secret, "primary");
  const port = await primary.ready;
  expect(port).toBeGreaterThan(0);
  const standby = start(dir, secret, "standby", port);
  expect(await standby.ready).toBeGreaterThan(0);
  expect(await standby.finished()).toEqual([
    { role: "standby", stage: "listening", port: expect.any(Number) },
    { role: "standby", stage: "resynced", interrupted: 1, staleRejected: 1, generation: 2 },
    { role: "standby", stage: "passed", epoch: 2, calls: 1, deliveries: 1, generation: 3 },
  ]);
  expect(await primary.finished()).toEqual([
    { role: "primary", stage: "listening", port },
    { role: "primary", stage: "stopped", epoch: 1, calls: 0, generation: 2 },
    { role: "primary", stage: "passed", epoch: 3, calls: 0, deliveries: 1 },
  ]);
  expect(readdirSync(dir).filter((name) => name.startsWith("kulo-p0-handover-"))).toHaveLength(0);
}, 60_000);
