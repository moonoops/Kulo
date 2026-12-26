import { useRef, useState } from "react";
import { Button } from "@heroui/react";
import type { StagedWorkspaceApplyResult, StagedWorkspaceDiffDetail, TicketRecord } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import { handoffLabel } from "./task-model";

export function HandoffStage({ ticket, deviceName }: { ticket: TicketRecord; deviceName?: string }) {
  const { t } = useI18n();
  const h = ticket.handoff;
  if (!h) return null;
  const evidence = h.evidence === "reviewed" ? t("负责人已复核", "Reviewed by owner")
    : h.evidence === "reported" ? t("执行者已报告，待复核", "Agent report awaiting review")
    : t("尚未验证", "Unverified");
  const detail = [
    h.stage === "running" ? undefined : h.confirmedModelId || h.executor,
    deviceName, h.reworkCount ? t("已返工一次", "Reworked once") : undefined, evidence,
  ].filter(Boolean).join(" · ");
  return <div className="flex min-w-0 flex-col gap-1 break-words" role="status">
    <span className="kulo-group-title">{handoffLabel(h)}</span>
    <span className="kulo-item-description">{detail}</span>
  </div>;
}

/** The parent unmounts the review when the generation, permission or connection changes. */
export function StagedReview({ ticket, device, blocked, refresh }: {
  ticket: TicketRecord; device: string; blocked: boolean; refresh?: () => void;
}) {
  const { t } = useI18n();
  const [diff, setDiff] = useState<StagedWorkspaceDiffDetail>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<"load" | "apply">();
  const [confirm, setConfirm] = useState(false);
  const [done, setDone] = useState(false);
  const busy = useRef(false);
  const base = "/api/tickets/" + encodeURIComponent(ticket.id) + "/staged-";
  const expectedRunEpoch = ticket.handoff?.runEpoch ?? ticket.runEpoch;
  const canApply = !ticket.readOnly && (!ticket.handoff || ticket.handoff.actions.includes("apply"));
  const inspect = async () => {
    if (blocked || busy.current) return;
    busy.current = true;
    setPending("load");
    setError(undefined);
    setDiff(undefined);
    try {
      setDiff(await rest.post<StagedWorkspaceDiffDetail>(base + "diff", { expectedRunEpoch }));
    } catch (e) {
      setError(formatRedactedError(e, t("未能查看差异", "Could not load changes")));
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  };
  const apply = async () => {
    if (blocked || busy.current || !confirm || !canApply || !diff?.digest || diff.conflictFiles.length) return;
    busy.current = true;
    setPending("apply");
    setError(undefined);
    try {
      const result = await rest.post<StagedWorkspaceApplyResult>(base + "apply", {
        expectedRunEpoch, expectedDigest: diff.digest, confirm: true,
      });
      setDone(result.cleanedUp);
      if (!result.cleanedUp) setError(t("仍有未应用的改动，请重新查看差异。", "Some changes remain. Review them again."));
    } catch (e) {
      setError(formatRedactedError(e, t("未确认应用结果，请重新查看差异。", "Could not verify the result. Review changes again.")));
    } finally {
      busy.current = false;
      setConfirm(false);
      setPending(undefined);
      setDiff(undefined);
      refresh?.();
    }
  };
  if (done) return <p role="status">{t("已应用到原目录", "Applied to the original folder")}</p>;
  const risky = [...new Set([...(diff?.sensitivePaths ?? []), ...(diff?.autoExecPaths ?? [])])];
  const count = diff && diff.added.length + diff.modified.length + diff.deleted.length + (diff.emptyDirsAdded?.length ?? 0) + (diff.emptyDirsDeleted?.length ?? 0);
  return <section className="flex min-w-0 flex-col gap-3" aria-label={t("暂存改动", "Staged changes")}>
    <div className="flex flex-wrap items-center gap-2">
      {!ticket.handoff && <span className="kulo-item-title">{t("已暂存，尚未应用", "Staged, not applied")}</span>}
      <Button size="sm" variant="secondary" isDisabled={blocked || !!pending} isPending={pending === "load"}
        onPress={() => diff ? setDiff(undefined) : void inspect()}>{diff ? t("收起差异", "Hide changes") : t("查看差异", "View changes")}</Button>
    </div>
    {error && <p className="break-words text-sm text-danger" role="alert">{error}</p>}
    {diff && <>
      <div className="text-sm">{t("新增", "Added")} {diff.added.length} · {t("修改", "Modified")} {diff.modified.length} · {t("删除", "Deleted")} {diff.deleted.length}</div>
      <pre className="scrollbar max-h-96 overflow-auto rounded-lg bg-surface-secondary p-3 text-xs" tabIndex={0}>{diff.diff || diff.unifiedPreview || [
        ...diff.added, ...diff.modified, ...diff.deleted, ...(diff.emptyDirsAdded ?? []), ...(diff.emptyDirsDeleted ?? []),
      ].join("\n")}</pre>
      {diff.truncated && <p role="status" className="text-sm text-warning">{t("仅显示部分差异。应用将包含全部改动。", "Preview truncated. Applying includes all changes.")}</p>}
      {diff.conflictFiles.length > 0 ? <p className="break-words text-sm text-warning" role="alert">{t("存在冲突，未应用", "Conflicts, not applied")} · {diff.conflictFiles.join(", ")}</p>
        : !diff.digest ? <p role="status">{t("请先升级执行设备以核对文件版本。", "Update the execution device to verify file versions.")}</p>
        : diff.hasChanges && canApply && <Button className="self-start" size="sm" isDisabled={blocked || !!pending} onPress={() => setConfirm(true)}>{t("应用到原目录", "Apply to original folder")}</Button>}
      <ConfirmDialog open={confirm} isKeyboardDismissDisabled={false} title={t("应用全部改动？", "Apply all changes?")}
        description={<div className="flex flex-col gap-2 break-words">
          <p className="[overflow-wrap:anywhere]">{device} · <bdi>{ticket.workspaceDir}</bdi></p>
          <p>{t("将向原目录写入 " + count + " 项改动。不会发布或外发。", "This writes " + count + " changes to the original folder. Nothing will be published or sent.")}</p>
          {diff.deleted.length > 0 && <p>{t("删除", "Deletions")} · {diff.deleted.join(", ")}</p>}
          {risky.length > 0 && <p className="text-warning">{t("包含敏感或可执行文件", "Includes sensitive or executable paths")} · {risky.join(", ")}</p>}
        </div>}
        status="warning" confirmLabel={t("确认应用", "Apply now")} isPending={pending === "apply"} isConfirmDisabled={blocked}
        onCancel={() => setConfirm(false)} onConfirm={() => void apply()} />
    </>}
  </section>;
}
