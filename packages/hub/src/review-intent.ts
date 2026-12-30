import { asRecord, readNonEmptyString } from "./core/validation.js";
import { stripJsonFence } from "./memory-helpers.js";

export const reviewInstructions = [
  'For a material conflict that independent judgment could resolve, you may return {"outcome":"needs_review","question":"specific decision and conflicting facts"}.',
  "Use this only when it could change your decision. Look up missing facts first if possible. A reviewer cannot grant permissions, take action or guess user intent.",
  "If the decision is clear, finish directly even if doing the work itself will be complex.",
].join(" ");

export function parseReviewRequest(raw: string) {
  let obj;
  try { obj = asRecord(JSON.parse(stripJsonFence(raw.trim()))); }
  catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (obj?.outcome !== "needs_review" || Object.keys(obj).length !== 2) return;
  const question = readNonEmptyString(obj.question, 800);
  if (question && !question.includes("\0")) return { question };
}
