// Expand literal edits only in a trusted checkout. The proposal never supplies
// a VM, a permission, an execution plan or an allow-list.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { materializeSourceProposal, parseSourceProposal, isPackageSource } from "../../packages/protocol/src/source-proposal.ts";
import { digest, planSourceCandidate } from "./source-candidate.mjs";

export function resolveSourceProposal(base, value, allowed) {
  const proposal = parseSourceProposal(value);
  const root = realpathSync(base), files = new Map(), texts = new Map();
  for (const { path } of proposal.edits) {
    if (files.has(path)) continue;
    if (!isPackageSource(path) || !allowed.includes(path)) throw new Error("文件不在本次核对范围内。");
    const file = join(root, path), st = lstatSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024 || realpathSync(file) !== file)
      throw new Error("无法核对程序源码。");
    const data = readFileSync(file), text = data.toString("utf8");
    if (text.includes("\0") || !Buffer.from(text).equals(data)) throw new Error("只能核对文本源码。");
    files.set(path, data);
    texts.set(path, { digest: digest(data), text });
  }
  const changes = materializeSourceProposal(proposal, texts);
  return { files, changes };
}

// A local diff is a preview, never a controller permission.
export function reviewSourceProposal(base, value) {
  const allowed = [...new Set(parseSourceProposal(value).edits.map(e => e.path))];
  const { files, changes } = resolveSourceProposal(base, value, allowed);
  return planSourceCandidate({ files, allowed, changes });
}
