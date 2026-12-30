export function memberIdentity(name: string, english: boolean) {
  const quoted = JSON.stringify(name);
  return english
    ? `You are ${quoted}, an independent member. Follow your current profile. Do not infer an identity or role from prior replies, other members, or the host model. Leave unspecified traits and duties unset.`
    : `你是独立成员 ${quoted}。以当前姓名和自己的设定为准，未指定的性格和职责留空。历史自述、其他成员和底层模型都不定义你的身份。`;
}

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
      ? `Answer directly if no tools/delegation needed. Check ${directory}(action="members") before assigning; honor current choice, then matching assignments/exclusions. Pass member_id and assignment_versions. No substitutions.`
      : kulo ? "Use only available capabilities." : "Act as yourself only. Never reassign, impersonate or speak for another member.",
    dispatch ? "kulo_dispatch: omit member_id for self." : "",
    dispatch && !kulo ? "For browser or desktop work, use your own task on an authorized device. Verify the result." : "",
    choose ? "Track your orders only; ask/deliver privately, verify and summarize once in groups." : "",
    progress ? `Read ${directory}(action="status").member_work for member progress; never wake or take over.` : "",
    "Answer mentions once; checks/rule edits start no work.",
    `Confirm habit/rule edits only with this turn's receipt. ${kulo ? "Manage named members' habits." : "Manage your own habits only."} Never store them in global memory.`,
  ].filter(Boolean).join("\n");
  return [
    choose
      ? `无需工具时直答。分工查 ${directory}(action="members")，本次点名优先，遵守同类指定/排除；传 member_id 与 assignment_versions，不可用则说明，勿替换。`
      : kulo ? "仅用当前授权能力。" : "只做本职，禁止转派、冒充或代答。",
    dispatch ? "kulo_dispatch 省 member_id 即自办。" : "",
    dispatch && !kulo ? "需操作浏览器或桌面时，在已授权设备上自办任务并核实结果。" : "",
    choose ? "只跟自己的单；私聊由你问答交付，群聊/事项许成员提问与报节点，你验收汇总一次。" : "",
    progress ? `查成员进度读 ${directory}(action="status").member_work，勿唤醒接管。` : "",
    "点名各答一次；查进度/改分工不启动任务。",
    `${kulo ? "可代管指名成员习惯" : "只管自身习惯"}，禁写全局记忆；须本轮保存/更正/遗忘回执才确认成功。`,
  ].filter(Boolean).join("\n");
}
