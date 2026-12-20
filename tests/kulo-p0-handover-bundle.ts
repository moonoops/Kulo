// pnpm exec tsx tests/kulo-p0-handover-bundle.ts /tmp/handover.mjs
// Pipe the same ephemeral 32-byte hex secret to each process. Bind only loopback SSH forwards.
// A runs "node handover.mjs primary PORT_A", B runs "node handover.mjs standby PORT_B PORT_A".
// Use -R 127.0.0.1:PORT_A:127.0.0.1:PORT_A -L 127.0.0.1:PORT_B:127.0.0.1:PORT_B from A.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function buildHandoverBundle(out: string) {
  const bundle = await build({
    absWorkingDir: root, entryPoints: ["tests/helpers/p0-handover-node.ts"],
    platform: "node", format: "esm", target: "node22", bundle: true, write: false,
    minifyWhitespace: true, legalComments: "inline",
    alias: {
      "@kulo/env": "./packages/env/src/index.ts",
      "@kulo/protocol": "./packages/protocol/src/index.ts",
      "@kulo/recovery": "./packages/recovery/src/index.ts",
    },
    banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' },
  });
  // The Hub loads its packaged skill assets relative to import.meta.url. Never include installed skills or user data.
  const source = join(root, "packages/hub/skills");
  const files: Record<string, string> = { "run.mjs": bundle.outputFiles[0]!.text };
  for (const e of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const file = join(e.parentPath, e.name);
    files["skills" + file.slice(source.length)] = readFileSync(file, "utf8");
  }
  const payload = gzipSync(JSON.stringify(files)).toString("base64");
  const runner = `
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
const dir = mkdtempSync(join(tmpdir(), "kulo-p0-handover-"));
process.on("exit", () => { process.chdir(dirname(dir)); rmSync(dir, { recursive: true, force: true }); });
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(2));
process.chdir(dir);
for (const name of Object.keys(process.env)) if (name !== "PATH") delete process.env[name];
Object.assign(process.env, { HOME: dir, TMPDIR: dir, NO_PROXY: "127.0.0.1" });
try {
  const files = JSON.parse(gunzipSync(Buffer.from("${payload}", "base64")));
  for (const [path, body] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body, { mode: 0o600 });
  }
  await import(pathToFileURL(join(dir, "run.mjs")).href);
} catch {
  console.error("Handover rehearsal could not start.");
  process.exitCode = 1;
}
`;
  writeFileSync(out, runner, { mode: 0o600, flag: "wx" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("Expected output path");
  await buildHandoverBundle(process.argv[2]);
}
