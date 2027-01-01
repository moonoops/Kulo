import { allToolResults, collectContextTools, reportTurn, toolResultText, toolTurn, type ScriptedFn } from "./hub-harness.js";

/** Drive an actual private assignment through the Hub, including owner wake
 * and verification. A member acting in its own conversation reports directly. */
export function assignmentWorker(
  target: () => string, goal: string, summary: string,
  revisions: readonly string[] = [],
): ScriptedFn {
  let step = 0, taskId = "", review = 0;
  return ctx => {
    if (!collectContextTools(ctx).has("kulo_work")) return reportTurn(summary);
    switch (step++) {
      case 0: return toolTurn("kulo_work", { action: "delegate", member_id: target(), goal });
      case 1:
        if (!taskId) taskId = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1))).task_id;
        return toolTurn("kulo_work", { action: "wait" });
      case 2: return toolTurn("kulo_work", { action: "inspect", task_id: taskId });
      case 3:
        if (review < revisions.length) {
          step = 1;
          return toolTurn("kulo_work", { action: "revise", task_id: taskId, feedback: revisions[review++] });
        }
        return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "已按约定核对结果。" });
      default: return reportTurn("已核对成果，检查完成。");
    }
  };
}
