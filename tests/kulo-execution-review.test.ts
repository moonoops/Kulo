import { expect, it } from "vitest";
import type { TicketRecord } from "@kulo/protocol";
import { verifyCustomCriterionEvidence } from "../packages/hub/src/work-verification.js";
import { reviewDiff, revisionEvidence } from "../packages/hub/src/execution-review.js";

it("recognizes concrete syntax evidence for a syntax-scoped code check without substituting for stricter tools", () => {
  const verify = (spec: string, evidence: string) => verifyCustomCriterionEvidence("c1", spec, [evidence]).status;
  const scoped = "完成代码检查（无语法/运行时报错、无外链依赖）及关键帧视觉与布局校验后提交。";
  const actual = "真实浏览器已加载页面。静态与离线自检，JS 语法校验通过；无外链 URL。";
  expect(verify(scoped, actual)).toBe("passed");
  for (const spec of ["完成代码检查", "完成静态检查及语法检查", "完成代码检查（含语法、eslint）",
    scoped + "还要通过单元测试", scoped + "并通过类型检查"]) {
    expect(verify(spec, actual), spec).not.toBe("passed");
  }
  for (const mismatch of ["计划完成语法校验", "未通过 JS 语法校验", "JS 语法校验未通过", "只有浏览器检查通过", "验收要求：JS 语法校验通过"]) {
    expect(verify(scoped, mismatch), mismatch).not.toBe("passed");
  }
});

const child = (): TicketRecord => ({
  id: "T1", projectId: "p", directoryId: "d", grantRevision: 1, runEpoch: 1, status: "ready",
  latestReport: {state:"ready",summary:"绿色鹈鹕",at:1},
  executionRoute:{version:1,kind:"assignment",revision:1,parentId:"T0",parentEpoch:1},
}) as TicketRecord;

it("does not buy another retry with punctuation, a new epoch or an unchanged result", () => {
  const t = child(), uploads = { getUpload: () => null };
  const route = t.executionRoute!;
  if (route.kind !== "assignment") throw new Error("expected assignment");
  const evidence = revisionEvidence(t, "修改脚踏！", uploads, 1);
  route.history = [{runEpoch:1, key:"k", outcome:"revise", feedback:"修改脚踏！", at:1, evidence}];
  t.runEpoch++;
  t.latestReport!.at++;
  expect(() => revisionEvidence(t,"修改 脚踏。",uploads,2)).toThrow("进展");
  expect(revisionEvidence(t,"补充夜景",uploads,2)).toBe(evidence);
  route.history.push({...route.history[0]!, feedback:"补充夜景"});
  expect(() => revisionEvidence(t,"再试一次",uploads,3)).toThrow("进展");
  t.latestReport!.summary="完成夜景";
  expect(revisionEvidence(t,"修复暂停",uploads,4)).not.toBe(evidence);
  expect(() => revisionEvidence({...t,recovery:{state:"exhausted",deadlineAt:2} as never},"修复",uploads,5)).toThrow("资源");
});

it("only offers bounded, redacted diff evidence from the same authorized workspace", () => {
  const t = child(), p = {...child(), id:"T0"};
  const diff={hasChanges:true,added:["a"],modified:[],deleted:[],conflictFiles:[],unifiedPreview:"private"+ "a".repeat(9000),truncated:false};
  t.workspaceStaging={mode:"staged",stagedDiff:diff};
  const read = () => reviewDiff(p,t,v=>v.replace("private",""));
  expect(read()).toMatchObject({added:1,preview:"a".repeat(8000),truncated:true});
  expect(() => revisionEvidence(t,"修改",{getUpload:()=>null},1)).toThrow("待确认");
  t.workspaceStaging.stagedDiff!.sensitivePaths=["a"];
  expect(read()).toMatchObject({withheld:true});
  expect(read()?.preview).toBeUndefined();
  p.projectId="other";
  expect(read()).toBeUndefined();
});
