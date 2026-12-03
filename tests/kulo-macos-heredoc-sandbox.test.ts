import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { buildWorkerSandboxProfile, createWorkerSandbox } from "@kulo/env";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("macOS Worker heredoc sandbox profile", () => {
  it("allows only the Apple Bash 3.2 temporary file operations", () => {
    const profile = buildWorkerSandboxProfile({
      executable: process.execPath,
      writablePaths: [],
      protectedPaths: [],
    });
    const writeRules = profile.split("\n").filter((rule) => rule.startsWith("(allow file-write"));

    expect(profile).not.toContain('(subpath "/private/var/tmp")');
    expect(profile).not.toContain('(subpath "/private/tmp")');
    expect(writeRules).toContain('(allow file-write-data (literal "/private/var/tmp"))');
    expect(writeRules).toContain('(allow file-write-create (require-all (regex #"^/private/var/tmp/sh-thd-[0-9]+$") (vnode-type REGULAR-FILE)))');
    expect(writeRules).toContain('(allow file-write-data file-write-unlink (regex #"^/private/var/tmp/sh-thd-[0-9]+$"))');
  });
});

describe.skipIf(process.platform !== "darwin")("heredocs in a read-only macOS Worker sandbox", () => {
  let fixtureDir: string;
  let sandbox: ReturnType<typeof createWorkerSandbox>;
  let connection: Connection;
  let env: RemoteExecutionEnv;

  beforeAll(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-macos-heredoc-"));
    const workspaceDir = path.join(fixtureDir, "workspace");
    fs.mkdirSync(workspaceDir);
    fs.writeFileSync(path.join(workspaceDir, "source.txt"), "original");
    sandbox = createWorkerSandbox({ workspaceDir, controlRoot: fixtureDir, readOnly: true });
    connection = new Connection({ command: sandbox.command });
    env = new RemoteExecutionEnv({
      connection,
      id: "kulo-worker:macos-heredoc",
      cwd: sandbox.workspaceDir,
      shellPath: "/bin/bash",
    });
  });

  afterAll(async () => {
    try {
      connection?.close();
      if (sandbox) expect(await sandbox.cleanup()).toBe(false);
    } finally {
      if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  async function run(command: string | readonly string[]) {
    let stdout = "";
    let stderr = "";
    const result = await env.exec(command, {
      timeout: 10,
      onOutput(chunk, _context, { stream }) {
        if (stream === "stderr") stderr += chunk;
        else stdout += chunk;
      },
    }, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
    return { exitCode: result.value.exitCode, stdout, stderr };
  }

  async function expectWriteDenied(command: string | readonly string[]) {
    const { exitCode, stderr } = await run(command);
    expect(exitCode, stderr).toBeGreaterThan(0);
    expect(stderr).toMatch(/Operation not permitted|EPERM/);
  }

  it("runs a short quoted heredoc in the configured shell", async () => {
    const result = await run("python3 - <<'PY'\nprint('short heredoc')\nPY");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("short heredoc\n");
  });

  it("passes a 128 KiB heredoc payload intact", async () => {
    const payload = "x".repeat(128 * 1024);
    const result = await run(`python3 - <<'PY'\npayload = """${payload}"""\nprint(len(payload))\nPY`);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${payload.length}\n`);
  });

  it("handles a here-string and expands variables in an unquoted heredoc", async () => {
    const result = await run([
      "set -e",
      "label='expanded'",
      '/bin/cat <<< "$label here-string"',
      "/bin/cat <<EOF",
      "$label heredoc",
      "EOF",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "expanded here-string\nexpanded heredoc\n", stderr: "" });
  });

  it.each(["/private/var/tmp/kulo-evil-test", "/private/tmp/kulo-evil-test"])(
    "denies arbitrary file creation at %s",
    async (target) => {
      expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
      try {
        await expectWriteDenied(`set -C; printf forbidden > "${target}"`);
        expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
      } finally {
        fs.rmSync(target, { force: true });
      }
    },
  );

  it.each([
    ["/bin/mkdir"],
    ["/bin/ln", "-s", "/dev/null"],
    ["/usr/bin/mkfifo"],
  ])("denies non-regular heredoc file creation with %s", async (...argv) => {
    const target = `/private/var/tmp/sh-thd-${process.pid}${Date.now()}`;
    expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    try {
      await expectWriteDenied([...argv, target]);
      expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it("preserves workspace content against daemon and shell writes", async () => {
    const write = await env.writeFile("source.txt", "forbidden", BACKGROUND_CONTEXT);
    expect(write).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    await expectWriteDenied("printf forbidden > source.txt");
    expect(await env.readTextFile("source.txt", BACKGROUND_CONTEXT)).toEqual({ ok: true, value: "original" });
    expect(fs.readFileSync(path.join(sandbox.workspaceDir, "source.txt"), "utf8")).toBe("original");
  });

  it("can write and read files in the sandbox TMPDIR", async () => {
    const result = await run([
      "set -e",
      'printf "%s\\n" "$TMPDIR"',
      'printf "%s" "worker temp content" > "$TMPDIR/probe.txt"',
      '/bin/cat "$TMPDIR/probe.txt"',
    ].join("\n"));
    expect(result).toEqual({
      exitCode: 0,
      stdout: `${path.join(sandbox.temporaryDir, "tmp")}\nworker temp content`,
      stderr: "",
    });
  });
});
