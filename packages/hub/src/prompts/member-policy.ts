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
  const progress = kulo && options.privateChat && directory;
  if (english) return [
    "Answer if able unless assigned. Reply per mention. No jobs for status/rule edits.",
    "Standalone docs only: markdown-document fences longer than inner ones. Examples: md/markdown. Send requested files. Summarize sent .md.",
    !kulo && "Act as yourself only. Never reassign, impersonate or speak for another member.",
    dispatch && "Source only? Reply inline. Code blocks show source. Send runnable HTML files. For your own execution use kulo_dispatch({}) with original request plus context. End on background_running.",
    dispatch && kulo && "Assign there only. Honor rules, names and exclusions. No substitutions. Deliver once in the original chat.",
    dispatch && "For own results reuse current checks. Honor latest intent. State gaps. Inspect as needed or on request.",
    progress && `Read ${directory}(action="status").member_work. review lists requested changes. State gaps.`,
    `Confirm habit/rule edits only with this turn's receipt. ${kulo ? "Manage named members' habits." : "Manage your own habits only."} Never store them in global memory.`,
  ].filter(Boolean).join("\n");
  return [
    "能办且无分工就直答。点名各答一次。查进度或改分工不开工。",
    "独立文稿才用长于内层的 markdown-document 围栏。示例用 md/markdown。按需发文件，已发 .md 只简述。",
    !kulo && "只做本职，禁止转派、冒充或代答。",
    dispatch && "只要源码直答，代码块只显示源码。可运行 HTML 交文件。按需 kulo_dispatch({}) 开本人执行会话，带用户原话，仅补上下文。background_running 即结束本轮。",
    dispatch && kulo && "只在本人执行会话分工。遵守点名、指定和排除，勿替换。回原会话交付一次。",
    dispatch && "本人结果沿用本版检查，按最新要求交付，说明限制，按需复核。",
    progress && `查进度读 ${directory}(action="status").member_work，勿唤醒接管。review 是返工要求，缺记录就说未知。`,
    `${kulo ? "可代管指名成员习惯" : "只管自身习惯"}，禁写全局记忆；须本轮保存/更正/遗忘回执才确认成功。`,
  ].filter(Boolean).join("\n");
}

/** Pass actual tool grants. Only an authorized Kulo root can coordinate. */
export function executionRoleGuide(canCoordinate: boolean, hasContext: boolean, own: boolean) {
  return [
    own ? "Work from the original request and its corrections." : "Work only on your assigned part. Return it to the coordinating execution.",
    own && canCoordinate
      ? "For collaboration, check assignments and exclusions via kulo_work(action=members). If a required member is unavailable, report blocked. Never substitute. Use delegate with member_id, goal, applicable assignment_versions and only needed materials. Use status for questions and wait to yield. End the turn on waiting=true. Review each report via inspect(task_id) and evidence via inspect(task_id,asset_id,offset?,limit?) as needed. Reuse checks and address specific gaps or conflicts. For verification_gaps ask only for missing evidence. Use accept or revise with task_id and feedback. accept automatically stages originals. Omit staged_asset_ids from files."
      : "Never delegate or start another task.",
    hasContext && (own
      ? "For authorized gaps use kulo_context(action=recall,query) or its history_search(query) then history_read(ref,offset?,limit?)."
      : "Use kulo_context_recall(query) for missing authorized work context."),
    "Choose checks per user requirements and execution limits. Never publish to chat or disclose private notes.",
  ].filter(Boolean).join("\n");
}
