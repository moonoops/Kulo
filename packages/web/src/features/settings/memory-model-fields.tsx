import { useEffect, useState } from "react";
import { Disclosure } from "@heroui/react";
import type { HindsightModelProvider } from "@kulo/protocol";
import { SelectField } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { SettingsList } from "./settings-layout";
import { FormField } from "./settings-shared-utils";
import {
  CUSTOM_MODEL_OPTION, DEFAULT_ONNX_EMBEDDING_DIMENSIONS, DEFAULT_ONNX_EMBEDDING_MODEL, RETRIEVAL_STAGES,
  SEPARATE_CONNECTION_OPTION, directModelProviders, evalLabel, formatRetrievalDraftSummary,
  hasCustomRetrievalSettings, stageSpec, type MemoryKuloConnectionOption, type MemoryModelsDraft, type RetrievalStage,
} from "./memory-service-models";

type FieldShared = { layout: "settings" | "form"; variant: "primary" | "secondary"; isDisabled: boolean };

function RetrievalStageFields({ stage, draft, connections, fp, onChange }: {
  stage: RetrievalStage; draft: MemoryModelsDraft; connections: MemoryKuloConnectionOption[];
  fp: FieldShared; onChange: (next: MemoryModelsDraft) => void;
}) {
  const isEmb = stage === "embeddings";
  const cfg = RETRIEVAL_STAGES[stage];
  const lbl = (eZh: string, eEn: string, rZh: string, rEn: string) => (isEmb ? t(eZh, eEn) : t(rZh, rEn));
  const get = (k: string) => draft[`${stage}${k}` as keyof MemoryModelsDraft];
  const set = (p: Record<string, string>) =>
    onChange({ ...draft, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [`${stage}${k}`, v])) });
  const provider = get("Provider");
  const model = get("Model");
  const spec = stageSpec(stage, provider);
  const reusable = spec?.[4] ? connections.filter((c) => cfg.reusable(provider, c)) : [];
  const matched = reusable.find((c) => c.id === get("ConnectionId"));
  const onnxVal = cfg.presets.find((p) => p[0] === model)?.[0] ?? CUSTOM_MODEL_OPTION;
  const showModel = (provider === "onnx" && onnxVal === CUSTOM_MODEL_OPTION) || !["onnx", "tei", "rrf"].includes(provider);
  const isTei = provider === "tei";
  return (
    <>
      <SelectField
        {...fp} choice value={provider} label={lbl("向量模型（Embedding）", "Embedding provider", "重排模型（Rerank）", "Rerank provider")}
        options={cfg.providers.map(([value, label]) => ({ value, label: evalLabel(label) }))}
        onChange={(next) => {
          const def = stageSpec(stage, next)?.[2] ?? "";
          const dims = next === "onnx" && def === DEFAULT_ONNX_EMBEDDING_MODEL ? String(DEFAULT_ONNX_EMBEDDING_DIMENSIONS) : "";
          set({ Provider: next, ConnectionId: "", BaseUrl: "", Model: def, ...(isEmb ? { Dimensions: dims } : {}) });
        }}
      />
      {reusable.length > 0 && (
        <SelectField
          {...fp} label={lbl("向量凭据来源", "Embedding credentials", "重排凭据来源", "Rerank credentials")} value={matched?.id ?? SEPARATE_CONNECTION_OPTION}
          options={[{ value: SEPARATE_CONNECTION_OPTION, label: t("单独输入密钥", "Enter API key separately") }, ...reusable.map((c) => ({ value: c.id, label: c.label }))]}
          onChange={(k) => {
            const c = reusable.find((i) => i.id === k);
            set({ ConnectionId: c?.id ?? "", BaseUrl: c?.baseUrl ?? "" });
          }}
        />
      )}
      {provider === "onnx" && (
        <SelectField
          {...fp} label={lbl("向量模型名称", "Embedding model", "重排模型名称", "Rerank model")} value={onnxVal}
          options={[...cfg.presets.map(([value, label]) => ({ value, label })), { value: CUSTOM_MODEL_OPTION, label: t("自定义模型", "Custom model") }]}
          onChange={(key) => {
            const p = cfg.presets.find((i) => i[0] === key);
            set({ Model: p ? p[0] : "", ...(isEmb ? { Dimensions: p?.[2] ? String(p[2]) : "" } : {}) });
          }}
        />
      )}
      {showModel && (
        <FormField
          {...fp} spellCheck={false} value={model} placeholder={spec?.[2] ?? ""}
          label={lbl("向量模型标识", "Embedding model ID", "重排模型标识", "Rerank model ID")} onChange={(Model) => set({ Model })}
        />
      )}
      {spec?.[3] && !matched && (
        <FormField
          {...fp} type="url" spellCheck={false} isRequired={isTei} label={cfg.urlLabel()} value={get("BaseUrl")}
          placeholder={isTei ? cfg.teiHint : t("默认地址", "Default URL")} onChange={(BaseUrl) => set({ BaseUrl, ConnectionId: "" })}
        />
      )}
      {showModel && isEmb && (
        <FormField
          {...fp} inputMode="numeric" spellCheck={false} label={t("向量维度", "Embedding dimensions")}
          value={draft.embeddingsDimensions} placeholder={t("自动", "Auto")} onChange={(Dimensions) => set({ Dimensions })}
        />
      )}
    </>
  );
}

export function MemoryModelFields({ draft, connections, disabled, layout, hasError = false, onChange }: {
  draft: MemoryModelsDraft; connections: MemoryKuloConnectionOption[]; disabled: boolean;
  layout: "settings" | "form"; hasError?: boolean; onChange: (next: MemoryModelsDraft) => void;
}) {
  useI18n();
  const fp: FieldShared = { layout, variant: layout === "settings" ? "secondary" : "primary", isDisabled: disabled };
  const autoExpand = hasError || hasCustomRetrievalSettings(draft);
  const [expanded, setExpanded] = useState(autoExpand);
  useEffect(() => { if (autoExpand) setExpanded(true); }, [autoExpand]);
  const sel = draft.provider === "kulo" ? connections.find((c) => c.id === draft.connectionId) : undefined;
  const models = sel?.models.length ? [...new Set([...sel.models, ...(draft.model.trim() ? [draft.model.trim()] : [])])] : [];
  const understanding = (
    <>
      {connections.length > 0 && (
        <SelectField
          {...fp} label={t("理解模型来源", "Understanding model source")} value={sel?.id ?? SEPARATE_CONNECTION_OPTION}
          options={[...connections.map((c) => ({ value: c.id, label: c.label })), { value: SEPARATE_CONNECTION_OPTION, label: t("单独配置", "Configure separately") }]}
          onChange={(key) => {
            const m = connections.find((c) => c.id === key);
            onChange(m
              ? { ...draft, provider: "kulo", connectionId: m.id, baseUrl: "", model: m.model || m.models[0] || "" }
              : { ...draft, provider: draft.provider === "kulo" ? "openai" : draft.provider, connectionId: "", baseUrl: "", model: "" });
          }}
        />
      )}
      {!sel && (
        <SelectField
          {...fp} choice label={t("理解模型供应商", "Understanding provider")}
          value={draft.provider === "kulo" ? "openai" : draft.provider} options={directModelProviders()}
          onChange={(v) => onChange({ ...draft, provider: v as HindsightModelProvider, connectionId: "", baseUrl: "", model: "" })}
        />
      )}
      {models.length > 0 ? (
        <SelectField
          {...fp} label={t("理解模型", "Understanding model")} placeholder={t("未选择", "Not selected")}
          value={draft.model && models.includes(draft.model) ? draft.model : null}
          options={models.map((id) => ({ value: id, label: id }))} onChange={(model) => onChange({ ...draft, model })}
        />
      ) : (
        <FormField {...fp} isRequired spellCheck={false} label={t("理解模型", "Understanding model")} value={draft.model} onChange={(model) => onChange({ ...draft, model })} />
      )}
      {!sel && (
        <FormField
          {...fp} type="url" spellCheck={false} label={t("模型地址", "Model URL")} value={draft.baseUrl}
          placeholder={draft.provider === "ollama" ? "http://127.0.0.1:11434" : t("默认地址", "Default URL")}
          onChange={(baseUrl) => onChange({ ...draft, baseUrl, connectionId: "" })}
        />
      )}
    </>
  );
  const retrieval = (["embeddings", "reranker"] as const).map((stage) => (
    <RetrievalStageFields key={stage} stage={stage} draft={draft} connections={connections} fp={fp} onChange={onChange} />
  ));
  const disclosure = (
    <Disclosure isExpanded={expanded} onExpandedChange={setExpanded} className="min-w-0">
      <Disclosure.Heading level={layout === "settings" ? 4 : 3}>
        <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl py-2 text-left">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">{t("向量与重排模型", "Embedding & rerank models")}</span>
            <span className="kulo-item-description truncate">{formatRetrievalDraftSummary(draft)}</span>
          </div>
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="pt-2">
          {layout === "settings"
            ? <SettingsList label={t("向量与重排模型配置", "Embedding and rerank settings")}>{retrieval}</SettingsList>
            : <div className="kulo-form-stack">{retrieval}</div>}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
  return layout === "settings"
    ? <div className="flex min-w-0 flex-col gap-4"><SettingsList label={t("记忆模型配置", "Memory model configuration")}>{understanding}</SettingsList>{disclosure}</div>
    : <div className="kulo-form-stack">{understanding}{disclosure}</div>;
}
