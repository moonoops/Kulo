import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { SkillAudience } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { KuloSkillsDoc, type KuloSkills, type KuloSkillsState } from "./skills.js";

export type SkillReviewInput = {
  id: string;
  action: "enable" | "disable" | "remove" | "rollback";
  audiences?: SkillAudience[];
  expectedRevision?: number;
  commandId: string;
};
export type SkillReview = SkillReviewInput & {
  version: string; targetVersion: string; expectedRevision: number;
};
const stale = () => new Error("Skill 版本或可用范围已更新，请重新读取。");
const previous = (order: string[], current: string) => [...order].reverse().find(v => v !== current);
const labels = { enable: "启用", disable: "停用", rollback: "回退", remove: "移除" };

export function verifySkillReview(state: KuloSkillsState, change: SkillReview) {
  const skill = state.skills[change.id];
  if (!skill || skill.removed || state.revision !== change.expectedRevision || skill.record.version !== change.version
    || (change.action === "rollback" && previous(skill.order, change.version) !== change.targetVersion)) throw stale();
}

export async function bindSkillReview(harness: Harness, skills: KuloSkills, input: SkillReviewInput) {
  const catalog = await skills.snapshot();
  const skill = catalog.skills.find(item => item.id === input.id);
  if (!skill || !Object.hasOwn(labels, input.action)) throw new Error("此 Skill 不可用或无法单独管理。");
  if (input.expectedRevision !== undefined && input.expectedRevision !== catalog.revision) throw stale();
  if (skill.source === "builtin" && (input.action === "remove" || input.action === "rollback")) throw new Error("内置 Skill 随应用维护。");
  if (input.audiences && (!["enable", "disable"].includes(input.action) || !input.audiences.length
    || input.audiences.some(a => !["chat", "worker", "settings"].includes(a)))) throw new Error("Skill 的可用范围无效。");
  const state = await harness.snapshot(KuloSkillsDoc, BG);
  const row = state?.skills[skill.id], version = skill.version;
  if (!state || !row) throw stale();
  const targetVersion = input.action === "rollback" ? previous(row.order, version) : version;
  if (!targetVersion) throw new Error("没有可回退的 Skill 版本。");
  const change: SkillReview = compact({
    id: skill.id, action: input.action, commandId: input.commandId, expectedRevision: catalog.revision,
    version, targetVersion, audiences: input.audiences ? [...input.audiences] : undefined,
  });
  verifySkillReview(state, change);
  const changes = [
    `${skill.name} · ${skill.id}`, version === targetVersion ? `版本 ${version}` : `版本 ${version} → ${targetVersion}`,
    `可用范围 · ${skill.audiences.join("、")}${change.audiences ? " → " + change.audiences.join("、") : ""}`,
  ];
  return { change, title: `${labels[change.action]} Skill`, changes };
}

export async function applySkillReview(harness: Harness, skills: KuloSkills, change: SkillReview) {
  const state = await harness.snapshot(KuloSkillsDoc, BG);
  if (!state) throw stale();
  verifySkillReview(state, change);
  const { id, action, expectedRevision, commandId, audiences } = change;
  return skills.manage({ id, action, expectedRevision, commandId, audiences });
}
