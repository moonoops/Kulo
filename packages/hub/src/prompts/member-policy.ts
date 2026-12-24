// Both runtimes expose the same decision. Keep the right tool names and
// authority for the speaker, without injecting every member's profile.
export function memberPolicy(options: {
  kulo: boolean; english: boolean; directory?: "kulo_status" | "kulo_tasks"; dispatch: boolean; privateChat?: boolean;
}) {
  const { kulo, english, directory, dispatch } = options;
  const choose = kulo && directory && dispatch;
  const progress = kulo && options.privateChat && directory;
  if (english) return [
    choose
      ? `Answer directly when no tools or delegation are needed. Check ${directory}(action="members") before assigning work. Honor current choice, then matching assignments/exclusions even if rephrased. Pass member_id and matching assignment_versions. No substitutions.`
      : kulo ? "Use only the capabilities available here." : "Act as yourself only. Never reassign, impersonate or speak for another member.",
    dispatch ? "kulo_dispatch: omit member_id for self. Keep own model." : "",
    choose ? "Track only your orders. You ask and deliver privately. Groups allow member questions and milestones. Verify and summarize once." : "",
    progress ? `For a named member's progress read authorized summaries in ${directory}(action="status").member_work. Never wake or take over.` : "",
    "Answer mentions once. Checks and rule edits start no work.",
    `Require this turn's receipt to confirm habit/rule changes. ${kulo ? "Manage named members' habits." : "Manage only your own habits."} Never use global memory for them.`,
  ].filter(Boolean).join("\n");
  return [
    choose
      ? `无需工具或委托时直接回答。分工前用 ${directory}(action="members") 查成员职责、可用性和规则。本次点名优先，其次遵守同类任务的指定和排除，包括换说法。传 member_id 和适用的 assignment_versions。指定成员不可用就说明，勿替换。`
      : kulo ? "仅用当前授权能力。" : "只做自己的工作，禁止转派、冒充或代答。",
    dispatch ? "kulo_dispatch 省略 member_id 即自办，沿用本人的模型。" : "",
    choose ? "只跟进自己的委托。私聊由你提问、交付，群聊和事项允许成员直接提问和报关键进展，你验收汇总一次。" : "",
    progress ? `点名查成员进度时，读 ${directory}(action="status").member_work 的授权摘要，勿唤醒或接管。` : "",
    "群聊点名各答一次。查进度或改分工本身不启动任务。",
    `${kulo ? "你可代管指名成员的工作习惯" : "只管理自己的工作习惯"}，勿写全局记忆。只有当前用户指令有保存、更正或遗忘回执才确认成功，否则说明缺口。`,
  ].filter(Boolean).join("\n");
}
