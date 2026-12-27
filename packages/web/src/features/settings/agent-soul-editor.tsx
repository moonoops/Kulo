import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type { SoulProposal, IdentityRead, IdentityVersion } from "@kulo/protocol";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";

const SOUL_FILE = "SOUL.md" as const;
const MAX_SOUL_BYTES = 64 * 1024;

const cloneVersion = (v: IdentityVersion): IdentityVersion => ({
  directoryRevision: v.directoryRevision,
  sha256: v.sha256,
});

const makeCommandId = (): string =>
  typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `soul-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function resolveSoulCommandId(
  cache: { current: { key: string; commandId: string } | null },
  intent: { kind: "save" | "rollback"; expected: IdentityVersion; target: string },
): string {
  const key = JSON.stringify([intent.kind, intent.expected.directoryRevision, intent.expected.sha256 ?? null, intent.target]);
  if (cache.current?.key === key) return cache.current.commandId;
  const commandId = makeCommandId();
  cache.current = { key, commandId };
  return commandId;
}

interface SoulReviewState {
  kind: "proposal" | "rollback";
  before: string;
  after: string;
  expected: IdentityVersion;
  summary: string;
  backupId?: string;
  removes?: boolean;
}

export interface KuloSoulController {
  read: IdentityRead | null;
  draft: string;
  loading: boolean;
  busy: boolean;
  error?: string;
  conflict: boolean;
  dirty: boolean;
  tooLarge: boolean;
  proposal: SoulProposal | null;
  review: SoulReviewState | null;
  setDraft: (value: string) => void;
  setError: (value?: string) => void;
  reload: () => Promise<void>;
  save: () => Promise<{ ok: true } | { ok: false; message: string; conflict: boolean }>;
  restoreDefault: () => Promise<void>;
  openBackupRollback: () => Promise<void>;
  openProposalReview: () => void;
  closeReview: () => void;
  confirmReview: () => Promise<void>;
  dismissProposal: () => Promise<void>;
}

export function useKuloSoul(enabled: boolean, connected: boolean, directoryRevision: number): KuloSoulController {
  const { t } = useI18n();
  const [read, setRead] = useState<IdentityRead | null>(null);
  const [draft, setDraftState] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [proposal, setProposal] = useState<SoulProposal | null>(null);
  const [review, setReview] = useState<SoulReviewState | null>(null);
  const cmdCache = useRef<{ key: string; commandId: string } | null>(null);

  const dirty = Boolean(read && draft !== read.content);
  const tooLarge = new TextEncoder().encode(draft).byteLength > MAX_SOUL_BYTES;

  const reload = useCallback(async () => {
    if (!enabled || !connected) return;
    setLoading(true);
    try {
      const [soulRead, snap] = await Promise.all([
        kuloRest.readSoul(),
        kuloRest.getPersonality(),
      ]);
      setRead(soulRead);
      setDraftState(soulRead.content);
      setProposal(snap?.soulProposal ?? null);
      setConflict(false);
      setError(undefined);
    } catch (err) {
      const isConflict = err instanceof KuloApiError && err.status === 409;
      setConflict(isConflict);
      setError(err instanceof Error && err.message ? err.message : t("读取 SOUL.md 失败。", "Failed to load SOUL.md."));
    } finally {
      setLoading(false);
    }
  }, [enabled, connected, t]);

  useEffect(() => {
    if (!enabled || !connected) return;
    if (read && read.version.directoryRevision !== directoryRevision && dirty) {
      setConflict(true);
      setError(t("SOUL.md 已在其他窗口更新，当前草稿已保留。", "SOUL.md changed elsewhere. Your draft is preserved."));
      return;
    }
    if (!dirty) void reload();
  }, [enabled, connected, directoryRevision]);

  const setDraft = useCallback((value: string) => {
    cmdCache.current = null;
    setDraftState(value);
    if (!conflict) setError(undefined);
  }, [conflict]);

  const save = useCallback(async (): Promise<{ ok: true } | { ok: false; message: string; conflict: boolean }> => {
    if (!read || !dirty) return { ok: true };
    if (tooLarge || conflict || loading) {
      return { ok: false, message: error ?? t("当前无法保存 SOUL.md。", "Cannot save SOUL.md right now."), conflict };
    }
    setBusy(true);
    try {
      const expected = cloneVersion(read.version);
      const commandId = resolveSoulCommandId(cmdCache, { kind: "save", expected, target: draft });
      await kuloRest.saveSoul({
        file: SOUL_FILE,
        expected,
        content: draft,
        summary: t("更新 SOUL.md", "Update SOUL.md"),
        dualSignConfirmed: true,
        commandId,
      });
      cmdCache.current = null;
      await reload();
      return { ok: true };
    } catch (err) {
      if (err instanceof KuloApiError && err.status === 409) {
        const message = t("SOUL.md 已在其他窗口修改。你的草稿已保留。", "SOUL.md changed elsewhere. Your draft is preserved.");
        setConflict(true);
        setError(message);
        return { ok: false, message, conflict: true };
      }
      const message = err instanceof Error && err.message ? err.message : t("保存 SOUL.md 失败。", "Failed to save SOUL.md.");
      setError(message);
      return { ok: false, message, conflict: false };
    } finally {
      setBusy(false);
    }
  }, [read, dirty, tooLarge, conflict, loading, error, draft, reload, t]);

  const restoreDefault = useCallback(async () => {
    if (busy || loading || conflict) return;
    setBusy(true);
    try {
      const preset = await kuloRest.readSoulPreset();
      cmdCache.current = null;
      setDraftState(preset.content);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("读取默认 SOUL.md 失败。", "Failed to load default SOUL.md."));
    } finally {
      setBusy(false);
    }
  }, [busy, loading, conflict, cmdCache, t]);

  const openBackupRollback = useCallback(async () => {
    const backupId = read?.lastBackup?.backupId;
    if (!read || !backupId || busy || loading || conflict || dirty) return;
    setBusy(true);
    try {
      const backup = await kuloRest.readSoulBackup(backupId);
      setError(undefined);
      setReview({
        kind: "rollback",
        before: read.content,
        after: backup.content,
        expected: cloneVersion(read.version),
        summary: t("恢复 SOUL.md 备份", "Restore SOUL.md backup"),
        backupId,
        removes: backup.previouslyMissing,
      });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("读取备份失败。", "Unable to read backup."));
    } finally {
      setBusy(false);
    }
  }, [read, busy, loading, conflict, dirty, t]);

  const openProposalReview = useCallback(() => {
    if (!read || !proposal || busy || loading || conflict || dirty) return;
    setError(undefined);
    setReview({
      kind: "proposal",
      before: read.content,
      after: proposal.content,
      expected: cloneVersion(proposal.expected),
      summary: proposal.summary,
    });
  }, [read, proposal, busy, loading, conflict, dirty]);

  const closeReview = useCallback(() => setReview(null), []);

  const confirmReview = useCallback(async () => {
    if (!review || !read || busy || conflict) return;
    setBusy(true);
    try {
      const expected = cloneVersion(review.expected);
      if (review.kind === "rollback" && review.backupId) {
        const commandId = resolveSoulCommandId(cmdCache, { kind: "rollback", expected, target: review.backupId });
        await kuloRest.rollbackSoul({
          file: SOUL_FILE,
          expected,
          backupId: review.backupId,
          summary: review.summary,
          dualSignConfirmed: true,
          commandId,
        });
      } else {
        const commandId = resolveSoulCommandId(cmdCache, { kind: "save", expected, target: review.after });
        await kuloRest.saveSoul({
          file: SOUL_FILE,
          expected,
          content: review.after,
          summary: review.summary,
          dualSignConfirmed: true,
          commandId,
        });
      }
      cmdCache.current = null;
      setReview(null);
      await reload();
    } catch (err) {
      if (err instanceof KuloApiError && err.status === 409) {
        setConflict(true);
        setReview(null);
        setError(t("SOUL.md 已在其他窗口修改，请重新加载。", "SOUL.md changed elsewhere. Please reload."));
      } else {
        setError(err instanceof Error && err.message ? err.message : t("保存 SOUL.md 失败。", "Failed to save SOUL.md."));
      }
    } finally {
      setBusy(false);
    }
  }, [review, read, busy, conflict, cmdCache, reload, t]);

  const dismissProposal = useCallback(async () => {
    if (!proposal || busy) return;
    setBusy(true);
    try {
      await kuloRest.dismissSoulProposal(proposal.id);
      setProposal(null);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("忽略失败。", "Unable to dismiss suggestion."));
    } finally {
      setBusy(false);
    }
  }, [proposal, busy, t]);

  return {
    read, draft, loading, busy, error, conflict, dirty, tooLarge, proposal, review,
    setDraft, setError, reload, save, restoreDefault, openBackupRollback,
    openProposalReview, closeReview, confirmReview, dismissProposal,
  };
}

function SoulDiffPane({ value, other, added }: { value: string; other: string; added?: boolean }) {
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

export function KuloSoulTab({ soul, busy, connected }: { soul: KuloSoulController; busy: boolean; connected: boolean }) {
  const { t } = useI18n();
  const blocked = busy || soul.loading || !connected;
  return (
    <div className="kulo-soul-panel">
      {soul.proposal && (
        <StatusAlert status="accent" title={t("Kulo 提出了 SOUL.md 修改", "Kulo proposed changes to SOUL.md")} action={(
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" isDisabled={blocked || soul.dirty || !soul.read || soul.conflict} onPress={soul.openProposalReview}>
              {t("审阅建议", "Review")}
            </Button>
            <Button variant="ghost" size="sm" isDisabled={blocked} onPress={() => void soul.dismissProposal()}>
              {t("忽略", "Dismiss")}
            </Button>
          </div>
        )} />
      )}
      {soul.loading && !soul.read ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted">
          <Spinner size="sm" aria-label={t("正在读取 SOUL.md", "Loading SOUL.md")} />
          <span>{t("正在读取…", "Loading…")}</span>
        </div>
      ) : (
        <FormField
          ariaLabel="SOUL.md"
          multiline
          rows={12}
          value={soul.draft}
          maxLength={MAX_SOUL_BYTES}
          isReadOnly={blocked || !soul.read}
          inputClassName="kulo-agent-document"
          errorMessage={soul.tooLarge ? t("超出 64 KiB 上限", "Exceeds the 64 KiB limit") : undefined}
          onChange={soul.setDraft}
        />
      )}
      {soul.read && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="ghost" isDisabled={blocked || soul.conflict} onPress={() => void soul.restoreDefault()}>
            {t("恢复默认", "Restore default")}
          </Button>
          {soul.read.lastBackup && (
            <Button size="sm" variant="ghost" isDisabled={blocked || soul.conflict || soul.dirty} onPress={() => void soul.openBackupRollback()}>
              {t("恢复备份", "Restore backup")}
            </Button>
          )}
        </div>
      )}
      <AppModal
        open={Boolean(soul.review)}
        onClose={soul.closeReview}
        title={soul.review?.kind === "rollback" ? t("恢复备份 · SOUL.md", "Restore backup · SOUL.md") : t("审阅建议 · SOUL.md", "Review changes · SOUL.md")}
        busy={soul.busy}
        dismissable={!soul.busy}
        hideCloseButton={soul.busy}
        size="lg"
        dialogClassName="w-full max-w-[960px] rounded-3xl"
        bodyClassName="kulo-form-stack"
        footer={(
          <>
            <Button variant="ghost" isDisabled={soul.busy} onPress={soul.closeReview}>{t("取消", "Cancel")}</Button>
            <Button variant="primary" isPending={soul.busy} isDisabled={soul.busy || soul.conflict || !connected} onPress={() => void soul.confirmReview()}>
              {soul.review?.kind === "rollback" ? t("确认恢复", "Confirm restore") : t("应用修改", "Apply changes")}
            </Button>
          </>
        )}
      >
        {soul.review && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <section className="flex flex-col gap-1.5">
              <h4 className="text-sm font-medium text-muted">{t("变更前", "Before")}</h4>
              <SoulDiffPane value={soul.review.before} other={soul.review.after} />
            </section>
            <section className="flex flex-col gap-1.5">
              <h4 className="text-sm font-medium text-muted">{t("变更后", "After")}</h4>
              {soul.review.removes ? (
                <pre className="mc-diff-pre text-muted">{t("恢复为默认预设", "Revert to default preset")}</pre>
              ) : (
                <SoulDiffPane value={soul.review.after} other={soul.review.before} added />
              )}
            </section>
          </div>
        )}
      </AppModal>
    </div>
  );
}
