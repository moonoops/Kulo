import { useMemo, useState } from "react";
import { Spinner } from "@heroui/react";
import {
  isPrivateLocalModelEndpoint,
  type KuloSettingsView, type RawRagModelRef, type RawRagStateView, type RawRagTestResult,
} from "@kulo/protocol";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction, usePolling } from "../../lib/async-hooks";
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
  const res = useAbortableResource(
    signal => initialData ? Promise.resolve(initialData) : rest.get<RawRagStateView>(RAWRAG_PATH, { signal }),
    [initialData],
    { fallbackError: t("读取 RawRAG 状态失败", "Could not load RawRAG status") },
  );
  const act = useKeyedAction(t("更新 RawRAG 设置失败", "Could not update RawRAG settings"));
  const data = initialData ?? (res.error ? null : res.data);
  const cfg = data?.config;
  const st = data?.status;
  const preparing = st?.embedding.state === "preparing" || st?.rerank.state === "preparing";
  const polling = Boolean(!initialData && cfg?.enabled && (preparing || st?.indexing.pending) && !res.error);
  usePolling(res.reload, 1500, { enabled: polling && !disabled && !act.busy });

  const { providers } = useProviderCatalog(settings ?? null);
  const mv = settings?.blocks.model.value;
  const hasGatewayKey = Boolean(settings?.blocks.model.hasApiKey);
  const embProviders = useMemo(
    () => mv ? buildConfiguredModelsForPurpose(mv, providers, "embedding", hasGatewayKey) : [],
    [mv, providers, hasGatewayKey],
  );
  const rerankProviders = useMemo(
    () => mv ? buildConfiguredModelsForPurpose(mv, providers, "rerank", hasGatewayKey) : [],
    [mv, providers, hasGatewayKey],
  );

  const embOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      ...(data?.localPresets.embedding ?? []).map((p) => ({
        value: localKey(p.id),
        label: t(`本机离线 · ${p.label}`, `Local offline · ${p.label}`),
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
  }, [data?.localPresets.embedding, embProviders, cfg?.embedding, t]);

  const rerankOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      { value: OFF_KEY, label: t("不使用（仅向量与全文融合）", "Disabled (vector + full-text only)") },
      ...(data?.localPresets.rerank ?? []).map((p) => ({
        value: localKey(p.id),
        label: t(`本机离线 · ${p.label}`, `Local offline · ${p.label}`),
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
  }, [data?.localPresets.rerank, rerankProviders, cfg?.rerank, t]);

  const locked = disabled || (!initialData && res.loading) || Boolean(act.busy);
  const save = (patch: { enabled?: boolean; embedding?: RawRagModelRef | null; rerank?: RawRagModelRef | null }, key: string) => {
    if (!cfg || locked) return;
    setTestResult(null);
    const defaultLocalEmb = data?.localPresets.embedding[0]
      ? { source: "local" as const, presetId: data.localPresets.embedding[0].id }
      : undefined;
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

  const runPrepare = (target: "embedding" | "rerank" | "all") => {
    if (!cfg || locked) return;
    setTestResult(null);
    void act.run("prepare", () => rest.post<RawRagStateView>(`${RAWRAG_PATH}/prepare`, { target }), {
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
  const embProvOpt = cfg?.embedding?.source === "provider"
    ? embProviders.find(m => m.providerId === cfg.embedding?.providerId && m.modelId === cfg.embedding?.modelId) : undefined;
  const rerankProvOpt = cfg?.rerank?.source === "provider"
    ? rerankProviders.find(m => m.providerId === cfg.rerank?.providerId && m.modelId === cfg.rerank?.modelId) : undefined;
  const usesExternalApi = Boolean(
    (embProvOpt && !isPrivateLocalModelEndpoint(embProvOpt.baseUrl))
    || (rerankProvOpt && !isPrivateLocalModelEndpoint(rerankProvOpt.baseUrl)),
  );
  const needsPrepareEmb = cfg?.embedding?.source === "local" && (st?.embedding.state === "unprepared" || st?.embedding.state === "error");
  const needsPrepareRerank = cfg?.rerank?.source === "local" && (st?.rerank.state === "unprepared" || st?.rerank.state === "error");
  const needsPrepare = Boolean(needsPrepareEmb || needsPrepareRerank);
  const prepareTarget: "embedding" | "rerank" | "all" = needsPrepareEmb && needsPrepareRerank ? "all" : needsPrepareEmb ? "embedding" : "rerank";

  const statusText = !cfg?.enabled ? undefined
    : preparing
      ? t(
        `正在准备本机模型${st?.embedding.state === "preparing" && st.embedding.progress !== undefined ? ` ${st.embedding.progress}%` : st?.rerank.state === "preparing" && st.rerank.progress !== undefined ? ` ${st.rerank.progress}%` : "…"}`,
        `Preparing local model…`,
      )
      : st?.degradedReason ? st.degradedReason
        : st?.indexing.pending ? t("正在建立向量索引…", "Building vector index…")
          : undefined;

  const chipNode = !cfg?.enabled ? null
    : preparing || st?.indexing.pending ? <span className="inline-flex items-center gap-1.5"><Spinner size="sm" />{statusChip(preparing ? t("准备中", "Preparing") : t("索引中", "Indexing"), "default")}</span>
      : st?.active && !st.degradedReason ? statusChip(t("已就绪", "Ready"), "success")
        : statusChip(t("回退全文", "Full-text fallback"), "warning");

  return <>
    <SwitchRow
      label="RawRAG"
      ariaLabel="RawRAG"
      isSelected={Boolean(cfg?.enabled)}
      isDisabled={locked || !data}
      isPending={act.busy === "toggle"}
      description={statusText}
      onChange={(enabled) => save({ enabled }, "toggle")}
    />
    {cfg?.enabled && (
      <>
        <SelectField
          layout="settings" variant="secondary"
          label={t("Embedding 模型", "Embedding model")}
          ariaLabel={t("Embedding 模型", "Embedding model")}
          value={embVal || null}
          options={embOptions}
          isDisabled={locked || preparing}
          isPending={act.busy === "embedding"}
          placeholder={t("选择 Embedding 模型", "Select embedding model")}
          onChange={(next) => {
            const ref = decodeRef(next);
            if (ref) save({ embedding: ref }, "embedding");
          }}
        />
        <SelectField
          layout="settings" variant="secondary"
          label={t("Rerank 模型", "Rerank model")}
          ariaLabel={t("Rerank 模型", "Rerank model")}
          value={rerankVal || OFF_KEY}
          options={rerankOptions}
          isDisabled={locked || preparing}
          isPending={act.busy === "rerank"}
          placeholder={t("选择 Rerank 模型", "Select rerank model")}
          onChange={(next) => save({ rerank: decodeRef(next) }, "rerank")}
        />
        <div className="kulo-settings-row kulo-settings-row--toggle">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {chipNode}
            {usesExternalApi && <Note>{t("已授权原话片段将脱敏后发往所选外部服务。", "Authorized redacted excerpts are sent to the selected external service.")}</Note>}
            {testResult && (
              <Note tone={testResult.ok ? undefined : "danger"} alert={!testResult.ok}>
                {testResult.ok
                  ? t(
                    `测试通过（向量 ${testResult.embedding?.dim ?? "-"} 维，${testResult.embedding?.latencyMs ?? 0}ms${testResult.rerank ? `；重排 ${testResult.rerank.latencyMs}ms` : ""}）`,
                    `Test passed (dim ${testResult.embedding?.dim ?? "-"}, ${testResult.embedding?.latencyMs ?? 0}ms${testResult.rerank ? `; rerank ${testResult.rerank.latencyMs}ms` : ""})`,
                  )
                  : (testResult.embedding?.error ?? testResult.rerank?.error ?? t("连接测试失败", "Connection test failed"))}
              </Note>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            {needsPrepare && actionBtn(
              st?.embedding.state === "error" || st?.rerank.state === "error" ? t("重试准备", "Retry prepare") : t("准备本地模型", "Prepare local model"),
              () => runPrepare(prepareTarget),
              { variant: "secondary", isDisabled: locked || preparing, isPending: act.busy === "prepare" },
            )}
            {!needsPrepare && !preparing && actionBtn(
              t("测试", "Test"), runTest,
              { variant: "secondary", isDisabled: locked, isPending: act.busy === "test" },
            )}
            {onOpenModels && actionBtn(
              t("模型 & 订阅", "Models"), onOpenModels,
              { variant: "ghost", isDisabled: locked },
            )}
          </div>
        </div>
      </>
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
  </>;
}
