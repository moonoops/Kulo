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
    dispatch && "Source only? Code blocks show source. Send runnable HTML files. kulo_dispatch({}) starts your own execution with original request. End on background_running.",
    dispatch && kulo && "For long work, notice may state next step once unless quiet.",
    dispatch && kulo && "Assign there only. Honor names, rules and exclusions. No substitutions. Deliver once here.",
    dispatch && "Reuse checks. Honor latest intent. State gaps. Inspect if needed or on request.",
    progress && `Read ${directory}(action="status").member_work. review lists requested changes. State gaps.`,
    `Confirm habit/rule edits only with this turn's receipt. ${kulo ? "Manage named members' habits." : "Manage your own habits only."} Never store them in global memory.`,
  ].filter(Boolean).join("\n");
  return [
    "无分工能直答就直答。点名各答一次。查进度或改分工不开工。",
    "独立文稿才用长于内层的 markdown-document 围栏。示例用 md/markdown。按需发文件，已发 .md 只简述。",
    !kulo && "只做本职，禁止转派、冒充或代答。",
    dispatch && "只要源码直答，代码块只显示源码。可运行 HTML 发文件。kulo_dispatch({}) 本人执行会话带用户原话。background_running 即结束本轮。",
    dispatch && kulo && "耗时可附 notice 简述下一步，静默免。",
    dispatch && kulo && "仅在其中分工，守指定和排除，勿替换。原处交付一次。",
    dispatch && "沿用本版检查，按需复核，依最新要求交付并说明限制。",
    progress && `进度读 ${directory}(action="status").member_work，不接管。review 为返工要求，缺则未知。`,
    `${kulo ? "可代管指名成员习惯" : "只管自身习惯"}，禁写全局记忆；须本轮保存/更正/遗忘回执才确认成功。`,
  ].filter(Boolean).join("\n");
}

/** Pass actual tool grants. Only an authorized Kulo root can coordinate. */
export function executionRoleGuide(canCoordinate: boolean, hasContext: boolean, own: boolean, delivery?: "on_ready" | "on_accept") {
  return [
    own ? "Work from the original request and its corrections." : "Work only on your assigned part. Return it to the coordinating execution.",
    own && canCoordinate
      ? "For collaboration, check assignments and exclusions via kulo_work(action=members). If a required member is unavailable, report blocked. Never substitute. Use delegate with member_id, goal, applicable assignment_versions and only needed materials. Use status for questions and wait to yield. End the turn on waiting=true. Review each report via inspect(task_id). For originals, batch up to 16 result_refs[].ref in prepare(inputs). Read and reuse prepared files with permitted local tools. Preparation is not review. For view_only or excerpts use inspect(task_id,asset_id,offset?,limit?) at nextOffset. Delegate only accepted current inputs. Reuse checks and address specific gaps or conflicts. For verification_gaps ask only for missing evidence. Use accept or revise with task_id and feedback. accept automatically stages originals. Omit staged_asset_ids from files."
      : "Never delegate or start another task.",
    own && canCoordinate && "Use wait(review_ids) for early decisions or downstream dependencies only. Otherwise wait for all. Blockers may wake you early. On resume or waiting=false, decide from current receipts. If substantial work remains, attach one short public notice to the first necessary status or inspect. Say what is confirmed and what comes next. Skip if quick, already announced or asked for silence. Never make a call solely for a notice.",
    own && canCoordinate && "Delegate delivery defaults to internal. Only if requested or agreed in this group, use on_ready for independent submissions or on_accept for review before posting. For simultaneous release wait for all before accepting. Inspect and accept every result. Recalculate figures from originals. Never repost member submissions. If delivery is pending after acceptance, use deliver(task_id) to retry without redoing work.",
    !own && delivery && `Your final ready tool report must include public_text and/or files marked public:true. Hub posts only that selection in your name to the original group ${delivery === "on_ready" ? "after checks" : "after acceptance"}. Keep private details in summary/deliverable. Never include paths, secrets or raw inputs.`,
    hasContext && (own
      ? "For authorized gaps use kulo_context(action=recall,query) or its history_search(query) then history_read(ref,offset?,limit?)."
      : "Use kulo_context_recall(query) for missing authorized work context."),
    "Choose checks per user requirements and execution limits. Never publish to chat or disclose private notes.",
  ].filter(Boolean).join("\n");
}
