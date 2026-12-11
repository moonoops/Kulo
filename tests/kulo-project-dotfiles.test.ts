import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import {
  BENIGN_PROJECT_DOTFILES, hasDisallowedHiddenPathSegment, isBenignProjectDotfile,
  isSensitiveDeliverableFilename,
} from "@kulo/protocol";
import { buildOfflineReport, type StoredRun } from "../packages/env/src/external-agent-persist.js";
import { publishExecutionAsset, type ExecutionAssetOptions } from "../packages/hub/src/content-assets.js";
import {
  createCustomizationSourceArchive, prepareCustomizationSource,
} from "../packages/hub/src/customization-source.js";
import {
  listTaskDeliverables, readTaskDeliverable, reportFileReferences, type TaskDeliverableOptions,
} from "../packages/hub/src/task-deliverables.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { useTempDir, writeFile, writeTree } from "./helpers/temp-env.js";

const ALLOWED_CASES = [
  ".gitignore",
  "sub/.editorconfig",
  ".dockerignore",
  ".prettierrc.json",
] as const;

const BLOCKED_DOT_CASES = [
  ".env",
  ".env.local",
  ".env.production",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".htpasswd",
  ".pgpass",
  ".my.cnf",
  ".bash_history",
  ".zshrc",
  ".profile",
  ".aws",
  ".ssh",
  ".gnupg",
  ".kube",
  ".hermes",
  ".openclaw",
  ".kulo-state",
  ".secure",
  ".DS_Store",
  ".git/config",
  ".git/HEAD",
  ".ssh/id_rsa",
  ".hidden/.gitignore",
  "a/.hidden/.editorconfig",
  ".hidden\\.gitignore",
  "a\\.hidden\\.gitignore",
  ".ENV",
  ".github/workflows/a.yml",
  ".kulo-state/foo",
  ".gitignore/nested.txt",
  "foo/.env",
] as const;

describe("Universal benign project dotfile policy", () => {
  it("enforces strict exact-match leaf allowlist and fail-closed parent/credential invariants", () => {
    expect(BENIGN_PROJECT_DOTFILES.size).toBe(26);
    for (const name of BENIGN_PROJECT_DOTFILES) {
      expect(isBenignProjectDotfile(name), name).toBe(true);
      expect(isSensitiveDeliverableFilename(name), name).toBe(false);
      expect(hasDisallowedHiddenPathSegment([name]), name).toBe(false);
      expect(hasDisallowedHiddenPathSegment(["packages", "web", name]), name).toBe(false);
      // Even a benign dotfile name is ALWAYS disallowed as a parent directory segment
      expect(hasDisallowedHiddenPathSegment([name, "child.txt"]), name).toBe(true);
    }

    // Strict exact-match: case/whitespace/trailing-dot variants fail closed
    for (const badLeaf of [".GITIGNORE", ".GitIgnore", ".gitignore.", ".gitignore ", ".editorconfig.bak", ".", "..", ""]) {
      expect(isBenignProjectDotfile(badLeaf), badLeaf).toBe(false);
    }
    expect(hasDisallowedHiddenPathSegment([".", "index.ts"])).toBe(true);
    expect(hasDisallowedHiddenPathSegment(["..", "index.ts"])).toBe(true);
    expect(hasDisallowedHiddenPathSegment(["src", "."])).toBe(true);
    expect(hasDisallowedHiddenPathSegment(["src", ".."])).toBe(true);

    for (const rel of ALLOWED_CASES) {
      expect(hasDisallowedHiddenPathSegment(rel.split("/")), rel).toBe(false);
    }
    for (const rel of BLOCKED_DOT_CASES) {
      expect(hasDisallowedHiddenPathSegment(rel.split("/")), rel).toBe(true);
    }
  });

  it("enforces dotfile policy & symlink defenses in publishExecutionAsset (content-assets)", async () => {
    const dir = useTempDir("kulo-dotfile-pub-");
    const root = path.join(dir, "ws");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    writeTree(root, {
      ".gitignore": "node_modules/\n",
      "sub/.editorconfig": "root = true\n",
      ".dockerignore": ".git\n",
      ".prettierrc.json": "{\"semi\":true}\n",
      ".env": "SECRET_KEY=topsecret\n",
      ".env.local": "SECRET_KEY=local\n",
      ".npmrc": "//registry.npmjs.org/:_authToken=secret\n",
      ".netrc": "machine api login u password p\n",
      ".git/config": "[core]\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      ".ssh/id_rsa": "PRIVATE",
      ".hidden/.gitignore": "hidden\n",
      ".github/workflows/a.yml": "name: ci\n",
      "foo/.env": "FOO=BAR\n",
      "credentials.json": "{\"token\":\"x\"}\n",
    });

    const mkRealEnv = (override?: { forceSymlinkPath?: string; forceCanonMap?: Map<string, string> }) => {
      const opens: string[] = [];
      const ok = <T>(value: T) => ({ ok: true as const, value });
      const err = (e: unknown, target: string) => ({
        ok: false as const,
        error: new FileError((e as NodeJS.ErrnoException)?.code === "ENOENT" ? "not_found" : "unknown", String(e), target),
      });
      const env = {
        id: "local",
        cwd: root,
        absolutePath: async (v: string) => ok(path.resolve(root, v)),
        canonicalPath: async (v: string) => {
          const abs = path.resolve(root, v);
          if (override?.forceCanonMap?.has(abs)) return ok(override.forceCanonMap.get(abs)!);
          try { return ok(fs.realpathSync(abs)); } catch (e) { return err(e, abs); }
        },
        joinPath: async (parts: string[]) => ok(path.join(...parts)),
        fileInfo: async (v: string) => {
          const abs = path.resolve(root, v);
          if (override?.forceSymlinkPath === abs) {
            return ok({ path: abs, name: path.basename(abs), kind: "symlink", size: 10, mtimeMs: 1 } as FileInfo);
          }
          try {
            const st = fs.lstatSync(abs);
            const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
            return ok({ path: abs, name: path.basename(abs), kind, size: st.size, mtimeMs: st.mtimeMs } as FileInfo);
          } catch (e) {
            return err(e, abs);
          }
        },
        openBinaryReader: async (v: string) => {
          opens.push(v);
          const buf = fs.readFileSync(v);
          const st = fs.statSync(v);
          const reader: BinaryReader = {
            info: async () => ok({ path: v, name: path.basename(v), kind: "file", size: buf.length, mtimeMs: st.mtimeMs }),
            read: async (off, len) => ok(buf.subarray(off, off + len)),
            close: async () => ok(undefined),
          };
          return ok(reader);
        },
      } as unknown as ExecutionEnv;
      return { env, opens };
    };

    const opts: ExecutionAssetOptions = {
      allowedRoot: root, protectedPaths: [], trustedSandbox: true, ownerId: "local", scopeId: "conversation:1",
    };

    // Allowed benign dotfiles publish cleanly
    for (const [idx, rel] of ALLOWED_CASES.entries()) {
      const { env } = mkRealEnv();
      const api = { env, conversationId: 1, callId: `ok-${idx}` } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">;
      const att = await publishExecutionAsset({ path: rel }, api, CTX, uploads, opts);
      expect(att.name).toBe(path.basename(rel));
      const saved = uploads.getUpload(att.id)!;
      expect(uploads.readUploadBytes(saved).toString("utf8")).toBe(fs.readFileSync(path.join(root, rel), "utf8"));
    }

    // All disallowed dotfiles and hidden parent dirs are blocked with 403 and 0 opens
    for (const [idx, rel] of [...BLOCKED_DOT_CASES, "credentials.json"].entries()) {
      const { env, opens } = mkRealEnv();
      const api = { env, conversationId: 1, callId: `deny-${idx}` } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">;
      await expect(publishExecutionAsset({ path: rel }, api, CTX, uploads, opts))
        .rejects.toMatchObject({ code: "asset_publication_denied", status: 403 });
      expect(opens).toEqual([]);
    }

    // Adversarial: symlink named `.gitignore` pointing to `.env` is ALWAYS blocked
    const symDir = useTempDir("kulo-dotfile-sym-");
    writeFile(path.join(symDir, ".env"), "SECRET=1\n");
    fs.symlinkSync(path.join(symDir, ".env"), path.join(symDir, ".gitignore"));
    const symEnv = mkRealEnv();
    const symEnvReal = {
      ...symEnv.env,
      absolutePath: async (v: string) => ({ ok: true as const, value: path.resolve(symDir, v) }),
      canonicalPath: async (v: string) => ({ ok: true as const, value: fs.realpathSync(path.resolve(symDir, v)) }),
      fileInfo: async (v: string) => {
        const abs = path.resolve(symDir, v);
        const st = fs.lstatSync(abs);
        const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "file";
        return { ok: true as const, value: { path: abs, name: path.basename(abs), kind, size: st.size, mtimeMs: st.mtimeMs } as FileInfo };
      },
    } as unknown as ExecutionEnv;
    await expect(publishExecutionAsset(
      { path: ".gitignore" },
      { env: symEnvReal, conversationId: 1, callId: "sym-1" } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">,
      CTX, uploads, { ...opts, allowedRoot: symDir },
    )).rejects.toMatchObject({ code: "asset_publication_denied", status: 403 });
    expect(symEnv.opens).toEqual([]);

    // Defense-in-depth: even if fileInfo lied, canonicalPath resolving to `.env` is still blocked
    const liedCanon = new Map([[path.join(root, ".gitignore"), fs.realpathSync(path.join(root, ".env"))]]);
    const lied = mkRealEnv({ forceCanonMap: liedCanon });
    await expect(publishExecutionAsset(
      { path: ".gitignore" },
      { env: lied.env, conversationId: 1, callId: "lied-1" } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">,
      CTX, uploads, opts,
    )).rejects.toMatchObject({ code: "asset_publication_denied", status: 403 });
    expect(lied.opens).toEqual([]);
  });

  it("enforces dotfile policy & symlink defenses in task-deliverables", async () => {
    // Reference extraction recognizes benign dotfiles (backticked and plain prose) without tripping on `.env` prose
    expect(reportFileReferences({
      state: "ready",
      summary: "已保存 .gitignore、sub/.editorconfig 和 `.dockerignore`（已忽略 .env）",
      deliverable: "格式化配置见 `.prettierrc.json`",
      at: 1,
    })).toEqual(expect.arrayContaining([".gitignore", "sub/.editorconfig", ".dockerignore", ".prettierrc.json"]));
    expect(reportFileReferences({ state: "ready", summary: "Checked .env is ignored", at: 1 })).toEqual([]);

    const root = useTempDir("kulo-dotfile-deliv-");
    writeTree(root, {
      ".gitignore": "dist/\n",
      "sub/.editorconfig": "root = true\n",
      ".dockerignore": "node_modules\n",
      ".prettierrc.json": "{\"singleQuote\":true}\n",
      ".env": "SECRET=1\n",
      ".env.json": "{\"secret\":1}\n",
      ".hidden/.gitignore": "hidden\n",
      ".github/workflows/a.yml": "name: ci\n",
      "foo/.env.txt": "FOO=1\n",
    });

    const mkDelivOpts = (report: string, overrideRoot = root) => {
      const ok = <T>(value: T) => ({ ok: true as const, value });
      const err = (e: unknown, p: string) => ({
        ok: false as const,
        error: new FileError((e as NodeJS.ErrnoException)?.code === "ENOENT" ? "not_found" : "unknown", String(e), p),
      });
      const openSpy = vi.fn(async (v: string) => {
        const buf = fs.readFileSync(v);
        const st = fs.statSync(v);
        return ok({
          info: async () => ok({ path: v, name: path.basename(v), kind: "file", size: buf.length, mtimeMs: st.mtimeMs }),
          read: async (off: number, len: number) => ok(buf.subarray(off, off + len)),
          close: async () => ok(undefined),
        } as BinaryReader);
      });
      const env = {
        id: "local",
        cwd: overrideRoot,
        absolutePath: async (v: string) => ok(path.resolve(overrideRoot, v)),
        canonicalPath: async (v: string) => {
          const abs = path.resolve(overrideRoot, v);
          try { return ok(fs.realpathSync(abs)); } catch (e) { return err(e, abs); }
        },
        joinPath: async (parts: string[]) => ok(path.join(...parts)),
        fileInfo: async (v: string) => {
          const abs = path.resolve(overrideRoot, v);
          try {
            const st = fs.lstatSync(abs);
            const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "file";
            return ok({ path: abs, name: path.basename(abs), kind, size: st.size, mtimeMs: st.mtimeMs } as FileInfo);
          } catch (e) {
            return err(e, abs);
          }
        },
        openBinaryReader: openSpy,
      } as unknown as ExecutionEnv;
      const options: TaskDeliverableOptions = {
        env,
        protectedPaths: [],
        context: CTX,
        ticket: { id: "T-DOT", workspaceDir: overrideRoot, latestReport: { state: "ready", summary: report, at: 1 } },
        assertAuthorized: async () => {},
      };
      return { options, openSpy };
    };

    // Allowed benign dotfiles list and read cleanly
    const okDeliv = mkDelivOpts("已保存 `.gitignore`、`sub/.editorconfig`、`.dockerignore` 和 `.prettierrc.json`");
    const listed = await listTaskDeliverables(okDeliv.options);
    expect(listed.files.map((f) => f.name)).toEqual([".gitignore", ".editorconfig", ".dockerignore", ".prettierrc.json"]);
    const readGitignore = await readTaskDeliverable(okDeliv.options, listed.files[0]!.id);
    expect(Buffer.from(readGitignore.bytes).toString("utf8")).toBe("dist/\n");

    // Disallowed hidden paths in deliverable references are blocked with 403 and 0 opens
    for (const ref of [
      ".env.json", ".hidden/.gitignore", "a/.hidden/.editorconfig", ".hidden\\.gitignore",
      ".github/workflows/a.yml", "foo/.env.txt", ".git/config.yml", ".ssh/id_rsa.txt", "credentials.json",
    ]) {
      const bad = mkDelivOpts(`已保存 \`${ref}\``);
      await expect(listTaskDeliverables(bad.options)).rejects.toMatchObject({ status: 403, code: "task_deliverable_forbidden" });
      expect(bad.openSpy).not.toHaveBeenCalled();
    }

    // Symlink named `.gitignore` pointing to `.env` is blocked
    const symRoot = useTempDir("kulo-deliv-sym-");
    writeFile(path.join(symRoot, ".env"), "SECRET=1\n");
    fs.symlinkSync(path.join(symRoot, ".env"), path.join(symRoot, ".gitignore"));
    const symDeliv = mkDelivOpts("已保存 `.gitignore`", symRoot);
    await expect(listTaskDeliverables(symDeliv.options)).rejects.toMatchObject({ status: 403, code: "execution_symlink_denied" });
    expect(symDeliv.openSpy).not.toHaveBeenCalled();
  });

  it("enforces dotfile policy in customization-source archives and tree collection", async () => {
    const root = useTempDir("kulo-custom-dot-");
    const src = path.join(root, "src");
    const work = path.join(root, "work");
    const dest = path.join(root, "dest");
    writeTree(src, {
      "package.json": "{\"name\":\"kulo-test\"}\n",
      ".gitignore": "dist/\n",
      ".editorconfig": "root = true\n",
      ".prettierrc.json": "{\"semi\":true}\n",
      "packages/web/.eslintrc.json": "{}\n",
      ".env": "SECRET=1\n",
      ".npmrc": "token=secret\n",
      ".DS_Store": "junk",
      ".hidden/.gitignore": "hidden\n",
      ".github/workflows/a.yml": "name: ci\n",
    });
    const gitEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync("/usr/bin/git", ["-C", src, "init"], { env: gitEnv, stdio: "ignore" });
    execFileSync("/usr/bin/git", ["-C", src, "-c", "user.name=T", "-c", "user.email=t@e.inv", "-c", "commit.gpgsign=false", "add", "package.json", ".gitignore"], { env: gitEnv, stdio: "ignore" });
    execFileSync("/usr/bin/git", ["-C", src, "-c", "user.name=T", "-c", "user.email=t@e.inv", "-c", "commit.gpgsign=false", "commit", "-m", "init"], { env: gitEnv, stdio: "ignore" });

    const archivePath = path.join(root, "kulo-source.json.gz");
    const meta = await createCustomizationSourceArchive(src, archivePath, { version: "0.2.0" });
    fs.mkdirSync(work, { recursive: true });
    const snap = await prepareCustomizationSource(
      { archivePath, archiveHash: meta.archiveHash, treeHash: meta.treeHash, version: "0.2.0" },
      dest, work,
    );
    expect(Object.keys(snap.files)).toEqual(expect.arrayContaining([
      ".gitignore", ".editorconfig", ".prettierrc.json", "packages/web/.eslintrc.json", "package.json",
    ]));
    for (const excluded of [".env", ".npmrc", ".DS_Store", ".git/config", ".hidden/.gitignore", ".github/workflows/a.yml"]) {
      expect(Object.hasOwn(snap.files, excluded)).toBe(false);
    }

    // Adversarial archive entries containing disallowed dotfiles or benign dotfile as parent directory are rejected
    for (const badPath of [".env", ".env.local", ".npmrc", ".git/config", ".hidden/.gitignore", ".gitignore/evil.ts", ".github/workflows/a.yml", ".DS_Store"]) {
      const content = Buffer.from("bad\n");
      const fileSha = createHash("sha256").update(content).digest("hex");
      const files = [{ path: badPath, sha256: fileSha, content: content.toString("base64"), executable: false }];
      const body = Buffer.from(JSON.stringify({ formatVersion: 1, treeHash: "a".repeat(64), files }));
      const gz = gzipSync(body);
      const badArchive = path.join(root, `bad-${createHash("sha256").update(badPath).digest("hex").slice(0, 8)}.json.gz`);
      fs.writeFileSync(badArchive, gz);
      const badDest = path.join(root, `bad-dest-${createHash("sha256").update(badPath).digest("hex").slice(0, 8)}`);
      await expect(prepareCustomizationSource(
        { archivePath: badArchive, archiveHash: createHash("sha256").update(gz).digest("hex"), version: "0.2.0" },
        badDest, work,
      )).rejects.toMatchObject({ code: "customization_source_invalid" });
    }
  });

  it("enforces dotfile policy & symlink defenses in offline report snapshots (external-agent-persist)", () => {
    const dir = useTempDir("kulo-offline-dot-");
    const ws = path.join(dir, "ws");
    const storeRoot = path.join(dir, "store");
    writeTree(ws, {
      ".gitignore": "node_modules/\n",
      "sub/.editorconfig": "root = true\n",
      ".dockerignore": ".git\n",
      ".prettierrc.json": "{\"semi\":true}\n",
      ".env": "SECRET=1\n",
      ".env.local": "SECRET=2\n",
      ".npmrc": "token=secret\n",
      ".netrc": "password secret\n",
      ".git/config": "[core]\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      ".ssh/id_rsa": "KEY\n",
      ".hidden/.gitignore": "hidden\n",
      ".github/workflows/a.yml": "name: ci\n",
      "foo/.env": "FOO=1\n",
      "credentials.json": "{\"k\":1}\n",
    });

    const mkRun = (cwd = ws): StoredRun => ({
      version: 1, fingerprint: "fp", cwd, executionCwd: cwd, readOnly: false,
      run: { id: "run-1", taskId: "T-1", runEpoch: 1, state: "running", startedAt: 1, updatedAt: 1, events: [] } as unknown as StoredRun["run"],
    });

    // Allowed benign dotfiles snapshot cleanly
    const okOut = buildOfflineReport(
      mkRun(), storeRoot,
      { state: "ready", summary: "ok", files: ALLOWED_CASES.map((p) => ({ path: p })) },
      () => false, (s) => s,
    );
    expect(okOut.entry.files?.map((f) => f.originalPath)).toEqual([...ALLOWED_CASES]);

    // Every disallowed hidden path or credential file throws
    for (const bad of [...BLOCKED_DOT_CASES, "credentials.json"]) {
      expect(() => buildOfflineReport(
        mkRun(), storeRoot,
        { state: "ready", summary: "ok", files: [{ path: bad }] },
        () => false, (s) => s,
      ), bad).toThrow();
    }

    // Real symlink named `.gitignore` pointing to `.env` is blocked
    const symWs = path.join(dir, "sym-ws");
    writeFile(path.join(symWs, ".env"), "SECRET=1\n");
    fs.symlinkSync(path.join(symWs, ".env"), path.join(symWs, ".gitignore"));
    expect(() => buildOfflineReport(
      mkRun(symWs), storeRoot,
      { state: "ready", summary: "ok", files: [{ path: ".gitignore" }] },
      () => false, (s) => s,
    )).toThrow();
  });
});
