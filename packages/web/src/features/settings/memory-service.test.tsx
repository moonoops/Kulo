import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BuiltinMemoryStateView, KuloSettingsView, MemoryServiceJob,
  MemoryServiceSecretInput, MemoryServiceSnapshot, ProviderCatalogItem,
} from "@kulo/protocol";
import { makeProvider, makeProviderModel, makeSettings } from "../../../test/helpers/fixtures";
import { kuloRest } from "../../kulo-api";
import { BuiltinMemorySection } from "./builtin-memory-section";
import { IdentityModule } from "./identity-module";
import {
  createMemoryServiceRequest, decideMemoryServiceJob, initialMemoryServiceDraft,
  MemoryServiceForm, MemoryServiceJobCard, submitMemoryServiceSecret,
  visibleMemoryDialogueJobs, type MemoryServiceDraft,
} from "./memory-service-dialogue";
import {
  buildMemoryModelsPayload, buildMemoryServicePrefillPrompt, initialMemoryModelsDraft,
  isMemoryDialogueOperation, kuloMemoryConnections, requestMemoryAssistantPrefill,
  takeMemoryAssistantPrefill,
} from "./memory-service-models";
import {
  acknowledgeMemoryEnabled, createMemoryConnectionRequest, memoryConnectionDirty,
  memoryConnectionEditor, MemoryConnectionForm, MemoryServicePanel,
  reconcileMemoryConnection, setSavedMemoryEnabled, setSavedMemoryKnowledgeGuidance,
} from "./memory-service-panel";
import { RelationshipUpdateControls, type PersonalityControls } from "./personality-controls";

const baseConn = {
  enabled: false,
  endpoint: "http://127.0.0.1:8888",
  endpoints: [] as string[],
  caCertPem: "",
  routerApiKeyEnv: "",
  workerApiKeyEnv: "",
  authFile: "",
  autoAttachTopLevelRouters: false,
  banks: { private: "kulo-core", shared: "kulo-shared" },
};
const memSettings = (
  mem: Partial<KuloSettingsView["blocks"]["memory"]> = {},
  model: Partial<KuloSettingsView["blocks"]["model"]["value"]> = {},
) => makeSettings({
  blocks: {
    presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table" } },
    model: {
      revision: 1,
      hasApiKey: false,
      value: {
        baseUrl: "http://127.0.0.1:9/v1",
        apiMode: "openai-completions",
        defaultModel: "",
        thinkingLevel: "off",
        customProviders: [],
        ...model,
      },
    },
    memory: {
      revision: 1,
      hasRouterApiKey: false,
      hasWorkerApiKey: false,
      ...mem,
      value: { ...baseConn, ...mem.value },
    },
  },
});

const settings = memSettings();
const snapshot: MemoryServiceSnapshot = {
  revision: 3, deviceName: "主脑 Mac", platform: "darwin",
  installed: false, running: false, connection: baseConn, jobs: [], inputs: [],
};
const draft: MemoryServiceDraft = {
  operation: "deploy",
  provider: "openai",
  model: "configured-model",
  baseUrl: "https://models.example/v1",
  connectionId: "api-existing",
  embeddingsProvider: "onnx",
  embeddingsConnectionId: "",
  embeddingsModel: "intfloat/multilingual-e5-small",
  embeddingsBaseUrl: "",
  embeddingsDimensions: "384",
  rerankerProvider: "onnx",
  rerankerConnectionId: "",
  rerankerModel: "hindsight-ai/hs-rerank-1",
  rerankerBaseUrl: "",
  deleteData: false,
};
const job: MemoryServiceJob = {
  id: "job-1", clientId: "tab-a", operation: "deploy", status: "awaiting-confirmation",
  stage: "等待确认", title: "部署 Hindsight", changes: ["本机保存记忆"],
  deviceName: "主脑 Mac", createdAt: 1, updatedAt: 1,
  model: { provider: "openai", model: "configured-model" },
};
const input: MemoryServiceSecretInput = {
  id: "input-1", jobId: job.id, clientId: "tab-a", field: "modelApiKey",
  label: "理解模型 API Key", status: "pending", expiresAt: Date.now() + 60_000,
};

type FormExtras = Pick<
  Parameters<typeof MemoryConnectionForm>[0],
  "pending" | "error" | "enabledError" | "probe" | "connected" | "providers" | "modelsDraft" | "modelsError"
>;
const noop = () => {};
const renderConnForm = (
  nextSettings = settings,
  nextSnapshot = snapshot,
  editor = memoryConnectionEditor(nextSettings.blocks.memory),
  state: FormExtras = {},
) => renderToStaticMarkup(
  <MemoryConnectionForm
    settings={nextSettings} snapshot={nextSnapshot} editor={editor} {...state}
    onEnabledChange={noop} onChange={noop} onSave={noop} onProbe={noop} onDiscard={noop} onReload={noop}
  />,
);

const catalog: ProviderCatalogItem[] = [
  makeProvider({
    id: "api-vertex", name: "Google Vertex AI", builtin: false, supportsOAuth: false,
    baseUrl: "https://aiplatform.googleapis.com", api: "google-vertex",
    models: [makeProviderModel({ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", modalities: ["text"] })],
  }),
  makeProvider({
    id: "openai-codex", name: "OpenAI Codex", supportsApiKey: false, authType: "oauth",
    models: [makeProviderModel({ id: "gpt-5.4", name: "GPT-5.4", modalities: ["text"] })],
  }),
  makeProvider({
    id: "anthropic", name: "Anthropic", supportsApiKey: false, authType: "oauth", authenticated: false,
    models: [makeProviderModel({ id: "claude-sonnet-4-6", name: "Claude Sonnet", modalities: ["text"] })],
  }),
];

afterEach(() => vi.restoreAllMocks());

describe("memory service connection, models, and progressive disclosure", () => {
  it("keeps secondary surfaces on connection fields and locks edits without disabling inputs while probing", () => {
    const editor = memoryConnectionEditor(settings.blocks.memory);
    for (const nextEditor of [editor, { ...editor, draft: { ...editor.draft, privateBank: "", sharedBank: "" } }]) {
      const formHtml = renderConnForm(settings, snapshot, nextEditor).match(/<form\b[^>]*aria-label="长期记忆连接设置"[\s\S]*?<\/form>/)?.[0] ?? "";
      const fields = formHtml.match(/<input\b[^>]*class="[^"]*\binput\b[^"]*"[^>]*>/g) ?? [];
      expect(fields).toHaveLength(5);
      for (const f of fields) expect(f).toContain("input--secondary");
      expect(fields.filter((f) => f.includes('type="password"'))).toHaveLength(2);
    }

    const probing = renderConnForm(settings, snapshot, undefined, { pending: "probe", error: "上次连接失败" });
    expect(probing).toContain('aria-busy="true"');
    expect(probing).toContain('inert=""');
    expect(probing.indexOf('aria-label="测试连接"')).toBeLessThan(probing.indexOf("上次连接失败"));
    const inputs = probing.match(/<input\b[^>]*>/g) ?? [];
    expect(inputs.length).toBeGreaterThanOrEqual(7);
    for (const f of inputs) {
      if (f.includes('aria-label="启用知识整理指引"')) expect(f).toContain("disabled");
      else expect(f).not.toContain("disabled");
    }
    const probeBtn = probing.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0];
    expect(probeBtn).toContain('data-pending="true"');
    expect(probeBtn).not.toMatch(/\sdisabled=/);

    const saving = renderConnForm(settings, snapshot, undefined, { pending: "save" });
    expect(saving).not.toContain("正在测试连接");
    expect(saving.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0]).toContain("disabled");
    for (const f of renderConnForm(settings, snapshot, undefined, { connected: false }).match(/<input\b[^>]*>/g) ?? []) expect(f).toContain("disabled");
  });

  it("collapses embedding/rerank disclosure by default for local ONNX with live summary and auto-expands on custom config or errors", () => {
    expect(kuloMemoryConnections(settings, catalog).map((c) => c.id)).toEqual(["api-vertex", "openai-codex"]);
    const defaultDraft = initialMemoryModelsDraft(undefined, settings, catalog);
    expect(defaultDraft).toMatchObject({ provider: "kulo", connectionId: "api-vertex", model: "gemini-3.8-flash", embeddingsProvider: "onnx", rerankerProvider: "onnx" });

    const defaultHtml = renderConnForm(settings, snapshot, undefined, { providers: catalog, modelsDraft: defaultDraft });
    for (const text of [
      "理解模型来源", "Google Vertex AI", "gemini-3.8-flash", "向量与重排模型",
      "本机 ONNX / intfloat/multilingual-e5-small (384d) · 本机 ONNX / hindsight-ai/hs-rerank-1",
      'aria-expanded="false"', "向量模型（Embedding）", "重排模型（Rerank）",
    ]) {
      expect(defaultHtml).toContain(text);
    }

    for (const [label, patch, extra] of [
      ["remote embeddings", { embeddingsProvider: "openai" as const, embeddingsModel: "text-embedding-3-large" }, {}],
      ["remote reranker", { rerankerProvider: "siliconflow" as const, rerankerModel: "BAAI/bge-reranker-v2-m3" }, {}],
      ["custom ONNX model", { embeddingsModel: "BAAI/bge-m3", embeddingsDimensions: "1024" }, {}],
      ["validation error", {}, { modelsError: "请填写 TEI 向量服务地址。" }],
    ] as const) {
      const html = renderConnForm(
        settings, snapshot, undefined, { providers: catalog, modelsDraft: { ...defaultDraft, ...patch }, ...extra },
      );
      expect(html, label).toContain('aria-expanded="true"');
    }

    expect(buildMemoryModelsPayload({
      ...defaultDraft, connectionId: "openai-codex", model: "gpt-5.4",
      embeddingsProvider: "openai", embeddingsModel: "text-embedding-3-large", embeddingsBaseUrl: "https://embed.example/v1", embeddingsDimensions: "1536",
      rerankerProvider: "siliconflow", rerankerModel: "BAAI/bge-reranker-v2-m3", rerankerBaseUrl: "https://api.siliconflow.cn/v1",
    })).toEqual({
      model: { provider: "kulo", connectionId: "openai-codex", model: "gpt-5.4" },
      embeddings: { provider: "openai", model: "text-embedding-3-large", baseUrl: "https://embed.example/v1", dimensions: 1536 },
      reranker: { provider: "siliconflow", model: "BAAI/bge-reranker-v2-m3", baseUrl: "https://api.siliconflow.cn/v1" },
    });
  });

  it("prepares public requests without secrets, validates URLs, and builds assistant prefill prompts", () => {
    const req = createMemoryServiceRequest(draft, "tab-a", 3, "command-1");
    expect(req).toEqual({
      commandId: "command-1", clientId: "tab-a", expectedRevision: 3, operation: "deploy",
      model: { provider: "openai", model: "configured-model", baseUrl: "https://models.example/v1", connectionId: "api-existing" },
      embeddings: { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 },
      reranker: { provider: "onnx", model: "hindsight-ai/hs-rerank-1" },
    });
    expect(Object.keys(req)).not.toContain("secret");
    expect(() => createMemoryServiceRequest({ ...draft, baseUrl: "https://user:pw@models.example" }, "tab-a", 3)).toThrow("不能包含凭据");

    const vertexSettings = memSettings({}, {
      gatewayDisabled: true, defaultProvider: "api-vertex", defaultModel: "gemini-3.8-flash",
      customProviders: [{ id: "api-vertex", name: "Google Vertex AI", api: "google-vertex", baseUrl: "https://aiplatform.googleapis.com", vertexProject: "p", vertexLocation: "global", models: [{ id: "gemini-3.8-flash" }] }],
    });
    const autoDraft = initialMemoryServiceDraft("deploy", snapshot, vertexSettings);
    expect(autoDraft).toMatchObject({ connectionId: "api-vertex", provider: "kulo", model: "gemini-3.8-flash" });
    const emptyForm = renderToStaticMarkup(<MemoryServiceForm draft={{ ...autoDraft, model: "" }} snapshot={snapshot} settings={vertexSettings} busy={false} onChange={noop} onCancel={noop} onSubmit={noop} />);
    const selectVals = [...emptyForm.matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    expect(selectVals).toContain("未选择");
    expect(selectVals.join(" ")).not.toContain("gemini-3.8-flash");

    const conns = kuloMemoryConnections(settings, catalog);
    const customModelDraft = { ...initialMemoryModelsDraft(undefined, settings, catalog), embeddingsModel: "BAAI/bge-m3", embeddingsDimensions: "1024", rerankerModel: "BAAI/bge-reranker-v2-m3" };
    const deployPrompt = buildMemoryServicePrefillPrompt({ operation: "deploy", deviceName: "Macmini.local", draft: customModelDraft, connections: conns });
    for (const token of ["Macmini.local", "Google Vertex AI", "provider: kulo, connectionId: api-vertex", "BAAI/bge-m3", "dimensions: 1024", "onnx-community/bge-reranker-v2-m3-ONNX", "待我确认后执行"]) {
      expect(deployPrompt).toContain(token);
    }
    expect(initialMemoryModelsDraft({ embeddings: { provider: "onnx", model: "BAAI/bge-small-zh-v1.5", dimensions: 512 }, reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" } }, settings, catalog))
      .toMatchObject({ embeddingsModel: "Xenova/bge-small-zh-v1.5", rerankerModel: "onnx-community/bge-reranker-v2-m3-ONNX" });
    expect(buildMemoryServicePrefillPrompt({ operation: "deploy", retry: true, deviceName: "Macmini.local", draft: customModelDraft, connections: conns })).toContain("重新");
    expect(buildMemoryServicePrefillPrompt({ operation: "configure", deviceName: "Macmini.local", draft: { ...customModelDraft, rerankerProvider: "rrf", rerankerModel: "" }, connections: conns })).toContain("provider: rrf");
    requestMemoryAssistantPrefill(deployPrompt);
    expect(takeMemoryAssistantPrefill()).toBe(deployPrompt);
    expect(takeMemoryAssistantPrefill()).toBeNull();
  });

  it("submits credentials directly, masks saved keys, reconciles revisions, and separates runtime toggles", async () => {
    const editor = memoryConnectionEditor(settings.blocks.memory);
    const privReq = createMemoryConnectionRequest({ ...editor.draft, enabled: true, accessMode: "private-only", endpoint: "https://memory.example", endpoints: ["https://backup.example", ""], routerApiKey: "priv-key", workerApiKey: "unused-key" }, 3);
    expect(privReq.connection).toEqual({ endpoint: "https://memory.example", endpoints: ["https://backup.example"], accessMode: "private-only", banks: baseConn.banks });
    expect(privReq.routerApiKey).toBe("priv-key");
    expect(privReq.workerApiKey).toBeUndefined();

    const saved = memSettings({ hasRouterApiKey: true, hasWorkerApiKey: true });
    Object.assign(saved.blocks.memory.value, { routerApiKey: "stored-r", workerApiKey: "stored-w" });
    const savedHtml = renderConnForm(saved);
    expect(savedHtml).toContain("已保存，留空保留");
    expect(savedHtml).not.toContain("stored-r");
    expect(createMemoryConnectionRequest({ ...memoryConnectionEditor(saved.blocks.memory).draft, clearRouterApiKey: true }, 1).clearRouterApiKey).toBe(true);

    const editing = { ...editor, draft: { ...editor.draft, endpoint: "https://draft.example", routerApiKey: "draft-key" } };
    const toggle = vi.spyOn(kuloRest, "setMemoryEnabled").mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true } });
    const knowledge = vi.spyOn(kuloRest, "setMemoryKnowledgeGuidance").mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true, knowledgeGuidanceEnabled: true } });
    const enabledRes = await setSavedMemoryEnabled(settings.blocks.memory, true);
    expect(toggle).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });
    await setSavedMemoryKnowledgeGuidance(settings.blocks.memory, true);
    expect(knowledge).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });

    const acked = acknowledgeMemoryEnabled(editing, { ...settings.blocks.memory, revision: enabledRes.revision, value: enabledRes.connection }, 1);
    expect(acked).toMatchObject({ revision: 2, conflict: false, draft: { ...editing.draft, enabled: true } });
    expect(memoryConnectionDirty(acked)).toBe(true);
    expect(reconcileMemoryConnection(editing, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, enabled: true } })).toMatchObject({ revision: 1, conflict: true });
    expect(reconcileMemoryConnection(editor, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, endpoint: "http://127.0.0.1:18888" } }).draft.endpoint).toBe("http://127.0.0.1:18888");
  });

  it("guards job decisions, private secret inputs, install phases, and removes redundant job-card prose", async () => {
    const decide = vi.spyOn(kuloRest, "decideMemoryService").mockResolvedValue(snapshot);
    await expect(decideMemoryServiceJob(job, "tab-b", "confirm")).rejects.toThrow("发起操作的窗口");
    for (const status of ["awaiting-input", "running", "succeeded", "rejected"] as const) {
      await expect(decideMemoryServiceJob({ ...job, status }, "tab-a", "confirm")).rejects.toThrow("已经处理");
    }
    await decideMemoryServiceJob(job, "tab-a", "confirm");
    await decideMemoryServiceJob({ ...job, status: "failed" }, "tab-a", "confirm");
    await decideMemoryServiceJob({ ...job, id: "f1", status: "failed" }, "tab-a", "reject");
    expect(decide).toHaveBeenCalledTimes(3);

    const submit = vi.spyOn(kuloRest, "submitMemoryServiceInput").mockResolvedValue(snapshot);
    await expect(submitMemoryServiceSecret(input, "tab-b", "val")).rejects.toThrow("发起配置的窗口");
    await expect(submitMemoryServiceSecret({ ...input, expiresAt: 0 }, "tab-a", "val")).rejects.toThrow("失效");
    await submitMemoryServiceSecret(input, "tab-a", "val");
    expect(submit).toHaveBeenCalledExactlyOnceWith(input.id, { clientId: "tab-a", secret: "val" });

    const cardHtml = renderToStaticMarkup(<MemoryServiceJobCard job={job} inputs={[]} clientId="tab-a" connected onChanged={noop} />);
    expect(cardHtml).toContain("确认部署");
    expect(cardHtml).not.toContain("所选模型服务将处理记忆内容");

    const secretHtml = renderToStaticMarkup(
      <MemoryServiceJobCard
        job={{ ...job, status: "awaiting-input" }}
        inputs={[
          { ...input, id: "i-emb", field: "embeddingsApiKey", label: "向量模型 API Key" },
          { ...input, id: "i-rr", field: "rerankerApiKey", label: "重排模型 API Key" },
        ]}
        clientId="tab-a"
        connected
        onChanged={noop}
      />,
    );
    expect(secretHtml.match(/type="password"/g)).toHaveLength(2);
    expect(secretHtml).toContain('autoComplete="new-password"');

    const readyHtml = renderConnForm(
      settings, { ...snapshot, installed: true, running: true, phase: "ready", version: "1.2.1", model: job.model },
    );
    expect(readyHtml).toContain("运行中 · 1.2.1");
    const failedHtml = renderConnForm(settings, { ...snapshot, phase: "failed", model: job.model });
    expect(failedHtml).toContain("部署失败");
    expect(failedHtml).toContain("清理未完成安装");
    expect(failedHtml).not.toContain("配置本机模型");

    for (const op of ["deploy", "configure", "uninstall"] as const) expect(isMemoryDialogueOperation(op)).toBe(true);
    for (const op of ["connect", "disconnect", "check"] as const) expect(isMemoryDialogueOperation(op)).toBe(false);
    expect(
      visibleMemoryDialogueJobs([{ ...job, id: "j1", status: "rejected" }, { ...job, id: "j2", status: "succeeded" }], "tab-a"),
    ).toEqual([]);
    expect(
      visibleMemoryDialogueJobs([{ ...job, id: "j2", status: "succeeded" }], "tab-a", new Set(["j2"])).map((j) => j.id),
    ).toEqual(["j2"]);
  });

  it("renders built-in memory restraint, Hindsight takeover, and IdentityModule tabs", () => {
    const activeState: BuiltinMemoryStateView = {
      enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0,
      engineEpoch: 1, clearedAt: null, supersededByHindsight: false,
    };
    const builtHtml = renderToStaticMarkup(<BuiltinMemorySection connected initialState={activeState} />);
    expect(builtHtml).toContain("启用内置记忆");
    expect(builtHtml).toContain("清空内置记忆");
    expect(builtHtml.match(/role="switch"/g)).toHaveLength(1);
    expect(builtHtml.match(/<button\b/g)).toHaveLength(1);

    const takeoverHtml = renderToStaticMarkup(
      <BuiltinMemorySection connected hindsightEnabled initialState={{ ...activeState, supersededByHindsight: true }} />,
    );
    expect(takeoverHtml).toContain("由 Hindsight 接管");
    expect(takeoverHtml.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).toContain("disabled");

    const failoverHtml = renderToStaticMarkup(<BuiltinMemorySection connected hindsightEnabled initialState={activeState} />);
    expect(failoverHtml).not.toContain("由 Hindsight 接管");
    expect(failoverHtml.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).not.toContain("disabled");

    const loadingHtml = renderToStaticMarkup(<BuiltinMemorySection connected />);
    expect(loadingHtml).not.toContain("已启用");
    expect(loadingHtml.match(/<button\b[^>]*>清空内置记忆<\/button>/)?.[0]).toContain("disabled");

    const collapsedPanel = renderToStaticMarkup(
      <MemoryServicePanel settings={memSettings({ value: { ...baseConn, enabled: false } })} onSettingsUpdated={noop} />,
    );
    expect(collapsedPanel).toContain("Hindsight 记忆服务（高级）");
    expect(collapsedPanel).toContain('aria-expanded="false"');
    const expandedPanel = renderToStaticMarkup(
      <MemoryServicePanel settings={memSettings({ value: { ...baseConn, enabled: true } })} onSettingsUpdated={noop} />,
    );
    expect(expandedPanel).toContain('aria-expanded="true"');
    expect(expandedPanel).toMatch(/<h3\b[^>]*>长期记忆<\/h3>/);

    const idSettings = memSettings({
      hasRouterApiKey: true,
      hasWorkerApiKey: true,
      value: { ...baseConn, endpoints: ["https://b1.example", "https://b2.example"] },
    });
    const idHtml = renderToStaticMarkup(<IdentityModule settings={idSettings} onSettingsUpdated={noop} />);
    for (const label of ["身份约定", "协作关系", "长期记忆", "近期工作", "备用地址 1", "备用地址 2"]) {
      expect(idHtml).toContain(label);
    }
    expect(idHtml).not.toContain("工作台名称");
    expect(idHtml.match(/data-inert="true"/g)).toHaveLength(3);

    const asyncNoop = async () => {};
    const asyncSaved = async () => true;
    const controls: PersonalityControls = {
      snapshot: {
        revision: 2,
        settings: { relationshipUpdate: { enabled: true, intervalDays: 1 }, recentWorkEnabled: true },
        relationshipStatus: { lastCheckedAt: 1, lastUpdatedAt: 1, nextRunAt: 2, lastResult: "unchanged" },
        identityProposal: null,
      },
      schedule: { enabled: true, intervalDays: 1 },
      setSchedule: noop,
      loading: false,
      error: undefined,
      conflict: false,
      saving: false,
      savingField: null,
      dirty: false,
      recent: null,
      recentLoading: false,
      recentError: undefined,
      refresh: asyncNoop,
      loadRecent: asyncNoop,
      saveSchedule: asyncSaved,
      setRelationshipEnabled: asyncSaved,
      setRecentEnabled: asyncSaved,
      retryRelationship: asyncSaved,
      retryRecent: asyncSaved,
      dismissProposal: asyncNoop,
      discard: noop,
      reload: asyncNoop,
    };
    const relHtml = renderToStaticMarkup(<RelationshipUpdateControls controls={controls} />);
    expect(relHtml).toContain("更新间隔");
    expect(relHtml).not.toContain("无需更新");
  });
});
