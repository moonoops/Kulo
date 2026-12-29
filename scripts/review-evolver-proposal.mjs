// From a trusted Kulo checkout: node --import tsx scripts/review-evolver-proposal.mjs proposal.json
// stdout is a Git patch. No code from the proposal is executed or installed.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reviewSourceProposal } from "./evolver/proposal.mjs";

function patch({ original, candidate }) {
  const dir = mkdtempSync(join(tmpdir(), "kulo-review-"));
  try {
    for (const [side, files] of [["a", original], ["b", candidate]]) {
      for (const [path, bytes] of files) {
        const file = join(dir, side, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
      }
    }
    const result = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-prefix", "--", "a", "b"], {
      cwd: dir, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 1 || !result.stdout.length) throw new Error("无法生成差异，请检查本机 Git。");
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  const file = process.argv[2];
  if (process.argv.length !== 3 || !file) throw new Error("请传入从 Evolver 私聊保存的方案文件。");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("请选择不超过 4 MiB 的方案文件。");
  const plan = reviewSourceProposal(process.cwd(), JSON.parse(readFileSync(file, "utf8")));
  process.stdout.write(patch(plan));
} catch (err) {
  console.error(err instanceof SyntaxError ? "方案文件不是有效的 JSON。" : err?.code ? "无法读取方案或对应源码。" : err.message);
  process.exitCode = 1;
}
