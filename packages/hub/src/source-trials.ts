import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { parseSourceProposal, sourceCopyStatus, type SourceCopyAction, type SourceCopyStatus, sourceTrialOutcome, sourceTrialPreview, type SourceTrialCases } from "@kulo/protocol";
import { trialChannel, trialSocketPath } from "@kulo/recovery";
import { canonicalFingerprint, sha256 } from "./capability-helpers.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { evolverDraftBinding } from "./evolver-state.js";
import type { Choice, SourceTrialDecision, SpecialistCards } from "./specialist-cards.js";
import { KuloStateDoc } from "./state.js";
import { safeJsonParse } from "./core/tool-helpers.js";
import { canUseUploadSource, snapshotUploadScope } from "./upload-access.js";

type Channel = ReturnType<typeof trialChannel>;
type Run = {
  cid: number; asset?: string; name: string; cases?: SourceTrialCases; review: SourceTrialDecision; channel: Channel;
  card?: string; job?: Promise<void>; stopped?: boolean;
};
const stale = () => new KuloHttpError(409, "trial_changed", "请在原 Evolver 私聊重新核对这份方案。");
const unavailable = { status: "unavailable", message: "未取得独立控制端的预览。请检查本机控制端是否已启动，未启动试验。" };
const verdict = {
  regression: "观察到退步", incomplete: "证据不完整", retain_baseline: "保留原版", further_review: "值得再复查",
};
const interrupted = "没有取得完整试验回执，结果未知。未自动重试。";

const copyMessages: Record<SourceCopyStatus, string> = {
  original: "开发副本仍为试验前的内容，未写入。",
  copied: "已读回开发副本，本次文件与试验候选一致。未安装或重启。",
  restored: "已读回开发副本，本次文件已恢复原文。未更改运行版本。",
  changed: "开发副本、原方案或试验依据已变化，不能沿用这次核对。请先查看目前的内容。",
  cancelled: "本次变更已取消，未修改开发副本。",
  owner_unavailable: "本机未能核对身份和差异，未修改开发副本。",
  unavailable: "无法核对独立控制端的开发副本和原试验记录。请检查连接、指定目录和试验编号。",
  unknown: "未能核实开发副本的写入结果。请按原试验查询副本，系统不会自动重发。",
};
function confirmChoice(d: SourceTrialDecision): Choice {
  return !d.change ? "authorize" : d.change.action === "source_apply" ? "approve" : "rollback";
}
function copyResult(value: unknown): Pick<SourceTrialDecision, "phase" | "summary"> {
  const state = sourceCopyStatus.parse(value);
  const phase = state === "copied" || state === "restored" ? "completed" : state === "unknown" ? "interrupted"
    : state === "cancelled" ? "cancelled" : "failed";
  return { phase, summary: copyMessages[state] };
}

function projectCases(cases: SourceTrialCases): cases is string[] { return typeof cases[0] === "string"; }

function report(value: unknown, cases: SourceTrialCases): Pick<SourceTrialDecision, "phase" | "summary"> {
  const result = sourceTrialOutcome.parse(value);
  if (result.status === "owner_unavailable") return { phase: "failed", summary: "本机未能核对源码差异和本人授权，未启动试验。请检查 Kulo 桌面版的确认组件。" };
  if (result.status === "interrupted" || result.status === "failed") {
    const step = result.failedStep;
    const label = step && (projectCases(cases) ? cases[step.caseId - 1] : cases.includes(step.caseId) && "H" + step.caseId);
    if (step && !label) throw stale();
    const where = step ? `${label} ${step.arm === "A" ? "原版" : "候选"}阶段，` : "";
    return { phase: result.status, summary: where + (result.status === "interrupted" ? interrupted : "隔离试验未完成，没有可比较的结论。") };
  }
  if (result.status === "checked") {
    if (!projectCases(cases) || result.results.length !== cases.length * 2) throw stale();
    const rows = cases.map((path, i) => {
      const pair = ["A", "B"].map(arm => {
        const r = result.results.find(row => row.caseId === i + 1 && row.arm === arm);
        if (!r) throw stale();
        const counts = r.passed + r.failed + r.skipped > 0
          ? `通过 ${r.passed}，失败 ${r.failed}，跳过 ${r.skipped}` : "未运行任何测试";
        const lines = r.failedLines.length ? `（测试第 ${r.failedLines.join("、")} 行）` : "";
        return `${arm === "A" ? "原版" : "候选"}  ${counts}${lines}` + (r.success ? "" : "（测试进程未通过）");
      });
      return [path, ...pair].join("\n");
    });
    return { phase: "completed", summary: [...rows, "仅为隔离测试报告，未应用改动。"].join("\n") };
  }
  if (result.status !== "completed") return { phase: "cancelled", summary: result.status === "denied"
    ? "方案或授权与核对时不一致，试验未获准继续。" : "试验已取消或授权失效，未采纳结果。" };
  if (projectCases(cases)) throw stale();
  const { total, passed, calls, failures, outcome } = result.assessment;
  const failed = failures.map(f => `H${f.caseId} ${f.arm === "A" ? "原版" : "候选"}`);
  if (total !== cases.length * 2 || passed + failures.length !== total || new Set(failed).size !== failed.length ||
      failures.some(f => !cases.includes(f.caseId))) throw stale();
  return { phase: "completed", summary: [
    `${verdict[outcome]}。交付用例 ${cases.map(n => "H" + n).join("、")}，共通过 ${passed}/${total} 次。`,
    ...(failed.length ? [`未通过的有 ${failed.join("、")}。`] : []),
    `合成数据，脚本调用 ${calls} 次，外部推理 0 次。未应用改动。`,
  ].join("\n") };
}

export class SourceTrials {
  readonly #live = new Map<string, Run>();
  #closed = false;
  constructor(private hub: HubRuntime, private cards: SpecialistCards, private busy: () => boolean) {}

  async #binding(cid: number, asset?: string) {
    const scope = asset ? await snapshotUploadScope(this.hub.harness, BG) : undefined;
    const state = scope?.state ?? await this.hub.harness.snapshot(KuloStateDoc, BG);
    const draft = state && evolverDraftBinding(state, cid);
    if (!draft || this.#closed || this.hub.isHandoverBarrierActive || this.hub._rt.recovering) throw stale();
    if (asset && scope) {
      const grants = await this.hub.harness.snapshot(ChatAttachmentGrantsDoc, BG);
      if (!grants?.byAsset[asset]?.includes(`conversation:${cid}`)) throw stale();
      const record = this.hub.uploads.getUpload(asset)?.record;
      if (!record || record.internalOnly || canUseUploadSource(scope, record) === false) throw stale();
    }
    return draft.binding;
  }

  #proposal(asset: string) {
    const file = this.hub.uploads.getUpload(asset);
    if (!file || file.record.size > 4 * 1024 * 1024) throw stale();
    const bytes = this.hub.uploads.readUploadBytes(file), digest = sha256(bytes);
    if (file.record.sha256 !== digest) throw stale();
    // Both an exported proposal and an edited copy sent back to this chat
    // are inert input. Label the bytes we checked, never the uploader's name.
    const name = `方案 ${digest.slice(0, 12)}`;
    const proposal = parseSourceProposal(safeJsonParse<unknown>(bytes.toString("utf8"),
      () => { throw new KuloHttpError(400, "invalid_source_proposal", "请选用 Kulo 源码方案 JSON 附件。"); }));
    return { proposal, digest, name };
  }

  async completed(cid: number, id: string) {
    const d = await this.cards.sourceTrial(cid, id);
    if (d?.phase !== "completed" || !d.attachment || d.binding !== await this.#binding(cid, d.attachment.asset)) throw stale();
    const { proposal, digest } = this.#proposal(d.attachment.asset);
    if (digest !== d.attachment.digest) throw stale();
    return { proposal, digest, summary: d.summary };
  }

  async request(cid: number, sourceEntryId: number, asset: string, cases: SourceTrialCases) {
    const binding = await this.#binding(cid, asset);
    const cfg = this.hub.config.customization;
    if (!cfg) throw stale();
    const { proposal, digest, name } = this.#proposal(asset);
    const channel = trialChannel(connect(trialSocketPath(cfg.dataDir)));
    const timer = setTimeout(channel.close, 15_000);
    const session = canonicalFingerprint([cid, binding]);
    let review: SourceTrialDecision;
    try {
      channel.send({ session, round: canonicalFingerprint([session, sourceEntryId]), cases, proposal, compareBuild: true });
      const preview = await channel.read();
      if (preview && typeof preview === "object" && "status" in preview && preview.status === "preview_unavailable") {
        channel.close();
        return { status: "unavailable", message: "已连接控制端，未能生成对照预览。请核对允许的文件、源码版本和试验依赖。未启动试验。" };
      }
      const { id, expiresAt, target, source, build } = sourceTrialPreview.parse(preview);
      if (expiresAt <= Date.now() || expiresAt > Date.now() + 20 * 60_000 || this.#live.has(id)) throw stale();
      const summary = [`${name}，基线 ${source.slice(0, 12)}，隔离机 ${target}。`,
        [...new Set(proposal.edits.map(edit => edit.path))].join("\n"),
        projectCases(cases) ? "项目测试\n" + cases.join("\n") : "合成交付用例 " + cases.map(n => "H" + n).join("、"),
        `原版与候选各跑一次，共 ${cases.length * 2} 次。离线执行，需在本机核对差异，不会安装或生效。`].join("\n");
      review = { kind: "source_trial", id, phase: "review", binding, sourceEntryId, expiresAt, summary, ...(build && { build }), attachment: { asset, digest } };
    } catch {
      channel.close();
      return unavailable;
    } finally { clearTimeout(timer); }

    return this.#present({ review, cid, channel, cases, asset, name });
  }

  async sourceCopy(cid: number, sourceEntryId: number, trialId: string, action: SourceCopyAction) {
    const cfg = this.hub.config.customization;
    const trial = await this.cards.sourceTrial(cid, trialId);
    const binding = await this.#binding(cid);
    if (!cfg || trial?.phase !== "completed" || trial.change || !trial.attachment || trial.binding !== binding) throw stale();
    const session = canonicalFingerprint([cid, binding]);
    // Withdrawal only needs the controller's own backup. It must not reopen
    // an attachment that may since have been withdrawn.
    const candidate = action === "source_apply" ? await this.completed(cid, trialId) : undefined;
    const channel = trialChannel(connect(trialSocketPath(cfg.dataDir)));
    const timer = setTimeout(channel.close, 15_000);
    try {
      channel.send({ action, trialId, session, round: canonicalFingerprint([session, sourceEntryId]), proposal: candidate?.proposal });
      const preview = await channel.read();
      const status = sourceCopyStatus.safeParse(preview);
      if (status.success) {
        channel.close();
        return { status: status.data, message: copyMessages[status.data] };
      }
      const { id, expiresAt, target } = sourceTrialPreview.parse(preview);
      if (action === "source_status" || expiresAt <= Date.now() || expiresAt > Date.now() + 20 * 60_000 || this.#live.has(id)) throw stale();
      const name = `开发副本 ${target} · 方案 ${trial.attachment.digest.slice(0, 12)}`;
      const effect = candidate ? "写入这次对照中的改动" : "撤回这次写入的改动";
      const summary = [name, `仅${effect}。本机还会展示路径和完整差异，请核对后决定。不会安装、重启或发布。`,
        ...(candidate ? ["原试验记录", candidate.summary] : [])].join("\n");
      const review: SourceTrialDecision = { kind: "source_trial", id, sourceEntryId, phase: "review", expiresAt, binding,
        change: { trialId, action }, summary };
      return this.#present({ review, name, cid, channel, asset: candidate && trial.attachment.asset });
    } catch {
      channel.close();
      return { status: "unavailable", message: copyMessages.unavailable };
    } finally { clearTimeout(timer); }
  }

  async #present(run: Run) {
    const { review, channel, cid } = run;
    const change = review.change;
    this.#live.set(review.id, run);
    const expiry = setTimeout(channel.close, review.expiresAt - Date.now());
    channel.signal.addEventListener("abort", () => {
      clearTimeout(expiry);
      if (!run.job) {
        this.#live.delete(review.id);
        if (run.card) void this.hub.uiCards.settle(run.card, { status: "cancelled", resultSummary: "控制端连接已结束" })
          .catch(() => console.warn("[Evolver] Trial card expired before settlement"));
      }
    }, { once: true });
    try {
      const title = !change ? "核对这次源码试验？" : change.action === "source_apply" ? "写入开发副本？" : "撤回开发副本中的改动？";
      run.card = await this.cards.show(cid, review, title, review.summary, [confirmChoice(review), "reject"]);
      if (channel.signal.aborted) throw stale();
      if (change) return { status: "pending", change_id: review.id, message: "已请用户核对。开发副本尚未修改。" };
      return { status: "pending", trial_id: review.id, message: "已请用户核对。试验尚未开始。" };
    } catch (error) {
      channel.close();
      throw error;
    }
  }

  async status(cid: number, id: string) {
    const d = await this.cards.sourceTrial(cid, id);
    if (!d || d.binding !== await this.#binding(cid)) throw stale();
    if ((d.phase === "review" || d.phase === "running") && !this.#live.has(id)) {
      if (d.choice === "reject") return { status: "rejected" };
      return d.phase === "review" && !d.choice ? { status: "expired" } : { status: "interrupted", summary: d.change ? copyMessages.unknown : interrupted };
    }
    const result = { status: d.phase, summary: d.summary };
    if (d.phase !== "completed" || d.change) return result;
    const host = this.hub.config.customization;
    if (!host || !d.build || !d.attachment) return { ...result, running: { inputs: "unverified" } };
    const source = await this.completed(cid, id);
    const running = await (await import("./runtime-build.js")).inspectTrialBuild(host, d.build);
    if ((await this.completed(cid, id)).digest !== source.digest) throw stale();
    return { ...result, running };
  }

  async decide(d: SourceTrialDecision, cid: number, action: Choice) {
    const run = this.#live.get(d.id);
    if (!run || run.cid !== cid || run.review.binding !== await this.#binding(cid, run.asset) ||
        run.channel.signal.aborted || d.expiresAt <= Date.now()) throw stale();
    if (action === "stop" && run.job) {
      run.stopped = true;
      run.channel.close();
      return "已请求停止，不再开始下一步";
    }
    if (d.phase !== "review" || run.job) throw stale();
    if (action === "reject") {
      run.channel.send("reject");
      run.channel.close();
      return d.change ? "未授权修改开发副本" : "未授权试验";
    }
    if (action !== confirmChoice(run.review)) throw stale();
    run.job = this.#execute(run).catch(() => console.warn("[Evolver] Trial result could not be delivered"))
      .finally(() => { this.#live.delete(d.id); run.channel.close(); });
    return d.change ? "已申请本机核对，尚未修改开发副本" : "已转交独立控制端核对，未授权生效";
  }

  async #execute(run: Run) {
    const { review, channel, cid } = run;
    const summary = review.change ? `${run.name}\n等待本机确认。可在写入前停止。` : `${run.name}\n等待本机确认或隔离执行。可以停止本次试验。`;
    let result: Pick<SourceTrialDecision, "phase" | "summary">;
    try {
      run.card = await this.cards.show(cid, { ...review, phase: "running", summary }, review.change ? "核对开发副本" : "源码对照", summary, ["stop"]);
      channel.send("authorize");
      for (;;) {
        const value = await channel.read();
        if (value !== "capacity") { result = run.cases ? report(value, run.cases) : copyResult(value); break; }
        while (run.cases && this.busy()) await delay(250, undefined, { signal: channel.signal });
        if (review.binding !== await this.#binding(cid, run.asset)) throw stale();
        if (review.change?.action === "source_apply") await this.completed(cid, review.change.trialId);
        channel.send("ready");
      }
    } catch {
      result = { phase: "interrupted", summary: review.change ? copyMessages.unknown : interrupted };
    }
    if (run.stopped && !review.change) result = { phase: "cancelled", summary: "已停止接收试验结果，未采纳改动。" };
    if (this.#closed || review.binding !== await this.#binding(cid, run.asset)) return;
    result.summary = `${run.name}\n${result.summary}`;
    if (run.card) await this.hub.uiCards.settle(run.card, { status: "submitted", resultSummary: result.summary });
    await this.cards.show(cid, { ...review, ...result }, review.change ? "开发副本核对结果" : "源码试验结果", result.summary, []);
  }

  async bindingChanged() {
    for (const r of this.#live.values()) {
      const binding = await this.#binding(r.cid, r.asset).catch(() => undefined);
      if (binding !== r.review.binding) r.channel.close();
    }
  }

  async close() {
    this.#closed = true;
    const jobs = [...this.#live.values()];
    for (const run of jobs) run.channel.close();
    await Promise.all(jobs.map(r => r.job));
  }
}
