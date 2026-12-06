import { defineExtension, defineTool, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { SkillAudience } from "@kulo/protocol";
import { defineJsonTool, optStr, reqStr, toolObj } from "./core/tool-helpers.js";
import { vals } from "./capability-helpers.js";
import { writeExecutionFile } from "./execution-files.js";
import type { SkillRuntimeContext } from "./skill-runtime.js";
import { SkillError, type KuloSkills } from "./skills.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

export interface SkillToolsOptions {
  get: () => KuloSkills;
  audience: (api: Pick<ToolExecutionApi, "conversationId">) => SkillAudience | Promise<SkillAudience>;
  runtimeContext?: (
    api: Pick<ToolExecutionApi, "conversationId" | "env"> & Partial<Pick<ToolExecutionApi, "taskId">>,
    context: Context,
    requirements: {
      targetDevice: boolean; reactWorkspace: boolean; media: boolean;
      android: boolean; customization: boolean; memoryKnowledge: boolean; catalogOnly?: boolean;
    },
  ) => Promise<SkillRuntimeContext | undefined>;
  executionScope?: (api: ToolExecutionApi) => Promise<{ scratchDir: string; assertActive: () => Promise<void> }>;
}

const CHECK_DEP = String.raw`const fs=require('node:fs'),path=require('node:path'),name=process.argv[1];
const exts=process.platform==='win32'?['',...(process.env.PATHEXT||'.EXE;.CMD;.BAT;.COM').split(';')]:[''];
for(const d of (process.env.PATH||process.env.Path||'').split(path.delimiter))for(const e of exts){
try{const t=path.join(d,name+e);if(fs.statSync(t).isFile()){fs.accessSync(t,process.platform==='win32'?fs.constants.F_OK:fs.constants.X_OK);process.exit(0);}}
catch(err){if(!['ENOENT','ENOTDIR','EACCES'].includes(err.code))process.exit(21);}}
process.exit(20);`;
const CHMOD_JS = "require('node:fs').chmodSync(process.argv[1],parseInt(process.argv[2],8))";

async function skillRuntime(
  opts: SkillToolsOptions, audience: SkillAudience, id: string | undefined,
  api: Pick<ToolExecutionApi, "conversationId" | "env"> & Partial<Pick<ToolExecutionApi, "taskId">>, ctx: Context,
) {
  if (!opts.runtimeContext) return undefined;
  const req = await opts.get().runtimeRequirements(audience, id);
  if (!vals(req).some(Boolean)) return { capabilities: [] };
  const rt = await opts.runtimeContext(api, ctx, { ...req, catalogOnly: id === undefined });
  if (id && req.reactWorkspace && rt?.diagnostics?.length) {
    throw new SkillError(409, "skill_context_unavailable", rt.diagnostics.join(" "));
  }
  return rt;
}

export async function materializeSkill(
  opts: SkillToolsOptions, args: { id: string; version?: string }, api: ToolExecutionApi, ctx: Context,
) {
  if (await opts.audience(api) !== "worker" || !api.env || !opts.executionScope) {
    throw new SkillError(403, "skill_materialize_scope_denied", "只有运行中的 Worker 可以在受控执行目录准备 Skill 资源。");
  }
  const env = api.env, scope = await opts.executionScope(api), sk = opts.get();
  await scope.assertActive();
  let release: (() => void) | undefined;
  try {
    if (args.version) release = sk.retainVersion(args.id, args.version);
    const rt = await skillRuntime(opts, "worker", args.id, api, ctx);
    const skill = await sk.describe(args.id, "worker", args.version, rt);
    release ??= sk.retainVersion(skill.id, skill.version);
    for (const dep of skill.dependencies) {
      await scope.assertActive();
      const res = getOrThrow(await env.exec(["node", "-e", CHECK_DEP, dep], { timeout: 10_000 }, ctx));
      if (res.exitCode === 20) throw new SkillError(409, "skill_dependency_missing", `目标节点缺少 ${dep}，未安装依赖或执行 Skill。`);
      if (res.exitCode !== 0) throw new SkillError(500, "skill_dependency_check_failed", "目标节点依赖检查失败。");
    }
    const files = await sk.resources(skill.id, "worker", skill.version, rt);
    await scope.assertActive();
    getOrThrow(await env.createDir(scope.scratchDir, { recursive: true }, ctx));
    const directory = getOrThrow(await env.joinPath([scope.scratchDir, "kulo-skills", skill.id, skill.version], ctx));
    const copied: Array<{ resource: string; path: string; hash: string; executable: boolean }> = [];
    for (const file of files) {
      const target = getOrThrow(await env.joinPath([directory, file.path], ctx));
      const bytes = await sk.readBytes(skill.id, file.path, "worker", skill.version, rt);
      const written = await writeExecutionFile({
        env, root: scope.scratchDir, target, size: file.size, hash: file.hash,
        chunks: (async function* () { yield bytes; })(), assertActive: scope.assertActive, context: ctx,
      });
      await scope.assertActive();
      const perm = getOrThrow(await env.exec(["node", "-e", CHMOD_JS, written.path, file.executable ? "500" : "400"], { timeout: 10_000 }, ctx));
      if (perm.exitCode !== 0) throw new SkillError(500, "skill_permissions_failed", "无法设置目标节点的 Skill 文件权限。");
      copied.push({ resource: file.path, path: written.path, hash: file.hash, executable: file.executable });
    }
    return { id: skill.id, version: skill.version, envId: env.id, directory, files: copied };
  } finally { release?.(); }
}

export function createSkillToolsExtension(opts: SkillToolsOptions) {
  const renderSkills = async (api: Pick<ToolExecutionApi, "conversationId" | "env">, ctx: Context) => {
    const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, undefined, api, ctx);
    let skills = await opts.get().catalog(audience, rt);
    if (audience === "settings") {
      const chatSkills = await opts.get().catalog("chat", await skillRuntime(opts, "chat", undefined, api, ctx));
      const seen = new Set(skills.map((s) => s.id));
      skills = [...skills, ...chatSkills.filter((s) => s.id !== "diagram-design" && !seen.has(s.id))];
    }
    return [
      "Available on-demand Skills (call `kulo_skill_read` when relevant; Skills grant no extra permissions, and Workers needing bundled assets/scripts must stage them via `kulo_skill_materialize` using the returned node path):",
      ...(rt?.diagnostics ?? []),
      ...skills.map(({ id, name, description, version }) => JSON.stringify({ id, name, description, version })),
    ].join("\n");
  };

  const ext = defineExtension({
    name: "kulo-skills",
    sections: [section("kulo_skills", (api, ctx) => renderSkills(api, ctx))],
    tools: [
      defineTool({
        name: "kulo_skill_read", replay: "safe",
        description: "Read a Skill's `SKILL.md` (default) or bundled reference resource within the current Agent's audience and eligibility.",
        parameters: toolObj({ id: reqStr(), resource: optStr(), version: optStr() }),
        execute: async (args, api, ctx) => {
          const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, args.id, api, ctx);
          const mount = audience === "worker" ? ["kulo_skill_materialize"]
            : audience === "chat" && args.id === "diagram-design" ? ["kulo_ui_diagram"] : [];
          const addTools = mount.length ? await resolveDeferredAddTools(api, ctx, mount) : [];
          const res = args.resource ?? "SKILL.md";
          try {
            const text = await opts.get().read(args.id, res, audience, args.version, rt);
            return { output: [{ type: "text" as const, text }], ...(addTools.length ? { control: { addTools } } : {}) };
          } catch (err) {
            if (audience === "settings" && args.id !== "diagram-design" && err instanceof SkillError && err.status === 403) {
              const chatRt = await skillRuntime(opts, "chat", args.id, api, ctx);
              return { output: [{ type: "text" as const, text: await opts.get().read(args.id, res, "chat", args.version, chatRt) }] };
            }
            throw err;
          }
        },
      }),
      defineJsonTool({
        name: "kulo_skill_materialize", deferred: true, replay: "safe",
        description: "Worker only: verify target-node dependencies and stage a pinned Skill's resources into the ticket scratch directory. 关键词：展开技能包 准备技能脚本 释放模板资源",
        parameters: toolObj({ id: reqStr(), version: optStr() }),
        execute: (args, api, ctx) => materializeSkill(opts, args, api, ctx),
      }),
    ],
  });
  return Object.assign(ext, { renderSkills });
}
