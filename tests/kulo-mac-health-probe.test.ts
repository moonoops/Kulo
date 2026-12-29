import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMacHealthProbe } from "../packages/recovery/src/mac-health-probe.js";

vi.mock("../packages/recovery/src/health-driver.js", () => ({
  HEALTH_DRIVER: `
const [fs, path] = await Promise.all([import("node:fs/promises"), import("node:path")]);
if ("KULO_MAC_PROBE_ENV_MARKER" in process.env) throw new Error("env-leaked");
const cwd = path.resolve(process.cwd()), rootDir = path.resolve(root), baseDir = path.dirname(rootDir);
if (cwd === rootDir || cwd === baseDir || cwd.startsWith(baseDir + path.sep)) throw new Error("bad-cwd");
const scratch = path.join(cwd, "probe-scratch.tmp");
await fs.writeFile(scratch, "ok", { encoding: "utf8", flag: "wx" });
const text = await fs.readFile(scratch, "utf8"); await fs.unlink(scratch);
if (text !== "ok") throw new Error("cwd-read");
if ((await fs.readFile(path.join(rootDir, "fixture.txt"), "utf8")) !== "fixture-ok") throw new Error("root-read");
const can = (p) => p.then(() => true, () => false), sibling = path.join(baseDir, "sibling.txt");
if ((await can(fs.writeFile(path.join(rootDir, "mutate.txt"), "no"))) || (await can(fs.appendFile(path.join(rootDir, "fixture.txt"), "no")))) throw new Error("root-rw");
if ((await can(fs.readFile(sibling, "utf8"))) || (await can(fs.appendFile(sibling, "no")))) throw new Error("sibling");
return {
  inputs: [{ id: 1, requestId: task.requestId, text: task.input }],
  attempt: { status: "published", toolCount: 1, toolErrors: 0, publicationIds: [2] },
  continuation: { callId: task.toolCallId, isError: false }, output: { id: 2, text: task.reply },
  history: { text: task.input, deniedStatus: 403 }, memory: { before: [task.memoryTerm], removed: 1, after: [] },
};`,
}));

const ENV_MARKER = "KULO_MAC_PROBE_ENV_MARKER";
const challenge = { requestId: "req-probe-1", toolCallId: "call-probe-1", input: "synthetic input", reply: "synthetic reply", memoryTerm: "synthetic-term" };

describe.runIf(process.platform === "darwin")("runMacHealthProbe", () => {
  let baseDir = "", rootDir = "", prevMarker: string | undefined;
  const run = (signal: AbortSignal, beforeDispatch: () => boolean | Promise<boolean>) => runMacHealthProbe({ root: rootDir, challenge, signal, beforeDispatch });

  beforeEach(async () => {
    prevMarker = process.env[ENV_MARKER];
    process.env[ENV_MARKER] = "synthetic-parent-marker";
    baseDir = await realpath(await mkdtemp(join(tmpdir(), "kulo-probe-")));
    rootDir = join(baseDir, "root");
    await mkdir(join(rootDir, "dist"), { recursive: true });
    await writeFile(join(rootDir, "package.json"), "{}");
    await writeFile(join(rootDir, "dist/runtime.js"), "// fixture");
    await writeFile(join(rootDir, "fixture.txt"), "fixture-ok", "utf8");
    await writeFile(join(baseDir, "sibling.txt"), "sibling-secret", "utf8");
  });

  afterEach(async () => {
    if (prevMarker === undefined) delete process.env[ENV_MARKER];
    else process.env[ENV_MARKER] = prevMarker;
    if (baseDir) { await rm(baseDir, { recursive: true, force: true }); baseDir = ""; }
  });

  it("enforces writable scratch, read-only root, blocked sibling, and scrubbed env", async () => {
    const beforeDispatch = vi.fn(() => true);
    await expect(run(new AbortController().signal, beforeDispatch)).resolves.toEqual({
      inputs: [{ id: 1, requestId: challenge.requestId, text: challenge.input }],
      attempt: { status: "published", toolCount: 1, toolErrors: 0, publicationIds: [2] },
      continuation: { callId: challenge.toolCallId, isError: false }, output: { id: 2, text: challenge.reply },
      history: { text: challenge.input, deniedStatus: 403 }, memory: { before: [challenge.memoryTerm], removed: 1, after: [] },
    });
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("returns undefined on beforeDispatch veto", async () => {
    const veto = vi.fn(async () => false);
    await expect(run(new AbortController().signal, veto)).resolves.toBeUndefined();
    expect(veto).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch if the user stops while the decision is being checked", async () => {
    const ctrl = new AbortController();
    const check = vi.fn(async () => { ctrl.abort(); return true; });
    await expect(run(ctrl.signal, check)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("returns undefined when already aborted", async () => {
    await expect(run(AbortSignal.abort(), () => true)).resolves.toBeUndefined();
  });
});
