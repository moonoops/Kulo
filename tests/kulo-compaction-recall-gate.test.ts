import { expect, it } from "vitest";
import { shouldRecallCompactedEvidence } from "../packages/hub/src/compaction-recall.js";

it.each([
  "收到，谢谢", "继续", "好的", "稍等一下", "不用翻历史记录，只按本轮信息回答",
])("keeps %s on the zero-work path", (query) => {
  expect(shouldRecallCompactedEvidence(query)).toBe(false);
});

it.each([
  "之前为什么取消培训？",
  "这次改口的原因和取代它的条件是什么？",
  "最早那场还要办吗？原来为什么改期？",
  "继续排版",
  "沿用哪天的排期？",
])("recalls covered history for %s", (query) => {
  expect(shouldRecallCompactedEvidence(query)).toBe(true);
});
