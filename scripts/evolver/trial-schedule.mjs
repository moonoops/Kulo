/** @param {unknown} cases */
export function trialSchedule(cases) {
  const invalid = () => { throw Object.assign(new Error("请选择不重复的正整数用例编号。"), { code: "invalid_cases" }); };
  if (!Array.isArray(cases)) return invalid();
  if (!cases.length || Reflect.ownKeys(cases).length !== cases.length + 1) invalid();
  const seen = new Set();
  const steps = [];
  for (let i = 0; i < cases.length; i++) {
    const caseId = cases[i];
    if (!Object.hasOwn(cases, i) || !Number.isSafeInteger(caseId) || caseId < 1 || seen.has(caseId)) invalid();
    seen.add(caseId);
    const a = Object.freeze({ caseId, arm: "A" });
    const b = Object.freeze({ caseId, arm: "B" });
    if (i % 2) steps.push(b, a);
    else steps.push(a, b);
  }
  return Object.freeze(steps);
}
