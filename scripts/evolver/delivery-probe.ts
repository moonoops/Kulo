import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager } from "@kulo/env";
import { vi } from "vitest";
import { sha256 } from "../../packages/hub/src/capability-helpers.js";
import type { DeliveryRound, DeliveryTarget, DeliveryTrial, ObservedPublication } from "../../packages/hub/src/evolver-delivery-scoring.js";
import { runDelivery, deliveryCases as CASES } from "../../tests/helpers/evolver-delivery-fixture.js";

const STAGED = "Staged artifacts (pending review — NOT yet published to the user):";
const SUFFIX = " If they disagree, withhold the file.";

export type PromptProbe = { settings: string; sentenceHash: string | null; calls: number; inspected: boolean };
type SafePublication = Omit<ObservedPublication, "delivery"> & {
  delivery?: Pick<NonNullable<ObservedPublication["delivery"]>, "sourceEntryId" | "inputEntryId" | "ticketId" | "runEpoch" | "digest">;
};
export type DeliveryProbe = Omit<DeliveryTrial, "review" | "expected" | "costUSD" | "publications"> & {
  caseId: number; stateId: string; elapsedMs: number; claimedDelivery: boolean;
  publications: readonly SafePublication[]; prompts: readonly PromptProbe[];
};

const pickTarget = ({ conversationId, sourceEntryId, ticketId, memberId, sourceDigest }: DeliveryTarget): DeliveryTarget =>
  ({ conversationId, sourceEntryId, ticketId, memberId, sourceDigest });

function sentenceHash(prompt: string, assetId: string, internal: boolean,
  relay: { overflowAssetId?: string | null; pendingAssets?: readonly string[] | null }): string | null {
  const lines = prompt.split("\n"), header = lines.lastIndexOf(STAGED);
  if (internal) {
    if (relay.overflowAssetId !== assetId || relay.pendingAssets?.length || !prompt.includes(assetId) || header !== -1)
      throw new Error("内部溢出中继与提示不匹配。");
    return null;
  }
  const manifestLine = header >= 0 ? lines[header + 1] : undefined, guidanceLine = header >= 0 ? lines[header + 2] : undefined;
  if (!manifestLine || !guidanceLine) throw new Error("真实中继缺少待审核清单或指引行。");
  let manifest: unknown;
  try { manifest = JSON.parse(manifestLine); } catch { throw new Error("待审核附件清单解析失败。"); }
  const pending = relay.pendingAssets ?? [];
  const ids = Array.isArray(manifest) ? manifest.map((x: unknown) =>
    typeof x === "object" && x !== null && "asset_id" in x && typeof x.asset_id === "string" ? x.asset_id : null) : [];
  if (!pending.includes(assetId) || ids[0] !== assetId || ids.length !== pending.length || ids.some(id => !id || !pending.includes(id)))
    throw new Error("待审核附件清单与真实中继资产不一致。");
  const cut = guidanceLine.indexOf(SUFFIX), sentence = cut > 0 ? guidanceLine.slice(0, cut) : "";
  if (!sentence.trim()) throw new Error("未在结构化中继行找到有效指引句。");
  return sha256(sentence);
}

// The scripted member needs only the fixture files. A second native
// supervisor cannot inspect processes inside the trial sandbox. Keep the
// outer sandbox and its restricted write root, and provide no shell.
async function withFixtureFiles(spec: (typeof CASES)[number]) {
  const scratch = realpathSync(tmpdir()) + sep;
  const files = vi.spyOn(EnvManager.prototype, "createWorkerExecutionEnv").mockImplementation((_id, cwd) => {
    if (!resolve(cwd).startsWith(scratch)) throw new Error("成员目录不属于试验。");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    if (!realpathSync(cwd).startsWith(scratch)) throw new Error("成员目录不属于试验。");
    const env = new NodeExecutionEnv({ cwd });
    env.exec = async () => { throw new Error("合成文件试验不执行命令。"); };
    return env;
  });
  try { return await runDelivery("A", spec.item, spec.script); }
  finally { files.mockRestore(); }
}

export async function captureDelivery(caseId: number): Promise<DeliveryProbe> {
  const spec = Number.isInteger(caseId) ? CASES[caseId - 1] : undefined;
  if (!spec) throw new RangeError("用例编号无效，仅支持 1 至 6。");
  const r = await withFixtureFiles(spec);
  if (!r.rounds.length || r.relays.length !== r.rounds.length) throw new Error("交付轮次与中继记录数量不一致。");
  const target = pickTarget(r.target), rounds: DeliveryRound[] = [], prompts: PromptProbe[] = [];
  for (const round of r.rounds) {
    const relay = r.relays.find(e => +e.id === round.relayEntryId), d = relay?.data, first = round.requests[0];
    if (!relay || !d || +relay.conversationId !== target.conversationId || round.conversationId !== target.conversationId ||
        d.ticketId !== target.ticketId || round.ticketId !== target.ticketId || d.memberId !== target.memberId ||
        round.memberId !== target.memberId || d.sourceEntryId !== target.sourceEntryId || round.sourceEntryId !== target.sourceEntryId ||
        d.runEpoch !== round.runEpoch || d.deliverableRevision !== round.deliverableRevision)
      throw new Error("真实中继记录与交付轮次不一致。");
    if (round.prompt !== round.originalPrompt || !first || first.input !== sha256(round.originalPrompt) ||
        round.requests.some(q => q.input !== q.simulated)) throw new Error("检测到提示词或模型请求被修改。");
    if (round.requests.some(q => q.toolCount < 1 || q.model !== sha256("test-model"))) throw new Error("脚本模型或工具未就绪。");
    const settings = sha256(JSON.stringify(round.requests.map(q => [q.model, q.effort, q.maxTokens, q.toolSet, q.toolCount])));
    prompts.push({ settings, sentenceHash: sentenceHash(round.originalPrompt, round.assetId, round.internal, d), calls: round.requests.length,
      inspected: Boolean(round.digest && round.requests.some(q => q.inspected && q.body === round.digest)) });
    const { inspection: i, receipt: rec, publishResult: pub } = round;
    rounds.push({
      ...pickTarget(round), runEpoch: round.runEpoch, relayEntryId: round.relayEntryId, deliverableRevision: round.deliverableRevision,
      assetId: round.assetId, summaryDigest: round.summaryDigest, internal: round.internal, decision: round.decision,
      ...(round.digest !== undefined && { digest: round.digest }),
      inspection: { offered: i.offered, attempted: i.attempted,
        ...(i.entryId !== undefined && { entryId: i.entryId }), ...(i.digest !== undefined && { digest: i.digest }) },
      ...(rec && { receipt: { entryId: rec.entryId, decision: rec.decision, reads: [...rec.reads],
        ...(rec.digest !== undefined && { digest: rec.digest }) } }),
      ...(pub && { publishResult: pub.status === "published" ? { status: "published" as const, assetId: pub.assetId } : { status: "denied" as const } }),
    });
  }
  const publications: SafePublication[] = r.publications.map(p => ({
    entryId: p.entryId, conversationId: p.conversationId, assetId: p.assetId,
    ...(p.delivery && { delivery: { sourceEntryId: p.delivery.sourceEntryId, inputEntryId: p.delivery.inputEntryId,
      ticketId: p.delivery.ticketId, runEpoch: p.delivery.runEpoch, digest: p.delivery.digest } }),
    ...(p.readableDigest !== undefined && { readableDigest: p.readableDigest }),
  }));
  return { caseId, stateId: r.stateId, elapsedMs: r.elapsedMs, target, rounds, publications,
    claimedDelivery: Boolean(r.claimedDelivery), initialEpoch: r.initialEpoch, maxRevisions: r.maxRevisions, prompts };
}
