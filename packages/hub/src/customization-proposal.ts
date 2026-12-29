import { isPackageSource, isProjectTest, materializeSourceProposal, parseSourceProposal, type SourceProposal } from "@kulo/protocol";
import { readNoFollowFileSync, safeInt } from "./capability-helpers.js";
import { isRecord } from "./core/validation.js";
import { CustomizationError, customizationSourceFile, type CustomizationSourceSnapshot } from "./customization-source.js";

function invalid(message: string): never {
  throw new CustomizationError("invalid_source_proposal", message, 400);
}

// Inspect only the package sources in the prepared snapshot. This never widens
// the Web writer's scope. A pending draft is not proof of what is running.
export function proposalSource(root: string, snapshot: CustomizationSourceSnapshot, redact: (s: string) => string) {
  const inScope = (path: string) => isPackageSource(path) && Object.hasOwn(snapshot.files, path);
  async function read(path: string) {
    if (!inScope(path)) invalid("只能查看这份基线里已有的程序源码。");
    const file = await customizationSourceFile(root, path), digest = snapshot.files[path]!;
    const bytes = readNoFollowFileSync(file, {
      expectedHash: digest, maxSize: 2 * 1024 * 1024,
      onBad: () => invalid("文件已变化或无法作为基线读取，请核对源码副本。"),
    });
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !bytes.equals(Buffer.from(text))) invalid("只能查看文本源码。");
    return { digest, text };
  }

  async function materialize(proposal: SourceProposal) {
    const files = new Map<string, { digest: string; text: string }>();
    for (const { path, find, replace } of proposal.edits) {
      if (redact(find) !== find || redact(replace) !== replace) invalid("改动包含敏感内容，请先移除。");
      if (files.has(path)) continue;
      const file = await read(path);
      if (redact(file.text) !== file.text) invalid("源文件含有已隐藏的内容，无法导出精确修改。");
      files.set(path, file);
    }
    return materializeSourceProposal(proposal, files);
  }

  return {
    materialize,
    async inspect({ path, query, offset = 0, tests = false }: Record<string, unknown>) {
      if (!safeInt(offset) || (query !== undefined && typeof query !== "string")) invalid("文件查询参数无效。");
      if (typeof tests !== "boolean" || (tests && path !== undefined)) invalid("可按名称查找已有的测试文件。");
      if (path === undefined) {
        const matches = Object.keys(snapshot.files).filter(p => (tests ? isProjectTest(p) : inScope(p)) && (!query || p.includes(query))).sort();
        const paths = matches.slice(offset, offset + 60);
        return { paths, ...(offset + paths.length < matches.length && { next: offset + paths.length }) };
      }
      if (typeof path !== "string" || query !== undefined) invalid("请指定路径或按名称查找文件。");
      const text = redact((await read(path)).text);
      const content = text.slice(offset, offset + 6000);
      return { path, content, ...(offset + content.length < text.length && { next: offset + content.length }) };
    },

    async propose(raw: unknown) {
      if (!Array.isArray(raw)) invalid("请提供需要替换的原文和新文本。");
      const edits = raw.map(e => {
        if (!isRecord(e) || typeof e.path !== "string" || !inScope(e.path) || Object.hasOwn(e, "before"))
          invalid("请指定这份基线中的源码路径，文件摘要由程序核对。");
        return { ...e, before: snapshot.files[e.path] };
      });
      const proposal = parseSourceProposal({ format: "kulo-source-v1", edits });
      await materialize(proposal);
      return proposal;
    },
  };
}
