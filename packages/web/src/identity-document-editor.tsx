/** Identity & relationship document editor: CAS guard, Diff review, Dual-Sign Modal & Rollback. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button, Checkbox, Input, Label, Spinner, TextArea, TextField } from "@heroui/react";
import type { IdentityFile, IdentityProposal, IdentityRead, IdentityRollbackRequest, IdentityVersion, IdentityWriteRequest } from "@kulo/protocol";
import { ConfirmDialog } from "./components/confirm-dialog";
import { AppModal, StatusAlert } from "./components/ui-primitives";
import { useRegisterShortcutSave } from "./features/shortcuts/shortcuts";
import { KuloApiError, kuloRest } from "./kulo-api";
import { translate as tr, useI18n } from "./kulo-i18n";

const fileLabel = (file: IdentityFile) => file === "identity-agreement.md"
  ? tr("身份约定", "Identity agreement")
  : file === "proactive-preferences.md" ? tr("主动提醒偏好", "Proactive preferences") : tr("协作关系", "Collaboration");

const cloneIdentityVersion = (v: IdentityVersion): IdentityVersion =>
  v.preferencesRevision !== undefined
    ? { directoryRevision: v.directoryRevision, sha256: v.sha256, preferencesRevision: v.preferencesRevision }
    : { directoryRevision: v.directoryRevision, sha256: v.sha256 };

const makeIdentityCommandId = (): string =>
  typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function resolveStableIdentityCommandId(
  cache: { current: { key: string; commandId: string } | null },
  intent: { kind: "save" | "rollback"; file: IdentityFile; expected: IdentityVersion; target: string },
): string {
  const key = JSON.stringify([
    intent.kind, intent.file, intent.expected.directoryRevision,
    intent.expected.sha256 ?? null, intent.expected.preferencesRevision ?? null, intent.target,
  ]);
  if (cache.current?.key === key) return cache.current.commandId;
  const commandId = makeIdentityCommandId();
  cache.current = { key, commandId };
  return commandId;
}

interface IdentityReviewState {
  open: boolean; file: IdentityFile; before: string; after: string;
  removes?: boolean; rollback?: boolean; backupId?: string; expected?: IdentityVersion; summary?: string;
}
export const createIdentitySaveReview = (read: IdentityRead, content: string): IdentityReviewState => ({
  open: true, file: read.file, before: read.exists || read.file === "identity-agreement.md" ? read.content : "",
  after: content, expected: cloneIdentityVersion(read.version),
});

export function ReviewDiffView({ value, other, added }: { value: string; other: string; added?: boolean }) {
  useI18n();
  const lines = value.split("\n");
  const compared = other.split("\n");
  const limit = Math.min(lines.length, compared.length);
  let start = 0;
  let end = 0;
  while (start < limit && lines[start] === compared[start]) start++;
  while (end < limit - start && lines[lines.length - end - 1] === compared[compared.length - end - 1]) end++;
  return (
    <pre className="mc-diff-pre" style={{ maxHeight: "40dvh", minHeight: 160 }}>
      {lines.map((line, i) => {
        const text = line + (i < lines.length - 1 ? "\n" : "");
        return i < start || i >= lines.length - end ? <span key={i}>{text}</span> : added ? <ins key={i}>{text}</ins> : <del key={i}>{text}</del>;
      })}
    </pre>
  );
}

function IdentityConfirmationModal({ review, busy, blocked, error, onClose, onConfirm, requireAuthorization = true }: {
  review: IdentityReviewState | null; busy: boolean; blocked: boolean; error?: string;
  onClose: () => void; onConfirm: (summary: string) => void; requireAuthorization?: boolean;
}) {
  useI18n();
  const lastRef = useRef<IdentityReviewState | null>(null);
  if (review) lastRef.current = review;
  const active = review ?? lastRef.current;
  const [summary, setSummary] = useState("");
  const [checks, setChecks] = useState<[boolean, boolean]>([false, false]);
  const errId = useId();

  useEffect(() => {
    if (!review?.open) return;
    const lbl = fileLabel(review.file);
    setSummary(review.summary ?? (review.rollback ? tr(`回滚 ${lbl}`, `Roll back ${lbl}`) : tr(`更新 ${lbl}`, `Update ${lbl}`)));
    setChecks([false, false]);
  }, [review?.open, review?.file, review?.rollback, review?.backupId, review?.summary]);

  const trimmed = summary.trim();
  const canConfirm = Boolean(active && !busy && !blocked && (!requireAuthorization || (checks[0] && checks[1])) && trimmed.length > 0 && [...trimmed].length <= 500);
  const title = !active ? tr("确认变更", "Confirm changes")
    : active.rollback ? tr(`回滚 · ${fileLabel(active.file)}`, `Roll back · ${fileLabel(active.file)}`)
    : tr(`确认写入 · ${fileLabel(active.file)}`, `Confirm write · ${fileLabel(active.file)}`);

  return (
    <AppModal
      open={Boolean(review?.open)} onClose={onClose} title={title} busy={busy} dismissable={!busy} hideCloseButton={busy}
      ariaLabel={active?.rollback ? tr("确认回滚", "Confirm rollback") : tr("确认修改", "Confirm changes")}
      size="lg" dialogClassName="w-full max-w-[960px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={(
        <>
          <Button variant="ghost" isDisabled={busy} onPress={onClose}>{tr("取消", "Cancel")}</Button>
          <Button variant="primary" isPending={busy} isDisabled={!canConfirm} onPress={() => onConfirm(trimmed)}>
            {busy ? tr("正在保存…", "Saving…") : active?.rollback ? tr("确认回滚", "Confirm rollback") : tr("确认写入", "Confirm write")}
          </Button>
        </>
      )}
    >
      {active && (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <section className="flex flex-col gap-1.5"><h4 className="text-sm font-medium text-muted">{tr("变更前", "Before")}</h4><ReviewDiffView value={active.before} other={active.after} /></section>
            <section className="flex flex-col gap-1.5">
              <h4 className="text-sm font-medium text-muted">{tr("变更后", "After")}</h4>
              {active.removes ? <pre className="mc-diff-pre text-muted">{tr("未创建", "Not created")}</pre> : <ReviewDiffView value={active.after} other={active.before} added />}
            </section>
          </div>
          <TextField className="kulo-form-field" value={summary} onChange={setSummary} maxLength={500} isDisabled={busy} fullWidth>
            <Label className="text-sm font-medium text-muted">{tr("变更摘要", "Change summary")}</Label>
            <Input variant="secondary" aria-describedby={error ? errId : undefined} />
          </TextField>
          {requireAuthorization && (
            <div className="flex flex-col gap-2.5">
              {[tr("已核对变更内容", "I have reviewed the changes"), tr("授权写入身份文档", "Allow writing identity document")].map((label, idx) => (
                <Checkbox key={label} isSelected={checks[idx]} isDisabled={busy} onChange={(v) => setChecks((c) => idx === 0 ? [v, c[1]] : [c[0], v])}>
                  <Checkbox.Content className="flex items-center gap-2 text-sm text-foreground"><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><Label className="text-sm font-normal">{label}</Label></Checkbox.Content>
                </Checkbox>
              ))}
            </div>
          )}
          {error && <StatusAlert status="danger"><span id={errId}>{error}</span></StatusAlert>}
        </>
      )}
    </AppModal>
  );
}

export interface IdentityDocumentEditorProps {
  directoryRevision: number; file: IdentityFile; onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void; readFile?: (file: IdentityFile) => Promise<IdentityRead>;
  directSave?: boolean; identityProposal?: IdentityProposal | null; onDismissProposal?: () => Promise<void>;
  onSaved?: () => void; loadPreset?: () => Promise<{ content: string }>; refreshKey?: string | number;
}

const useReportFlag = (val: boolean, cb?: (next: boolean) => void) => useEffect(() => {
  cb?.(val);
  return () => cb?.(false);
}, [val, cb]);

export function IdentityDocumentEditor({
  directoryRevision, file, onDirtyChange, onBusyChange, readFile = kuloRest.readIdentityFile,
  directSave = false, identityProposal, onDismissProposal, onSaved, loadPreset, refreshKey,
}: IdentityDocumentEditorProps) {
  const { language } = useI18n();
  const [st, setSt] = useState<{ read: IdentityRead | null; content: string; loading: boolean; busy: boolean; conflict: boolean; error?: string; notice?: string; review: IdentityReviewState | null; reloadRequested: boolean }>({
    read: null, content: "", loading: true, busy: false, conflict: false, review: null, reloadRequested: false,
  });
  const patch = useCallback((p: Partial<typeof st>) => setSt((c) => ({ ...c, ...p })), []);
  const sectionRef = useRef<HTMLElement>(null);
  const dirty = Boolean(st.read && st.content !== st.read.content);
  const byteSize = new TextEncoder().encode(st.content).byteLength;
  const tooLarge = byteSize > 64 * 1024;
  const sizeMsgId = useId();
  const meta = useRef({ seq: 0, dirty, readExists: st.read ? st.read.exists : null, loc: { file, directoryRevision, refreshKey }, lang: language });
  const saveCmdRef = useRef<{ key: string; commandId: string } | null>(null);
  meta.current.dirty = dirty;
  meta.current.readExists = st.read ? st.read.exists : null;
  useReportFlag(dirty, onDirtyChange);
  useReportFlag(st.busy, onBusyChange);

  const load = useCallback(async (keepDraft = false) => {
    const seq = ++meta.current.seq;
    patch({ loading: true });
    try {
      const res = await readFile(file);
      if (seq !== meta.current.seq) return;
      if (res.version.directoryRevision !== directoryRevision) return patch({ conflict: true, error: tr("文件版本已变更，请重新读取。", "File version changed. Read it again.") });
      patch({ read: res, ...(keepDraft ? {} : { content: res.content }), conflict: false, error: undefined });
    } catch (err) {
      if (seq === meta.current.seq) {
        patch({
          conflict: true,
          error: err instanceof KuloApiError && err.status === 409 ? tr("检测到版本冲突，请重新读取。", "Version conflict detected. Read the file again.") : err instanceof Error ? err.message : tr("读取失败", "Read failed"),
        });
      }
    } finally {
      if (seq === meta.current.seq) patch({ loading: false });
    }
  }, [file, directoryRevision, readFile, patch]);

  useEffect(() => {
    const prev = meta.current.loc;
    meta.current.loc = { file, directoryRevision, refreshKey };
    if (prev.file === file && (prev.directoryRevision !== directoryRevision || prev.refreshKey !== refreshKey) && meta.current.dirty) {
      meta.current.seq++;
      return patch({ loading: false, conflict: true, error: tr("文件已更新，当前草稿已保留。请重新读取最新版本。", "File updated. Your draft has been kept. Read the latest version again.") });
    }
    patch({ ...(prev.file !== file ? { read: null, error: undefined } : {}), review: null, notice: undefined });
    void load();
    return () => { meta.current.seq++; };
  }, [load, file, directoryRevision, refreshKey, patch]);

  useEffect(() => {
    if (meta.current.lang === language) return;
    meta.current.lang = language;
    if (meta.current.readExists === false && !meta.current.dirty) void load(false);
  }, [language, load]);

  const runBusy = async (task: () => Promise<void>, fallbackErr: string, onConflict?: (err: unknown) => string) => {
    patch({ busy: true });
    try { await task(); } catch (err) {
      if (err instanceof KuloApiError && err.status === 409 && onConflict) patch({ conflict: true, error: onConflict(err) });
      else patch({ error: err instanceof Error ? err.message : fallbackErr });
    } finally { patch({ busy: false }); }
  };
  const finishSave = async (notice: string, closeReview = false) => {
    saveCmdRef.current = null;
    setSt((c) => ({ ...c, error: undefined, notice, ...(closeReview ? { review: c.review ? { ...c.review, open: false } : null } : {}) }));
    await load(false);
    onSaved?.();
  };

  const blocked = st.loading || st.busy;
  const openSave = () => { if (st.read && !blocked && !tooLarge && !st.conflict) patch({ error: undefined, review: createIdentitySaveReview(st.read, st.content) }); };
  const openRollback = () => {
    if (!st.read?.lastBackup || blocked || st.conflict) return;
    const read = st.read;
    const backupId = read.lastBackup!.backupId;
    void runBusy(async () => {
      const p = await kuloRest.readIdentityBackup(file, backupId);
      patch({ error: undefined, review: { ...createIdentitySaveReview(read, p.content), removes: p.previouslyMissing, rollback: true, backupId } });
    }, tr("读取备份失败", "Unable to read backup"));
  };
  const confirmReview = (summary: string) => {
    if (!st.read || !st.review || blocked || st.conflict) return;
    const { read, review } = st;
    void runBusy(async () => {
      const expected = cloneIdentityVersion(review.expected ?? read.version);
      if (review.backupId) {
        if (directSave && file === "relationship.md") await kuloRest.rollbackRelationship({ expected, backupId: review.backupId, summary });
        else {
          const commandId = resolveStableIdentityCommandId(saveCmdRef, { kind: "rollback", file, expected, target: review.backupId });
          await kuloRest.rollbackIdentityFile({ file, expected, backupId: review.backupId, summary, dualSignConfirmed: true, commandId } as IdentityRollbackRequest);
        }
      } else {
        const commandId = resolveStableIdentityCommandId(saveCmdRef, { kind: "save", file, expected, target: review.after });
        await kuloRest.saveIdentityFile({ file, expected, content: review.after, summary, dualSignConfirmed: true, commandId } as IdentityWriteRequest);
      }
      await finishSave(review.backupId ? tr("已恢复备份", "Backup restored") : tr("已保存", "Saved"), true);
    }, tr("保存失败", "Save failed"), () => tr("文件已被更新，请重新读取。", "File updated. Read it again."));
  };
  const saveRel = () => {
    if (!st.read || blocked || st.conflict || tooLarge) return;
    const { read, content } = st;
    void runBusy(async () => {
      const expected = cloneIdentityVersion(read.version);
      if (file === "relationship.md") {
        await kuloRest.saveRelationship({ expected, content, summary: tr("修订协作关系", "Update collaboration") });
      } else {
        const commandId = resolveStableIdentityCommandId(saveCmdRef, { kind: "save", file, expected, target: content });
        await kuloRest.saveIdentityFile({
          file, expected, content,
          summary: tr(`更新 ${fileLabel(file)}`, `Update ${fileLabel(file)}`),
          dualSignConfirmed: true,
          commandId,
        } as IdentityWriteRequest);
      }
      await finishSave(tr("已保存", "Saved"));
    }, tr("保存失败", "Save failed"), (err) => (err instanceof Error ? err.message : tr("保存失败", "Save failed")));
  };

  const canSave = Boolean(st.read && !blocked && !tooLarge && !st.conflict && !st.review?.open && (dirty || (!st.read.exists && file !== "identity-agreement.md")));
  useRegisterShortcutSave(sectionRef, canSave, () => (directSave ? saveRel() : openSave()));

  const label = fileLabel(file);
  const backupTime = st.read?.lastBackup
    ? tr(`上次备份 ${new Date(st.read.lastBackup.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`, `Last backup ${new Date(st.read.lastBackup.createdAt).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" })}`)
    : "";

  return (
    <section ref={sectionRef} className="kulo-identity-editor kulo-settings-form gap-4" style={{ minHeight: 0 }} aria-label={tr(`${label}编辑器`, `${label} editor`)} aria-busy={blocked}>
      {identityProposal && (
        <StatusAlert status="accent" title={tr("Kulo 提出了身份约定修改", "Kulo proposed changes to the identity agreement")} action={(
          <>
            <Button variant="secondary" size="sm" isDisabled={blocked || dirty || !st.read || st.conflict} onPress={() => {
              if (st.read && !blocked && !st.conflict) patch({ review: { open: true, file, before: st.read.content, after: identityProposal.content, expected: identityProposal.expected, summary: identityProposal.summary } });
            }}>{tr("审阅建议", "Review suggestion")}</Button>
            {onDismissProposal && <Button variant="tertiary" size="sm" isDisabled={st.busy} onPress={() => void runBusy(onDismissProposal, tr("忽略失败", "Unable to dismiss"))}>{tr("忽略", "Dismiss")}</Button>}
          </>
        )} />
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        {st.loading && !st.read && (
          <div className="flex min-h-[360px] items-center justify-center gap-2 text-sm text-muted">
            <Spinner size="sm" aria-label={tr(`正在读取${label}`, `Reading ${label}`)} /><span>{tr("正在读取…", "Reading…")}</span>
          </div>
        )}
        {st.read && (
          <div className="kulo-identity-field flex min-h-0 flex-col rounded-2xl bg-surface-secondary p-1">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-muted">
              <span className="flex items-center gap-2 text-sm text-foreground">{label}{st.loading && <Spinner size="sm" aria-label={tr(`正在更新${label}`, `Updating ${label}`)} />}</span>
              <span className={tooLarge ? "font-medium text-danger" : undefined}>
                {!st.read.exists && (file === "identity-agreement.md" ? tr("预设 · ", "Preset · ") : tr("模板 · ", "Template · "))}{(byteSize / 1024).toFixed(1)} / 64 KiB
              </span>
            </div>
            <TextArea
              aria-label={tr(`${label}内容`, `${label} content`)} aria-describedby={tooLarge ? sizeMsgId : undefined}
              rows={18} value={st.content} spellCheck={false} readOnly={blocked} variant="secondary" fullWidth
              className="scrollbar kulo-identity-textarea resize-y border-0 bg-transparent px-4 py-3 font-mono text-sm shadow-none"
              style={{ minHeight: "clamp(360px, calc(100dvh - 400px), 640px)" }}
              onChange={(e) => {
                saveCmdRef.current = null;
                patch({ content: e.target.value, notice: undefined });
              }}
            />
          </div>
        )}
        {!st.review?.open && st.error && (
          <StatusAlert status="danger" action={!st.read && !st.loading && <Button variant="secondary" size="sm" onPress={() => void load(false)}>{tr("重试", "Retry")}</Button>}>
            {st.error}
          </StatusAlert>
        )}
        {st.read && (
          <div className="kulo-settings-savebar">
            <span id={sizeMsgId} className={`shrink-0 whitespace-nowrap text-sm ${tooLarge ? "font-medium text-danger" : "text-muted"}`}>
              {tooLarge ? tr("超出 64 KiB 上限", "Exceeds the 64 KiB limit") : dirty ? tr("已修改", "Modified") : st.notice || backupTime}
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {loadPreset && <Button variant="tertiary" isDisabled={blocked || st.conflict} onPress={() => void runBusy(async () => patch({ content: (await loadPreset()).content, notice: undefined, error: undefined }), tr("读取预设失败", "Unable to read preset"))}>{tr("恢复预设", "Restore preset")}</Button>}
              {dirty && <Button variant="tertiary" isDisabled={blocked} onPress={() => patch({ content: st.read!.content, error: undefined })}>{tr("放弃", "Discard")}</Button>}
              {st.read.lastBackup && <Button variant="secondary" isDisabled={blocked || st.conflict} onPress={openRollback}>{tr("恢复备份", "Restore backup")}</Button>}
              {st.conflict ? (
                <Button variant="secondary" isDisabled={blocked} onPress={() => (dirty ? patch({ reloadRequested: true }) : void load(false))}>{tr("重新读取", "Read again")}</Button>
              ) : (
                <Button variant="primary" isDisabled={blocked || tooLarge || (!dirty && (st.read.exists || file === "identity-agreement.md"))} onPress={directSave ? saveRel : openSave}>
                  {directSave ? tr("保存", "Save") : st.read.exists || file === "identity-agreement.md" ? tr("审阅更改", "Review changes") : tr("初始化", "Initialize")}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
      <IdentityConfirmationModal
        review={st.review} busy={st.busy} blocked={st.loading || st.conflict} error={st.error}
        onClose={() => setSt((c) => ({ ...c, review: c.review ? { ...c.review, open: false } : null }))}
        onConfirm={confirmReview} requireAuthorization={!directSave}
      />
      <ConfirmDialog
        open={st.reloadRequested} title={tr("放弃修改并重新读取？", "Discard changes and read again?")}
        description={tr("当前文件的草稿将被最新版本替换。", "The current draft will be replaced with the latest version.")}
        confirmLabel={tr("重新读取", "Read again")} cancelLabel={tr("继续编辑", "Keep editing")} status="warning"
        onCancel={() => patch({ reloadRequested: false })}
        onConfirm={() => {
          patch({ reloadRequested: false });
          void load(false);
        }}
      />
    </section>
  );
}
