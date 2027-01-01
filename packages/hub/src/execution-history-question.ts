export type ExecutionHistoryQuestion = { kind: "duration" | "count" | "review"; round?: number };

/** Input is the user's own normalized text, excluding reported speech,
 * quotations and code. A past-tense check must not trigger a new assignment. */
export function executionHistoryQuestion(text: string): ExecutionHistoryQuestion | undefined {
  if (/(?:预计|预估|会|将|还要|准备|打算).{0,6}(?:耗时|用时|多久)|(?:再|重新)(?:修改|做|画|交给)|\b(?:will|would|estimate)\b/iu.test(text)) return;
  const at = /第\s*(\d+|[一二三四五六七八九十])\s*[次轮版].{0,15}(?:改了|返工|问题|调整了|哪里|什么|原因)/u.exec(text);
  if (at) return { kind: "review", round: Number(at[1]) || "一二三四五六七八九十".indexOf(at[1]!) + 1 };
  if (/(?:为什[么麽]|为啥|怎么|原因).{0,16}(?:返工|打回|重做|没过|不达标)|(?:返工|打回|验收没过|不达标).{0,12}(?:原因|为什么|哪|什么|怎么|细节)|(?:哪里|哪儿).{0,8}(?:做得不好|没做好|不达标)|(?:干得|做得|有)多烂|\bwhy\b.{0,32}\b(?:rework|rejected|revisions?)\b/iu.test(text)) {
    return { kind: "review" };
  }
  if (/(?:返工|打回|重做|修改|改动|改|重画)(?:了|过)?(?:几|多少)[次轮遍版]|\bhow many\s+(?:revisions?|reworks?|iterations?)\b/iu.test(text)) {
    return { kind: "count" };
  }
  if (/(?:做|跑|等|花|用|执行|工作|处理)了(?:多久|多长时间)|多久了|(?:耗时|用时)(?:多少|多长)|\bhow long\b.{0,24}\b(?:take|took|running|working)\b/iu.test(text)) {
    return { kind: "duration" };
  }
}
