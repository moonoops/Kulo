import { useMemo, useState } from "react";
import { Button, ProgressBar, Spinner } from "@heroui/react";
import {
  isPrivateLocalModelEndpoint,
  type KuloSettingsView, type RawRagLocalEmbeddingPreset, type RawRagLocalRerankPreset,
  type RawRagModelRef, type RawRagStateView, type RawRagTestResult,
} from "@kulo/protocol";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction, usePolling } from "../../lib/async-hooks";
import { formatModelBytes, MemoryRawRagModelsModal } from "./memory-rawrag-models-modal";
import { buildConfiguredModelsForPurpose } from "./settings-helpers";
import { Note, actionBtn, is409, statusChip } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";

const RAWRAG_PATH = "/api/builtin-memory/rawrag";
const OFF_KEY = "__off__";
const localKey = (id: string) => `local:${id}`;
const providerKey = (providerId: string, modelId: string) => `provider:${providerId}::${modelId}`;

function encodeRef(ref: RawRagModelRef | null | undefined, allowOff: boolean): string {
  if (!ref) return allowOff ? OFF_KEY : "";
  if (ref.source === "local" && ref.presetId) return localKey(ref.presetId);
  if (ref.source === "provider" && ref.providerId && ref.modelId) return providerKey(ref.providerId, ref.modelId);
  return allowOff ? OFF_KEY : "";
}

function decodeRef(key: string): RawRagModelRef | null {
  if (key === OFF_KEY) return null;
  if (key.startsWith("local:")) return { source: "local", presetId: key.slice(6) };
  if (key.startsWith("provider:")) {
    const restKey = key.slice(9);
    const sep = restKey.indexOf("::");
    if (sep > 0) return { source: "provider", providerId: restKey.slice(0, sep), modelId: restKey.slice(sep + 2) };
  }
  return null;
}

export function MemoryRawRagRow({
  disabled, settings, initialData, onOpenModels,
}: {
  disabled: boolean; settings?: KuloSettingsView | null; initialData?: RawRagStateView; onOpenModels?: () => void;
}) {
  const { t } = useI18n();
  const [testResult, setTestResult] = useState<RawRagTestResult | null>(null);
  const [modelsModalOpen, setModelsModalOpen] = useState(false);
  const res = useAbortableResource(
    (signal) => (initialData ? Promise.resolve(initialData) : rest.get<RawRagStateView>(RAWRAG_PATH, { signal })),
    [initialData],
    { fallbackError: t("读取 RawRAG 状态失败", "Could not load RawRAG status") },
  );
  const act = useKeyedAction(t("更新 RawRAG 设置失败", "Could not update RawRAG settings"));
  const data = initialData ?? (res.error ? null : res.data);
  const cfg = data?.config;
  const st = data?.status;
  const embPresets = data?.localPresets.embedding ?? [];
  const rerankPresets = data?.localPresets.rerank ?? [];
  const legacyModels = data?.legacyModels ?? [];
  const allPresets = [...embPresets, ...rerankPresets];

  const anyPreparing = allPresets.some((p) => p.state === "preparing");
  const activePreparing = st?.embedding.state === "preparing" || st?.rerank.state === "preparing";
  const polling = Boolean(!initialData && (anyPreparing || (cfg?.enabled && st?.indexing.pending)) && !res.error);
  usePolling(res.reload, 1000, { enabled: polling && !disabled && !act.busy });

  const { providers } = useProviderCatalog(settings ?? null);
  const mv = settings?.blocks.model.value;
  const hasGatewayKey = Boolean(settings?.blocks.model.hasApiKey);
  const embProviders = useMemo(
    () => (mv ? buildConfiguredModelsForPurpose(mv, providers, "embedding", hasGatewayKey) : []),
    [mv, providers, hasGatewayKey],
  );
  const rerankProviders = useMemo(
    () => (mv ? buildConfiguredModelsForPurpose(mv, providers, "rerank", hasGatewayKey) : []),
    [mv, providers, hasGatewayKey],
  );

  const presetLabel = (p: RawRagLocalEmbeddingPreset | RawRagLocalRerankPreset) => {
    const tier = p.tier === "high" ? t("高配", "High") : t("标准", "Standard");
    return t(`本机 · ${p.label}（${tier}）`, `Local · ${p.label} (${tier})`);
  };
  const presetDesc = (p: RawRagLocalEmbeddingPreset | RawRagLocalRerankPreset) => {
    const size = formatModelBytes(p.bytes);
    if (p.state === "ready") return t(`${size} · 已下载`, `${size} · Downloaded`);
    if (p.state === "preparing") return t(`${size} · 下载中 ${p.progress ?? 0}%`, `${size} · Downloading ${p.progress ?? 0}%`);
    if (p.state === "error") return t(`${size} · 下载失败`, `${size} · Failed`);
    return t(`${size} · 未下载`, `${size} · Not downloaded`);
  };

  const embOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      ...embPresets.map((p) => ({
        value: localKey(p.id),
        label: presetLabel(p),
        description: presetDesc(p),
      })),
      ...embProviders.map((m) => ({
        value: providerKey(m.providerId, m.modelId),
        label: m.label,
      })),
    ];
    const cur = encodeRef(cfg?.embedding, false);
    if (cur && !list.some((o) => o.value === cur) && cfg?.embedding?.source === "provider" && cfg.embedding.modelId) {
      list.push({ value: cur, label: `${cfg.embedding.modelId} · ${cfg.embedding.providerId ?? ""}` });
    }
    return list;
  }, [embPresets, embProviders, cfg?.embedding, t]);

  const rerankOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      { value: OFF_KEY, label: t("不使用（仅向量与全文融合）", "Disabled (vector + full-text only)") },
      ...rerankPresets.map((p) => ({
        value: localKey(p.id),
        label: presetLabel(p),
        description: presetDesc(p),
      })),
      ...rerankProviders.map((m) => ({
        value: providerKey(m.providerId, m.modelId),
        label: m.label,
      })),
    ];
    const cur = encodeRef(cfg?.rerank, true);
    if (cur && cur !== OFF_KEY && !list.some((o) => o.value === cur) && cfg?.rerank?.source === "provider" && cfg.rerank.modelId) {
      list.push({ value: cur, label: `${cfg.rerank.modelId} · ${cfg.rerank.providerId ?? ""}` });
    }
    return list;
  }, [rerankPresets, rerankProviders, cfg?.rerank, t]);

  // Never lock the whole block during background polling reloads when data is already loaded.
  const initialLoading = !initialData && !data && res.loading;
  const locked = disabled || initialLoading || Boolean(act.busy);

  const save = (patch: { enabled?: boolean; embedding?: RawRagModelRef | null; rerank?: RawRagModelRef | null }, key: string) => {
    if (!cfg || locked) return;
    setTestResult(null);
    const defaultLocalEmb = embPresets[0] ? { source: "local" as const, presetId: embPresets[0].id } : undefined;
    const nextEnabled = patch.enabled ?? cfg.enabled;
    const nextEmb = patch.embedding !== undefined ? patch.embedding : (cfg.embedding ?? (nextEnabled ? defaultLocalEmb : undefined));
    const nextRerank = patch.rerank !== undefined ? patch.rerank : cfg.rerank;
    void act.run(key, () => rest.post<RawRagStateView>(RAWRAG_PATH, {
      expectedRevision: cfg.revision,
      enabled: nextEnabled,
      ...(nextEmb !== undefined ? { embedding: nextEmb } : {}),
      ...(nextRerank !== undefined ? { rerank: nextRerank } : {}),
    }), {
      onSuccess: (next) => res.setData(next),
      onError: (msg, err) => {
        act.setError(msg);
        if (is409(err)) void res.reload();
      },
    });
  };

  const runPrepare = (req: { target?: "embedding" | "rerank" | "all"; presetId?: string }, key: string) => {
    if (!cfg || locked) return;
    setTestResult(null);
    void act.run(key, () => rest.post<RawRagStateView>(`${RAWRAG_PATH}/prepare`, req), {
      onSuccess: (next) => res.setData(next),
    });
  };

  const runCancel = (presetId?: string) => {
    if (!cfg || locked) return;
    const key = presetId ? `cancel:${presetId}` : "cancel";
    void act.run(key, () => rest.post<RawRagStateView>(`${RAWRAG_PATH}/cancel`, presetId ? { presetId } : {}), {
      onSuccess: (next) => res.setData(next),
    });
  };

  const runDeletePreset = async (presetId: string) => {
    if (!cfg || locked) return;
    setTestResult(null);
    await act.run(`delete:${presetId}`, () => rest.post<RawRagStateView>(`${RAWRAG_PATH}/delete`, { presetId }), {
      onSuccess: (next) => res.setData(next),
    });
  };

  const runDeleteAllLegacy = async () => {
    if (!cfg || locked) return;
    await act.run("delete:all-legacy", () => rest.post<RawRagStateView>(`${RAWRAG_PATH}/delete`, { allLegacy: true }), {
      onSuccess: (next) => res.setData(next),
    });
  };

  const runTest = () => {
    if (!cfg || locked) return;
    void act.run("test", () => rest.post<RawRagTestResult>(`${RAWRAG_PATH}/test`, {}), {
      onSuccess: (result) => {
        setTestResult(result);
        void res.reload();
      },
    });
  };

  const embVal = encodeRef(cfg?.embedding, false);
  const rerankVal = encodeRef(cfg?.rerank, true);
  const embValueText = embOptions.find((o) => o.value === embVal)?.label;
  const rerankValueText = rerankOptions.find((o) => o.value === rerankVal)?.label;

  const embProvOpt = cfg?.embedding?.source === "provider"
    ? embProviders.find((m) => m.providerId === cfg.embedding?.providerId && m.modelId === cfg.embedding?.modelId) : undefined;
  const rerankProvOpt = cfg?.rerank?.source === "provider"
    ? rerankProviders.find((m) => m.providerId === cfg.rerank?.providerId && m.modelId === cfg.rerank?.modelId) : undefined;
  const usesExternalApi = Boolean(
    (embProvOpt && !isPrivateLocalModelEndpoint(embProvOpt.baseUrl))
    || (rerankProvOpt && !isPrivateLocalModelEndpoint(rerankProvOpt.baseUrl)),
  );
  const usesLocalAny = cfg?.embedding?.source === "local" || cfg?.rerank?.source === "local";
  const engineMissing = Boolean(usesLocalAny && st?.engine && !st.engine.available);

  const selectedEmbPreset = cfg?.embedding?.source === "local"
    ? embPresets.find((p) => p.id === cfg.embedding?.presetId) : undefined;
  const selectedRerankPreset = cfg?.rerank?.source === "local"
    ? rerankPresets.find((p) => p.id === cfg.rerank?.presetId) : undefined;

  const needsPrepareEmb = cfg?.embedding?.source === "local" && (st?.embedding.state === "unprepared" || st?.embedding.state === "error");
  const needsPrepareRerank = cfg?.rerank?.source === "local" && (st?.rerank.state === "unprepared" || st?.rerank.state === "error");
  const needsPrepare = Boolean(needsPrepareEmb || needsPrepareRerank);
  const prepareTarget: "embedding" | "rerank" | "all" = needsPrepareEmb && needsPrepareRerank ? "all" : needsPrepareEmb ? "embedding" : "rerank";
  const prepareHasError = Boolean((needsPrepareEmb && st?.embedding.state === "error") || (needsPrepareRerank && st?.rerank.state === "error"));

  const missingPresets = [
    ...(needsPrepareEmb && selectedEmbPreset ? [selectedEmbPreset] : []),
    ...(needsPrepareRerank && selectedRerankPreset ? [selectedRerankPreset] : []),
  ];
  const missingBytes = missingPresets.reduce((sum, p) => sum + p.bytes, 0);

  const readyCachedBytes = allPresets.filter((p) => p.state === "ready").reduce((sum, p) => sum + p.bytes, 0);
  const legacyBytes = legacyModels.reduce((sum, m) => sum + m.bytes, 0);
  const totalCachedBytes = readyCachedBytes + legacyBytes;

  const preparingPresets = allPresets.filter((p) => p.state === "preparing");
  const prepTotalBytes = preparingPresets.reduce((s, p) => s + p.bytes, 0);
  const prepDoneBytes = preparingPresets.reduce((s, p) => s + (p.downloadedBytes ?? 0), 0);
  const overallPrepPct = prepTotalBytes > 0
    ? Math.min(99, Math.round((prepDoneBytes / prepTotalBytes) * 100))
    : (preparingPresets[0]?.progress ?? 0);

  const headerChip = !cfg?.enabled ? null
    : activePreparing
      ? (
        <span className="inline-flex items-center gap-1.5">
          <Spinner size="sm" />
          {statusChip(t(`下载中 ${overallPrepPct}%`, `Downloading ${overallPrepPct}%`), "default")}
        </span>
      )
      : st?.indexing.pending
        ? (
          <span className="inline-flex items-center gap-1.5">
            <Spinner size="sm" />
            {statusChip(t("索引中", "Indexing"), "default")}
          </span>
        )
        : st?.active && !st.degradedReason
          ? statusChip(t("已就绪", "Ready"), "success")
          : st?.active
            ? statusChip(t("未启用重排", "No rerank"), "warning")
            : statusChip(t("未就绪", "Not ready"), "warning");

  const indexingDone = (st?.indexing.indexedChunks ?? 0) + (st?.indexing.indexedMemories ?? 0);
  const indexingTotal = (st?.indexing.totalChunks ?? 0) + (st?.indexing.totalMemories ?? 0);

  const headerDesc = !cfg?.enabled ? undefined
    : activePreparing
      ? t(
        `正在下载 ${preparingPresets.map((p) => p.label).join("、")}（${formatModelBytes(prepDoneBytes)} / ${formatModelBytes(prepTotalBytes)}）`,
        `Downloading ${preparingPresets.map((p) => p.label).join(", ")} (${formatModelBytes(prepDoneBytes)} / ${formatModelBytes(prepTotalBytes)})`,
      )
      : st?.degradedReason ? st.degradedReason
        : st?.indexing.pending
          ? (indexingTotal > 0
            ? t(`正在建立向量索引（${indexingDone} / ${indexingTotal}）…`, `Building vector index (${indexingDone} / ${indexingTotal})…`)
            : t("正在建立向量索引…", "Building vector index…"))
          : undefined;

  return <>
    <SwitchRow
      label={t("RawRAG 记忆索引", "RawRAG memory index")}
      ariaLabel={t("RawRAG 记忆索引", "RawRAG memory index")}
      labelAction={headerChip}
      isSelected={Boolean(cfg?.enabled)}
      isDisabled={locked || !data}
      isPending={act.busy === "toggle"}
      description={headerDesc}
      onChange={(enabled) => save({ enabled }, "toggle")}
    />

    {!cfg?.enabled && data && totalCachedBytes > 0 && (
      <div className="kulo-settings-list-row flex-wrap justify-between gap-3">
        <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-0.5">
          <span className="kulo-field-label text-sm font-normal text-foreground">{t("本机模型缓存", "Local model cache")}</span>
          <span className="kulo-item-description tabular-nums">
            {legacyModels.length > 0
              ? t(
                `已占用 ${formatModelBytes(totalCachedBytes)}（含 ${legacyModels.length} 项旧版模型可清理）`,
                `${formatModelBytes(totalCachedBytes)} used (${legacyModels.length} legacy models can be removed)`,
              )
              : t(`已占用 ${formatModelBytes(totalCachedBytes)}`, `${formatModelBytes(totalCachedBytes)} used`)}
          </span>
        </div>
        <div className="flex shrink-0 items-center justify-end">
          {actionBtn(t("管理模型", "Manage models"), () => setModelsModalOpen(true), { variant: "secondary", isDisabled: locked })}
        </div>
      </div>
    )}

    {cfg?.enabled && (
      <>
        <SelectField
          layout="settings"
          variant="secondary"
          label={t("Embedding 模型", "Embedding model")}
          ariaLabel={t("Embedding 模型", "Embedding model")}
          value={embVal || null}
          valueText={embValueText}
          options={embOptions}
          isDisabled={locked}
          isPending={act.busy === "embedding"}
          errorMessage={st?.embedding.state === "error" ? st.embedding.error : undefined}
          placeholder={t("选择 Embedding 模型", "Select embedding model")}
          onChange={(next) => {
            const ref = decodeRef(next);
            if (ref) save({ embedding: ref }, "embedding");
          }}
        />
        <SelectField
          layout="settings"
          variant="secondary"
          label={t("Rerank 模型", "Rerank model")}
          ariaLabel={t("Rerank 模型", "Rerank model")}
          value={rerankVal || OFF_KEY}
          valueText={rerankValueText}
          options={rerankOptions}
          isDisabled={locked}
          isPending={act.busy === "rerank"}
          errorMessage={st?.rerank.state === "error" ? st.rerank.error : undefined}
          placeholder={t("选择 Rerank 模型", "Select rerank model")}
          onChange={(next) => save({ rerank: decodeRef(next) }, "rerank")}
        />
        <div className="kulo-settings-list-row flex-wrap justify-between gap-3">
          <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-1.5">
            {activePreparing && (
              <>
                <div className="flex items-center justify-between gap-2 text-xs text-muted">
                  <span className="truncate">{preparingPresets.map((p) => p.label).join(" · ")}</span>
                  <span className="shrink-0 tabular-nums">{overallPrepPct}%</span>
                </div>
                <ProgressBar
                  aria-label={t("本机模型下载进度", "Local model download progress")}
                  value={overallPrepPct}
                  size="sm"
                  className="w-full"
                >
                  <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
                </ProgressBar>
              </>
            )}
            {!activePreparing && testResult && (
              <Note tone={testResult.ok ? undefined : "danger"} alert={!testResult.ok}>
                {testResult.ok
                  ? t(
                    `测试通过（向量 ${testResult.embedding?.dim ?? "-"} 维，${testResult.embedding?.latencyMs ?? 0}ms${testResult.rerank ? `；重排 ${testResult.rerank.latencyMs}ms` : ""}）`,
                    `Test passed (dim ${testResult.embedding?.dim ?? "-"}, ${testResult.embedding?.latencyMs ?? 0}ms${testResult.rerank ? `; rerank ${testResult.rerank.latencyMs}ms` : ""})`,
                  )
                  : (testResult.embedding?.error ?? testResult.rerank?.error ?? t("连接测试失败", "Connection test failed"))}
              </Note>
            )}
            {!activePreparing && !testResult && usesExternalApi && (
              <Note>{t("已授权原话片段将脱敏后发往所选外部服务。", "Authorized redacted excerpts are sent to the selected external service.")}</Note>
            )}
            {!activePreparing && !testResult && !usesExternalApi && legacyModels.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {statusChip(t("旧版缓存", "Legacy"), "warning")}
                <Note>
                  {t(
                    `${legacyModels.length} 项旧版模型（${formatModelBytes(legacyBytes)}），可在管理模型中清理`,
                    `${legacyModels.length} legacy model(s) (${formatModelBytes(legacyBytes)}) can be removed`,
                  )}
                </Note>
              </div>
            )}
            {!activePreparing && !testResult && !usesExternalApi && legacyModels.length === 0 && needsPrepare && missingPresets.length > 0 && (
              <Note>
                {t(
                  `需下载 ${missingPresets.length} 项模型（约 ${formatModelBytes(missingBytes)}）`,
                  `${missingPresets.length} model(s) to download (${formatModelBytes(missingBytes)})`,
                )}
              </Note>
            )}
            {!activePreparing && !testResult && !usesExternalApi && legacyModels.length === 0 && !needsPrepare && totalCachedBytes > 0 && (
              <Note>
                {t(`本机模型已占用 ${formatModelBytes(totalCachedBytes)}`, `Local models using ${formatModelBytes(totalCachedBytes)}`)}
              </Note>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            {activePreparing ? (
              <Button
                size="sm"
                variant="secondary"
                isDisabled={locked}
                isPending={act.busy === "cancel"}
                onPress={() => runCancel()}
              >
                {act.busy === "cancel" && <Spinner size="sm" color="current" />}
                {t("取消下载", "Cancel")}
              </Button>
            ) : needsPrepare ? (
              <Button
                size="sm"
                variant="primary"
                isDisabled={locked || engineMissing}
                isPending={act.busy === "prepare"}
                onPress={() => runPrepare({ target: prepareTarget }, "prepare")}
              >
                {act.busy === "prepare" && <Spinner size="sm" color="current" />}
                {prepareHasError ? t("重试下载", "Retry download") : t("下载模型", "Download models")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                isDisabled={locked || engineMissing}
                isPending={act.busy === "test"}
                onPress={runTest}
              >
                {act.busy === "test" && <Spinner size="sm" color="current" />}
                {t("测试", "Test")}
              </Button>
            )}
            {actionBtn(
              t("管理模型", "Manage models"),
              () => setModelsModalOpen(true),
              { variant: legacyModels.length > 0 ? "secondary" : "ghost", isDisabled: locked || !data },
            )}
            {onOpenModels && actionBtn(
              t("模型 & 订阅", "Models"),
              onOpenModels,
              { variant: "ghost", isDisabled: locked },
            )}
          </div>
        </div>
      </>
    )}

    {cfg?.enabled && engineMissing && (
      <div className="kulo-settings-row kulo-settings-row--toggle">
        <div className="min-w-0">
          <StatusAlert status="danger">{st?.engine?.error ?? t("内置 GPU 推理引擎不可用。", "Built-in GPU engine unavailable.")}</StatusAlert>
        </div>
      </div>
    )}

    {(act.error || res.error) && (
      <div className="kulo-settings-row kulo-settings-row--toggle">
        <div className="min-w-0">
          <StatusAlert status="danger">{act.error ?? res.error}</StatusAlert>
        </div>
        <div className="justify-self-end">
          {res.error && actionBtn(t("重试", "Retry"), () => void res.reload(), { variant: "secondary", isDisabled: locked })}
        </div>
      </div>
    )}

    {data && (
      <MemoryRawRagModelsModal
        open={modelsModalOpen}
        data={data}
        busyKey={act.busy}
        error={act.error}
        onClose={() => setModelsModalOpen(false)}
        onDownload={(presetId) => runPrepare({ presetId }, `prepare:${presetId}`)}
        onCancelDownload={(presetId) => runCancel(presetId)}
        onDeletePreset={runDeletePreset}
        onDeleteAllLegacy={runDeleteAllLegacy}
      />
    )}
  </>;
}
