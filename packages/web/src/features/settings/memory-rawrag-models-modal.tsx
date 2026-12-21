import { useRef, useState } from "react";
import { Button, Chip, ProgressBar, Spinner } from "@heroui/react";
import type {
  RawRagLegacyLocalModel,
  RawRagLocalEmbeddingPreset,
  RawRagLocalRerankPreset,
  RawRagStateView,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { statusChip } from "./settings-shared-utils";

type LocalPreset = RawRagLocalEmbeddingPreset | RawRagLocalRerankPreset;

type DeleteTarget =
  | { kind: "preset"; preset: LocalPreset; inUse: boolean }
  | { kind: "legacy"; model: RawRagLegacyLocalModel }
  | { kind: "all-legacy"; count: number; bytes: number };

export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

export function MemoryRawRagModelsModal({
  open,
  data,
  busyKey,
  error,
  onClose,
  onDownload,
  onCancelDownload,
  onDeletePreset,
  onDeleteAllLegacy,
}: {
  open: boolean;
  data: RawRagStateView;
  busyKey?: string;
  error?: string;
  onClose: () => void;
  onDownload: (presetId: string) => void;
  onCancelDownload: (presetId: string) => void;
  onDeletePreset: (presetId: string) => Promise<void> | void;
  onDeleteAllLegacy: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [confirmTarget, setConfirmTarget] = useState<DeleteTarget | null>(null);
  const doneBtnRef = useRef<HTMLButtonElement | null>(null);
  const embPresets = data.localPresets.embedding;
  const rerankPresets = data.localPresets.rerank;
  const legacyModels = data.legacyModels ?? [];
  const engine = data.status.engine;
  const activeEmbId = data.config.embedding?.source === "local" ? data.config.embedding.presetId : undefined;
  const activeRerankId = data.config.rerank?.source === "local" ? data.config.rerank.presetId : undefined;

  const readyBytes = [...embPresets, ...rerankPresets]
    .filter((p) => p.state === "ready")
    .reduce((sum, p) => sum + p.bytes, 0);
  const legacyBytes = legacyModels.reduce((sum, m) => sum + m.bytes, 0);
  const totalBytes = readyBytes + legacyBytes;
  const deleting = Boolean(busyKey && busyKey.startsWith("delete:"));

  const engineLabel = !engine ? undefined
    : !engine.available ? t("GPU 引擎未就绪", "GPU engine unavailable")
      : engine.backend === "metal" ? "Metal GPU"
        : engine.backend === "vulkan" ? "Vulkan GPU"
          : "CPU";

  const renderPresetRow = (preset: LocalPreset, inUse: boolean) => {
    const isPreparing = preset.state === "preparing";
    const isReady = preset.state === "ready";
    const isErr = preset.state === "error";
    const rowBusy = busyKey === `prepare:${preset.id}` || busyKey === `cancel:${preset.id}` || busyKey === `delete:${preset.id}`;
    const pct = preset.progress ?? 0;
    const tierLabel = preset.tier === "high" ? t("高配", "High") : t("标准", "Standard");
    const sizeText = formatModelBytes(preset.bytes);
    const metaText = isPreparing
      ? t(
        `${formatModelBytes(preset.downloadedBytes ?? 0)} / ${sizeText} · ${pct}%`,
        `${formatModelBytes(preset.downloadedBytes ?? 0)} / ${sizeText} · ${pct}%`,
      )
      : isReady
        ? t(`${sizeText} · 已下载`, `${sizeText} · Downloaded`)
        : isErr
          ? (preset.error ?? t(`${sizeText} · 下载失败`, `${sizeText} · Download failed`))
          : t(`${sizeText} · 未下载`, `${sizeText} · Not downloaded`);

    return (
      <div key={preset.id} className="kulo-settings-list-row justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="kulo-item-title truncate">{preset.label}</span>
            <Chip size="sm" variant="soft" color="default">{tierLabel}</Chip>
            {inUse && statusChip(t("使用中", "Active"), isReady ? "success" : "default")}
          </div>
          <span className={isErr ? "text-xs text-danger" : "kulo-item-description tabular-nums"}>{metaText}</span>
          {isPreparing && (
            <ProgressBar
              aria-label={t(`${preset.label} 下载进度`, `${preset.label} download progress`)}
              value={pct}
              size="sm"
              className="w-full"
            >
              <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
            </ProgressBar>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isPreparing ? (
            <Button
              size="sm"
              variant="secondary"
              aria-label={t(`取消下载 ${preset.label}`, `Cancel downloading ${preset.label}`)}
              isDisabled={Boolean(busyKey)}
              isPending={busyKey === `cancel:${preset.id}`}
              onPress={() => onCancelDownload(preset.id)}
            >
              {busyKey === `cancel:${preset.id}` && <Spinner size="sm" color="current" />}
              {t("取消", "Cancel")}
            </Button>
          ) : isReady ? (
            <Button
              size="sm"
              variant="danger-soft"
              aria-label={t(`删除 ${preset.label}`, `Delete ${preset.label}`)}
              isDisabled={Boolean(busyKey)}
              isPending={rowBusy}
              onPress={() => setConfirmTarget({ kind: "preset", preset, inUse })}
            >
              {t("删除", "Delete")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              aria-label={t(`下载 ${preset.label}`, `Download ${preset.label}`)}
              isDisabled={Boolean(busyKey) || (engine !== undefined && !engine.available)}
              isPending={busyKey === `prepare:${preset.id}`}
              onPress={() => onDownload(preset.id)}
            >
              {busyKey === `prepare:${preset.id}` && <Spinner size="sm" color="current" />}
              {isErr ? t("重试", "Retry") : t("下载", "Download")}
            </Button>
          )}
        </div>
      </div>
    );
  };

  const confirmTitle = !confirmTarget ? ""
    : confirmTarget.kind === "all-legacy" ? t("清理全部旧版模型？", "Clear all legacy models?")
      : confirmTarget.kind === "legacy" ? t(`删除 ${confirmTarget.model.label}？`, `Delete ${confirmTarget.model.label}?`)
        : t(`删除 ${confirmTarget.preset.label}？`, `Delete ${confirmTarget.preset.label}?`);

  const confirmDesc = !confirmTarget ? undefined
    : confirmTarget.kind === "all-legacy"
      ? t(
        `将删除全部 ${confirmTarget.count} 项旧版模型缓存，释放约 ${formatModelBytes(confirmTarget.bytes)} 磁盘空间。`,
        `Removes all ${confirmTarget.count} legacy cached models and frees about ${formatModelBytes(confirmTarget.bytes)}.`,
      )
      : confirmTarget.kind === "legacy"
        ? t(
          `将删除旧版模型缓存，释放约 ${formatModelBytes(confirmTarget.model.bytes)} 磁盘空间。`,
          `Removes this legacy cached model and frees about ${formatModelBytes(confirmTarget.model.bytes)}.`,
        )
        : confirmTarget.inUse
          ? t(
            `将删除本机模型文件（释放约 ${formatModelBytes(confirmTarget.preset.bytes)}）。当前正在使用该模型，删除后需重新下载或切换其他模型才能恢复对应检索能力。`,
            `Removes local model files (frees about ${formatModelBytes(confirmTarget.preset.bytes)}). This model is currently active; semantic retrieval or reranking will pause until redownloaded or switched.`,
          )
          : t(
            `将删除本机模型文件，释放约 ${formatModelBytes(confirmTarget.preset.bytes)} 磁盘空间。`,
            `Removes local model files and frees about ${formatModelBytes(confirmTarget.preset.bytes)}.`,
          );

  const runConfirmDelete = async () => {
    if (!confirmTarget) return;
    if (confirmTarget.kind === "all-legacy") await onDeleteAllLegacy();
    else if (confirmTarget.kind === "legacy") await onDeletePreset(confirmTarget.model.id);
    else await onDeletePreset(confirmTarget.preset.id);
    setConfirmTarget(null);
  };

  return (
    <>
      <AppModal
        open={open}
        size="md"
        title={t("本机模型管理", "Local models")}
        titleAddon={engineLabel ? statusChip(engineLabel, engine?.available ? "default" : "danger") : undefined}
        busy={deleting}
        onClose={onClose}
        footer={
          <Button ref={doneBtnRef} variant="secondary" onPress={onClose} isDisabled={deleting}>
            {t("完成", "Done")}
          </Button>
        }
      >
        <div className="kulo-form-stack">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span className="tabular-nums">
              {totalBytes > 0
                ? t(`本地缓存已占用 ${formatModelBytes(totalBytes)}`, `Local cache using ${formatModelBytes(totalBytes)}`)
                : t("尚未下载本机模型", "No local models downloaded")}
            </span>
          </div>

          {engine && !engine.available && (
            <StatusAlert status="danger">{engine.error ?? t("内置 GPU 推理引擎不可用。", "Built-in GPU engine unavailable.")}</StatusAlert>
          )}
          {error && <StatusAlert status="danger">{error}</StatusAlert>}

          <div className="flex flex-col gap-2">
            <h3 className="kulo-group-title">{t("Embedding 模型", "Embedding models")}</h3>
            <div className="kulo-list-surface" role="group" aria-label={t("本机 Embedding 模型", "Local embedding models")}>
              {embPresets.map((p) => renderPresetRow(p, p.id === activeEmbId))}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="kulo-group-title">{t("Rerank 模型", "Rerank models")}</h3>
            <div className="kulo-list-surface" role="group" aria-label={t("本机 Rerank 模型", "Local rerank models")}>
              {rerankPresets.map((p) => renderPresetRow(p, p.id === activeRerankId))}
            </div>
          </div>

          {legacyModels.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="kulo-group-title">{t("旧版模型缓存", "Legacy model cache")}</h3>
                {legacyModels.length >= 2 && (
                  <Button
                    size="sm"
                    variant="danger-soft"
                    isDisabled={Boolean(busyKey)}
                    isPending={busyKey === "delete:all-legacy"}
                    onPress={() => setConfirmTarget({ kind: "all-legacy", count: legacyModels.length, bytes: legacyBytes })}
                  >
                    {t("全部清理", "Clear all")}
                  </Button>
                )}
              </div>
              <div className="kulo-list-surface" role="group" aria-label={t("旧版模型缓存列表", "Legacy cached models")}>
                {legacyModels.map((m) => (
                  <div key={m.id} className="kulo-settings-list-row justify-between gap-3">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="kulo-item-title truncate">{m.label}</span>
                      <span className="kulo-item-description tabular-nums">{formatModelBytes(m.bytes)}</span>
                    </div>
                    <Button
                      size="sm"
                      variant="danger-soft"
                      aria-label={t(`删除 ${m.label}`, `Delete ${m.label}`)}
                      isDisabled={Boolean(busyKey)}
                      isPending={busyKey === `delete:${m.id}`}
                      onPress={() => setConfirmTarget({ kind: "legacy", model: m })}
                    >
                      {t("删除", "Delete")}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </AppModal>

      <ConfirmDialog
        open={confirmTarget !== null}
        status="danger"
        isPending={deleting}
        title={confirmTitle}
        description={confirmDesc}
        confirmLabel={t("删除", "Delete")}
        onCancel={() => { if (!deleting) setConfirmTarget(null); }}
        onCloseComplete={() => { if (open) doneBtnRef.current?.focus(); }}
        onConfirm={() => void runConfirmDelete()}
      />
    </>
  );
}
