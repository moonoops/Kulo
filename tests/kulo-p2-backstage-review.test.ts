import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { completeAntigravity } from "../packages/env/src/antigravity-completion.js";
import type { ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import { ExternalAgentService, isExternalAgentRequest } from "../packages/env/src/external-agents.js";
import type { CompletionRequest } from "../packages/env/src/external-model-completion.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { hasActiveInFlightBackstageReview, reconcilePendingProactiveDeliveries } from "../packages/hub/src/assistant-delivery.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import {
  BackstageBudgetDoc, BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS, BACKSTAGE_THINKING_HEADROOM_TOKENS,
  claimExpiredBackstageDraftForRecoveryInTx, collectScopedForgottenTerms,
  evaluateWakeViaBackstageReview, formatBackstageDayKey, grantBackstageDirectApiInTx,
  grantBackstageSubscriptionInTx, hasInFlightBackstageReview, inspectBackstageInferenceAuthorization,
  inspectBackstageWakePolicy, inspectBackstageWakeRestriction,
  isBackstageInferenceAuthorized, revokeBackstageDirectApiInTx, revokeBackstageSubscriptionInTx,
  runBackstageReview, setBackstageLocalOnlyInTx, settleBackstageReviewTaskInTx, type BackstageReviewHost,
} from "../packages/hub/src/backstage-review.js";
import { parseBackstageVerdict } from "../packages/hub/src/backstage-review-evidence.js";
import { snapshotObservedConnectorEpochs } from "../packages/hub/src/connector-epochs.js";
import { installedGrantKey } from "../packages/hub/src/installed-model.js";
import { PersonalityDoc } from "../packages/hub/src/personality.js";
import { admitProactiveDeliveryInTx, isRecoverableProactiveDelivery, ProactiveDeliveryDoc, settleProactiveDeliveryInTx } from "../packages/hub/src/proactive-delivery.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { getObservedConnectorEpoch, setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc } from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { createGoalInTx, recordWorkCommitmentInTx } from "../packages/hub/src/work-continuity.js";
import { WorkContinuityDoc } from "../packages/hub/src/work-continuity-doc.js";
import { spyAmbientCompletion } from "./helpers/ambient-stream.js";
import { createFakeAcpPipe, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, extractSystemText } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

type ModelCompleteCall = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;

function makeExternalClient(kind: "pi" | "antigravity", envId = "local", verifiedAt = 10): P.ExternalClientConnection {
  return {
    id: `${kind}:${envId}`,
    envId,
    kind,
    verifiedAt,
    updatedAt: verifiedAt,
    version: "1.0.0",
    models: [{ id: kind === "pi" ? "catalog/model/a" : "gemini-4-neon", name: "Test", efforts: ["low", "medium", "high"] }],
    capabilities: { mainBrain: true, cancel: true, resume: true, models: true, permissions: true, collaboration: false, terminalEvidence: "native" },
  };
}

function makeMainBrainAssistant(c: P.ExternalClientConnection, thinkingLevel = "high"): P.TopicAssistant {
  return {
    defaultModel: "",
    thinkingLevel,
    mainBrain: {
      clientId: c.id,
      provider: P.mainBrainProviderId(c.kind),
      modelId: c.models[0]!.id,
      thinkingLevel,
    },
  };
}

function makeReviewHost(fx: Awaited<ReturnType<typeof createHubFixture>>, overrides: Partial<BackstageReviewHost> = {}): BackstageReviewHost {
  vi.spyOn(fx.hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  return {
    harness: fx.hub.harness,
    ambient: fx.hub.ambientModel,
    identityFiles: fx.hub.identityFiles,
    getIdentityDir: () => fx.identityDir,
    getAgentName: () => "Kulo",
    getUserName: () => "Alex",
    getLanguage: () => "zh-CN",
    redact: (s) => s.replace(/TOP_SECRET_TOKEN/g, "[REDACTED]"),
    ...overrides,
  };
}

async function authorizeApiReviewFixture(fx: Awaited<ReturnType<typeof createHubFixture>>) {
  vi.spyOn(fx.hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  await fx.hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
  await fx.hub.harness.commit(async (tx) => {
    const asst = await tx.doc(AssistantDoc);
    asst.enabled = true;
    asst.lark = { enabled: true, selectedProfiles: [] };
    asst.spark = { enabled: true };
    await setSubconsciousRuntimeModeInTx(tx, "active");
  }, BG);
}

describe("P2-A Backstage Review Protocol Chain & Isolated Short Inference Engine", () => {
  describe("1. 5+1 purpose='backstage_review' protocol chain & legacy Env 409 blocking (§2.2)", () => {
    it("validates purpose whitelist in external-agent-validation and preserves legacy requests", () => {
      const basePi: CompletionRequest = {
        operation: "model_complete",
        binding: { kind: "pi", executable: process.execPath, envId: "desk", verifiedAt: 1 },
        systemPrompt: "review",
        userContent: '{"delta":1}',
        modelId: "provider/model",
        thinkingLevel: "low",
        maxTokens: 512,
      };
      const baseAgy: CompletionRequest = {
        ...basePi,
        binding: { kind: "antigravity", envId: "local", verifiedAt: 1 },
        modelId: "gemini-4-neon",
      };
      for (const req of [basePi, baseAgy]) {
        expect(isExternalAgentRequest(req)).toBe(true);
        expect(isExternalAgentRequest({ ...req, purpose: "kulo_review" })).toBe(true);
        expect(isExternalAgentRequest({ ...req, purpose: "backstage_review" })).toBe(true);
        expect(isExternalAgentRequest({ ...req, purpose: "chat" as never })).toBe(false);
        expect(isExternalAgentRequest({ ...req, purpose: "" as never })).toBe(false);
        expect(isExternalAgentRequest({ ...req, extraField: 1 } as never)).toBe(false);
      }
      expect(P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY).toBe("backstage-review-v1");
    });

    it("keeps kulo-review statistical identity intact while isolating backstage_review in agy-backstage- with zero tools", async () => {
      const runAgy = async (
        purpose: P.ExternalModelCompletionPurpose | undefined,
        onReadyTurn: (acp: ReturnType<typeof createFakeAcpPipe>, turn: Parameters<NonNullable<FakeAcpHarnessOptions["onTurn"]>>[0]) => void,
      ) => {
        const acp = createFakeAcpPipe({
          onTurn(turn) {
            onReadyTurn(acp, turn);
          },
        });
        const stateDir = useTempDir("kulo-p2-agy");
        const cleanup = vi.fn(async () => true);
        const req: CompletionRequest = {
          operation: "model_complete",
          binding: { kind: "antigravity", envId: "local", verifiedAt: 10 },
          modelId: "gemini-4-neon",
          thinkingLevel: "high",
          systemPrompt: "Judge JSON",
          userContent: '{"item":1}',
          maxTokens: 400,
          ...(purpose ? { purpose } : {}),
        };
        const res = await completeAntigravity(req, {
          stateDir,
          executable: process.execPath,
          signal: new AbortController().signal,
          redact: (s) => s,
          pipe: async (spec) => ({ ...(await acp.pipeFactory(spec)), cleanup }),
        });
        return { res, acp, stateDir, cleanup };
      };

      // 1) Default & explicit kulo_review preserve exact statistical reviewer prompt and agy-review- directory
      for (const purpose of [undefined, "kulo_review"] as const) {
        let agentDoc = "";
        const { acp, stateDir } = await runAgy(purpose, (liveAcp, turn) => {
          const { cwd } = liveAcp.latestPipe!.options;
          agentDoc = fs.readFileSync(path.join(cwd, ".agents/agents/kulo-review/agent.md"), "utf8");
          turn.emitText('{"ok":true}');
          turn.finish();
        });
        expect(agentDoc).toBe([
          "---", "name: kulo-review", "description: Kulo statistical reviewer", "mainAgent: true",
          "subagent: false", "tools: []", "---", "", "Review only the aggregate figures provided. Do not use tools.", "",
        ].join("\n"));
        expect(acp.latestPipe!.options.args).toEqual([
          "acp", "--process-per-session", "--agent", "kulo-review",
          "--include-default-customizations=false", "--gemini-dir", expect.stringContaining("agy-review-"),
        ]);
        expect(fs.readdirSync(stateDir)).toEqual([]);
      }

      // 2) backstage_review uses kulo-backstage-review, tools: [], agy-backstage- temp dir
      let backstageDoc = "";
      const bs = await runAgy("backstage_review", (liveAcp, turn) => {
        const { cwd } = liveAcp.latestPipe!.options;
        backstageDoc = fs.readFileSync(path.join(cwd, ".agents/agents/kulo-backstage-review/agent.md"), "utf8");
        turn.emitText('{"outcome":"silent_decided","disposition":"record","whyEvidence":"ok","whyDelivery":"quiet"}');
        turn.finish();
      });
      expect(backstageDoc).toContain("name: kulo-backstage-review");
      expect(backstageDoc).toContain("tools: []");
      expect(bs.acp.latestPipe!.options.args).toEqual([
        "acp", "--process-per-session", "--agent", "kulo-backstage-review",
        "--include-default-customizations=false", "--gemini-dir", expect.stringContaining("agy-backstage-"),
      ]);
      expect(fs.readdirSync(bs.stateDir)).toEqual([]);

      // 3) backstage_review immediately stops and fails on any tool or permission event
      for (const badEvent of ["tool", "permission"] as const) {
        const acp = createFakeAcpPipe({
          onTurn(turn) {
            if (badEvent === "tool") turn.emitTool("bash");
            else acp.emit({
              method: "session/request_permission",
              id: "perm-1",
              params: { sessionId: acp.latestSessionId, toolCall: { title: "Read" }, options: [{ optionId: "allow", kind: "allow_once" }] },
            });
            turn.emitText('{"outcome":"silent_decided"}');
            turn.finish();
          },
        });
        const stateDir = useTempDir("kulo-p2-agy-stop");
        await expect(completeAntigravity({
          operation: "model_complete",
          binding: { kind: "antigravity", envId: "local", verifiedAt: 10 },
          modelId: "gemini-4-neon",
          thinkingLevel: "high",
          systemPrompt: "Judge",
          userContent: "{}",
          maxTokens: 400,
          purpose: "backstage_review",
        }, {
          stateDir,
          executable: process.execPath,
          signal: new AbortController().signal,
          redact: (s) => s,
          pipe: async (spec) => ({ ...(await acp.pipeFactory(spec)), cleanup: async () => true }),
        })).rejects.toThrow(/Antigravity review failed/);
        expect(fs.readdirSync(stateDir)).toEqual([]);
      }
    });

    it("forwards purpose='backstage_review' to Pi with --no-session --no-tools --no-mcp hard isolation", async () => {
      const root = useTempDir("kulo-p2-pi");
      stubEnv({ PI_CODING_AGENT_DIR: path.join(root, "pi") });
      const specs: ExternalAgentPipeOptions[] = [];
      const inputs: string[] = [];
      const modelId = "kulo-fixture/synthetic";
      const svc = new ExternalAgentService({
        envId: "desk",
        rootDir: path.join(root, "ws"),
        projectRegistry: new ProjectDirectoryRegistry({
          deviceId: "desk",
          filePath: path.join(root, "private", "grants.json"),
          scratchRoot: path.join(root, "scratch"),
        }),
        pipeFactory: async (spec) => {
          specs.push(spec);
          let exit!: (code: number) => void;
          const exited = new Promise<number>((r) => { exit = r; });
          const emit = (ev: object) => spec.onStdout(Buffer.from(JSON.stringify({ type: "extension_ui_request", ...ev }) + "\n"));
          setImmediate(() => emit({ method: "input", id: "r1", title: JSON.stringify({ modelId, thinkingLevel: "low" }) }));
          return {
            exited,
            close: () => exit(0),
            write: (line) => {
              inputs.push(line);
              emit({ method: "notify", notifyType: "info", message: JSON.stringify({ type: "model_completion", modelId, text: '{"outcome":"silent_decided"}', tokens: 20 }) });
            },
          };
        },
      });
      registerCleanup(() => svc.close());

      const res = await svc.request({
        operation: "model_complete",
        binding: { kind: "pi", executable: process.execPath, envId: "desk", verifiedAt: 1 },
        modelId,
        thinkingLevel: "low",
        systemPrompt: "backstage",
        userContent: '{"k":1}',
        maxTokens: 600,
        purpose: "backstage_review",
      });
      expect(res).toMatchObject({ type: "model_completion", modelId, text: '{"outcome":"silent_decided"}' });
      expect(specs[0]?.args).toEqual(expect.arrayContaining(["--no-session", "--no-tools", "--no-mcp"]));
      const forwarded = JSON.parse(JSON.parse(inputs[0]!).value);
      expect(forwarded.purpose).toBe("backstage_review");
    });

    it("explicitly 409-blocks remote legacy Envs lacking BACKSTAGE_REVIEW_COMPLETION_CAPABILITY and reserves 2048 thinking headroom", async () => {
      let seenBoundMaxTokens = 0;
      const fx = await createHubFixture({
        enableLocalEnv: true,
        provider: "openai",
        modelId: "reasoning-pro",
        scripted: { provider: "openai", models: [{ id: "reasoning-pro", reasoning: true, maxTokens: 16_384 }] },
        ambient: (_ctx, call) => {
          seenBoundMaxTokens = call.options?.maxTokens ?? 0;
          return fauxAssistantMessage(fauxText('{"outcome":"silent_decided","disposition":"record","whyEvidence":"e","whyDelivery":"d"}'), {
            usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140 },
          });
        },
      });
      vi.spyOn(fx.hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
      const localAgy = makeExternalClient("antigravity", fx.hub.envManager.localEnvId);
      const legacyRemotePi = makeExternalClient("pi", "legacy-remote");
      const upgradedRemoteAgy = makeExternalClient("antigravity", "modern-remote");

      const envs = [
        makeEnvDescriptor({ id: fx.hub.envManager.localEnvId, rootDir: fx.localEnvRoot, capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY] }),
        makeEnvDescriptor({ id: "legacy-remote", rootDir: fx.localEnvRoot, capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY] }),
        makeEnvDescriptor({
          id: "modern-remote",
          rootDir: fx.localEnvRoot,
          capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY, P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY],
        }),
      ];
      vi.spyOn(fx.hub.envManager, "listEnvs").mockReturnValue(envs);
      vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
      const calls: ModelCompleteCall[] = [];
      vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
        if (req.operation === "model_complete") {
          calls.push(req);
          return { type: "model_completion", modelId: req.modelId, text: '{"outcome":"silent_decided"}', tokens: 30 };
        }
        throw new Error(`unexpected op ${req.operation}`);
      });

      await fx.hub.harness.commit(async (tx) => {
        const cfg = await tx.doc(KuloSettingsDoc);
        for (const c of [localAgy, legacyRemotePi, upgradedRemoteAgy]) {
          applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
        }
      }, BG);
      await fx.hub.refreshLiveSettings();

      const settings = (await fx.hub.harness.snapshot(KuloSettingsDoc, BG))!;
      const legacyMb = makeMainBrainAssistant(legacyRemotePi, "high").mainBrain!;
      const legacyKey = installedGrantKey(settings.externalClients, legacyMb)!;

      // Legacy remote Env WITHOUT backstage-review-v1 MUST throw 409 and send 0 network requests!
      await expect(fx.hub.ambientModel.completeInstalled(legacyMb, legacyKey, {
        purpose: "backstage_review",
        systemPrompt: "sys",
        userContent: "usr",
        maxTokens: 500,
      })).rejects.toMatchObject({ status: 409, code: "backstage_review_env_unsupported" });
      expect(calls).toHaveLength(0);

      // Local Env & upgraded remote Env succeed, forward purpose: "backstage_review", and reserve +2048 thinking headroom
      for (const client of [localAgy, upgradedRemoteAgy]) {
        const mb = makeMainBrainAssistant(client, "high").mainBrain!;
        const key = installedGrantKey(settings.externalClients, mb)!;
        await fx.hub.ambientModel.completeInstalled(mb, key, {
          purpose: "backstage_review",
          systemPrompt: "sys",
          userContent: "usr",
          maxTokens: 500,
        });
      }
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ purpose: "backstage_review", maxTokens: 500 + BACKSTAGE_THINKING_HEADROOM_TOKENS });
      expect(calls[1]).toMatchObject({ purpose: "backstage_review", maxTokens: 500 + BACKSTAGE_THINKING_HEADROOM_TOKENS });

      // Built-in completeBoundText also reserves +2048 thinking headroom even when onUsage is attached
      let metered: number | undefined;
      await fx.hub.ambientModel.completeBoundText("openai", "reasoning-pro", {
        purpose: "backstage_review",
        systemPrompt: "sys",
        userContent: "usr",
        maxTokens: 600,
        onUsage: (t) => { metered = t; },
      });
      expect(seenBoundMaxTokens).toBe(600 + BACKSTAGE_THINKING_HEADROOM_TOKENS);
      expect(metered).toBeGreaterThan(0);
    });
  });

  describe("2. Subscription explicit consent + bindingKey gate & three-base iso-execution", () => {
    it("blocks acp:antigravity and acp:pi without explicit consent or after bindingKey drift, and runs when granted", async () => {
      const fx = await createHubFixture({ enableLocalEnv: true, fallback: "unexpected fallback" });
      const agy = makeExternalClient("antigravity", fx.hub.envManager.localEnvId, 10);
      const pi = makeExternalClient("pi", fx.hub.envManager.localEnvId, 10);
      const envs = [makeEnvDescriptor({
        id: fx.hub.envManager.localEnvId,
        rootDir: fx.localEnvRoot,
        capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY, P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY],
      })];
      vi.spyOn(fx.hub.envManager, "listEnvs").mockReturnValue(envs);
      vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));

      const calls: ModelCompleteCall[] = [];
      vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
        if (req.operation === "probe" || req.operation === "prewarm") {
          const c = req.binding.kind === "pi" ? pi : agy;
          return { type: "detection", detection: { ...c, installed: true, authenticated: true } };
        }
        if (req.operation === "model_complete") {
          calls.push(req);
          return {
            type: "model_completion",
            modelId: req.modelId,
            text: JSON.stringify({
              outcome: "publish_requested",
              disposition: "deliver",
              draftText: "顺手提醒一下，迁移报告已核对好，下午有空可以瞄一眼。",
              whyEvidence: "报告哈希已更新",
              whyDelivery: "在工作时段且对下午评审有直接帮助",
            }),
            tokens: 48,
          };
        }
        throw new Error(`unexpected ${req.operation}`);
      });

      const connectClients = async (...clients: P.ExternalClientConnection[]) => {
        await fx.hub.harness.commit(async (tx) => {
          const cfg = await tx.doc(KuloSettingsDoc);
          for (const c of clients) applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
        }, BG);
        await fx.hub.refreshLiveSettings();
      };
      await connectClients(agy, pi);

      const setKuloBrain = async (c: P.ExternalClientConnection) => {
        const kulo = (await fx.hub.collaboration.listAgents()).find((a) => a.id === "kulo")!;
        const { model, roles } = fx.hub.getSettingsView().blocks;
        await fx.hub.collaboration.saveAgent({
          ...kulo,
          assistant: makeMainBrainAssistant(c, "high"),
          expectedModelRevision: model.revision,
          expectedRolesRevision: roles.revision,
        });
      };

      const host = makeReviewHost(fx);

      for (const client of [agy, pi]) {
        await setKuloBrain(client);

        // 1) Without explicit consent -> immediately blocked with 0 LLM calls
        const noConsent = await runBackstageReview(host, {
          candidateKey: `sub-no-consent-${client.kind}`,
          title: "迁移报告更新",
          summary: "v3 已出",
        });
        expect(noConsent.outcome).toBe("blocked");
        expect(noConsent.errorCode).toBe("backstage_subscription_consent_required");
        expect(noConsent.llmCalls).toBe(0);

        // 2) Grant explicit consent + pin bindingKey: still blocked in shadow mode until active mode is explicitly enabled!
        const grant = await fx.hub.harness.commit((tx) => grantBackstageSubscriptionInTx(tx, { consent: "granted" }), BG);
        expect(grant.consent).toBe("granted");
        expect(grant.bindingKey).toBeTruthy();

        const shadowBlocked = await runBackstageReview(host, {
          candidateKey: `sub-shadow-${client.kind}`,
          title: "迁移报告更新",
          summary: "v3 已出",
        });
        expect(shadowBlocked.outcome).toBe("blocked");
        expect(shadowBlocked.errorCode).toBe("backstage_shadow_mode");
        expect(shadowBlocked.llmCalls).toBe(0);

        await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
        const allowed = await runBackstageReview(host, {
          candidateKey: `sub-granted-${client.kind}`,
          title: "迁移报告更新",
          summary: "v3 已出",
        });
        expect(allowed.outcome).toBe("publish_requested");
        expect(allowed.disposition).toBe("deliver");
        expect(allowed.draftText).toContain("迁移报告已核对好");
        expect(allowed.llmCalls).toBe(1);
        expect(calls.at(-1)?.purpose).toBe("backstage_review");
        expect(calls.at(-1)?.binding.kind).toBe(client.kind);

        // 3) Re-verifying client changes verifiedAt -> bindingKey drifts -> immediately blocked with 0 extra calls!
        const beforeDriftCalls = calls.length;
        await connectClients({ ...client, verifiedAt: client.verifiedAt! + 99 });
        const drifted = await runBackstageReview(host, {
          candidateKey: `sub-drifted-${client.kind}`,
          title: "漂移后新事件",
          summary: "v4 已出",
        });
        expect(drifted.outcome).toBe("blocked");
        expect(drifted.errorCode).toBe("backstage_subscription_binding_drifted");
        expect(drifted.llmCalls).toBe(0);
        expect(calls).toHaveLength(beforeDriftCalls);

        // Reset mode & grant before next provider iteration so next provider tests consent_required cleanly
        await fx.hub.harness.commit(async (tx) => {
          await setSubconsciousRuntimeModeInTx(tx, "shadow");
          await grantBackstageSubscriptionInTx(tx, { consent: "declined" });
        }, BG);
      }
    });
  });

  describe("3. Three-track usage, zero-delta 0-call & foreground preemption", () => {
    it("counts distinct reviews without a daily cap and preserves duplicate suppression, requested accounting and foreground preemption", async () => {
      let ambientCalls = 0;
      const fx = await createHubFixture({
        ambient: () => {
          ambientCalls++;
          return JSON.stringify({
            outcome: "silent_decided",
            disposition: "record",
            whyEvidence: "仅常规同步",
            whyDelivery: "无需打扰用户",
          });
        },
      });
      const fixedNow = Date.parse("2026-12-25T10:00:00Z");
      let fgBusy = false;
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, {
        now: () => fixedNow,
        timezone: () => "UTC",
        isForegroundBusy: () => fgBusy,
      });

      // 1) No effective delta -> 0 LLM calls
      const zeroDelta = await runBackstageReview(host, {
        candidateKey: "cand-zero",
        title: "无变化轮询",
        summary: "一切照旧",
        hasEffectiveDelta: false,
      });
      expect(zeroDelta.outcome).toBe("silent_decided");
      expect(zeroDelta.llmCalls).toBe(0);
      expect(ambientCalls).toBe(0);

      // Four distinct spontaneous reviews, then a duplicate and a fresh fifth review.
      for (let i = 1; i <= 4; i++) {
        const res = await runBackstageReview(host, {
          candidateKey: `cand-unreq-${i}`,
          track: "unrequested",
          title: `自发事件 ${i}`,
          summary: `增量内容 ${i}`,
        });
        expect(res.outcome).toBe("silent_decided");
        expect(res.llmCalls).toBe(1);
      }
      expect(ambientCalls).toBe(4);

      // Unchanged input fingerprint on an existing candidate -> 0 extra LLM calls
      const dupFp = await runBackstageReview(host, {
        candidateKey: "cand-unreq-1",
        track: "unrequested",
        title: "自发事件 1",
        summary: "增量内容 1",
      });
      expect(dupFp.outcomeReason).toBe("unchanged_fingerprint");
      expect(dupFp.llmCalls).toBe(0);
      expect(ambientCalls).toBe(4);

      // Fresh input on the same day is still reviewed.
      const fifth = await runBackstageReview(host, {
        candidateKey: "cand-unreq-5",
        track: "unrequested",
        title: "自发事件 5",
        summary: "增量内容 5",
      });
      expect(fifth.outcome).toBe("silent_decided");
      expect(fifth.llmCalls).toBe(1);
      expect(ambientCalls).toBe(5);

      // 3) Explicit `requested` track uses independent budget and STILL runs!
      const requestedRes = await runBackstageReview(host, {
        candidateKey: "cand-req-1",
        track: "requested",
        requested: true,
        title: "用户明确要求盯的构建结果",
        summary: "CI 刚跑完",
      });
      expect(requestedRes.outcome).toBe("silent_decided");
      expect(requestedRes.deliveryStatus).toBe("owed");
      expect(requestedRes.llmCalls).toBe(1);
      expect(ambientCalls).toBe(6);

      const budgetSnap = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      const dayKey = formatBackstageDayKey(fixedNow, "UTC");
      const bucket = budgetSnap.buckets[dayKey]!;
      expect(bucket.unrequestedCalls).toBe(5);
      expect(bucket.requestedCalls).toBe(1);
      expect(bucket.llmCalls).toBe(6);
      expect(bucket.zeroDeltaSkips).toBe(2);
      expect(bucket.meteredThinkingHeadroomTokens).toBe(6 * BACKSTAGE_THINKING_HEADROOM_TOKENS);

      // 4) Foreground priority preemption -> immediately yields as `uncertain` (0 extra LLM calls, never `silent_decided`)
      fgBusy = true;
      const preempted = await runBackstageReview(host, {
        candidateKey: "cand-req-preempt",
        track: "requested",
        requested: true,
        title: "前台正忙时的后台唤醒",
        summary: "等待让路",
      });
      expect(preempted.outcome).toBe("uncertain");
      expect(preempted.outcomeReason).toBe("foreground_busy_preempted");
      expect(preempted.retryable).toBe(true);
      expect(preempted.deliveryStatus).toBe("owed");
      expect(preempted.llmCalls).toBe(0);
    });
  });

  describe("4. Controlled max-1 Hub-authorized evidence fetch (needs_evidence) & loop breaker", () => {
    it("accepts one batch of authorized event searches and shares the evidence budget across all results", async () => {
      const requests = [
        { op: "search", query: "合同更新", sources: ["spark"] },
        { op: "search", query: "新排期", sources: ["lark:work"] },
      ];
      const prompts: string[] = [], payloads: string[] = [], searches: string[] = [];
      const fx = await createHubFixture({
        ambient: ctx => {
          prompts.push(extractSystemText(ctx));
          payloads.push(String(ctx.messages.at(-1)?.content));
          return JSON.stringify(prompts.length === 1
            ? { outcome: "needs_evidence", requests: [...requests, requests[0]] }
            : { outcome: "silent_decided", disposition: "record", whyEvidence: "排期已调整", whyDelivery: "没有待办" });
        },
      });
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async ({ query, maxItems }) => {
          searches.push(query.query);
          const sourceApp = query.sourceApps?.[0];
          return {
            authorized: true, signalCoverage: sourceApp === "spark" ? "complete" : "partial",
            items: Array.from({ length: maxItems }, (_, i) => ({
              id: sourceApp + "-" + i, sourceApp, summary: query.query + " TOP_SECRET_TOKEN " + "事实".repeat(400),
            })),
          };
        },
      });
      const result = await runBackstageReview(host, {
        title: "更新状态", summary: "检查合同进度", track: "requested", signalCoverage: "complete",
      });
      expect(result).toMatchObject({ outcome: "silent_decided", usedEvidencePass: true, llmCalls: 2 });
      expect(searches).toEqual(["合同更新", "新排期"]);
      expect(prompts[0]).toContain('"op":"search"');
      expect(prompts[0]).not.toContain('"op":"read"');
      expect(prompts[1]).not.toContain('"op":"search"');
      const { supplementaryEvidence: items, signalCoverage } = JSON.parse(payloads[1]!);
      expect(signalCoverage).toBe("partial");
      expect(items.slice(0, 2).map((e: { id: string }) => e.id)).toEqual(["spark-0", "lark:work-0"]);
      expect(items.map((e: { summary: string }) => e.summary).join("").length).toBeLessThanOrEqual(3200);
      expect(items.length).toBeLessThanOrEqual(6);
      expect(payloads[1]).not.toContain("TOP_SECRET_TOKEN");
      expect(result.usedEvidenceEventIds).toEqual(items.map((e: { id: string }) => e.id));
    });

    it("rejects unsupported operations, mixed formats and a failed authorization anywhere in the batch", async () => {
      const good = { op: "search", query: "项目进度" };
      for (const requests of [[good, { op: "read", ref: "private" }], [{ ...good, before: 1000 }], [good, { op: "status" }]]) {
        expect(parseBackstageVerdict(JSON.stringify({ outcome: "needs_evidence", requests }), {
          allowEvidencePass: true, redact: s => s, forgottenTerms: [],
        })).toMatchObject({ ok: false, reason: "invalid_evidence_query" });
      }
      expect(parseBackstageVerdict(JSON.stringify({ outcome: "needs_evidence", requests: [good], evidenceQuery: "混用" }), {
        allowEvidencePass: true, redact: s => s, forgottenTerms: [],
      })).toMatchObject({ ok: false, reason: "invalid_evidence_query" });
      expect(parseBackstageVerdict(JSON.stringify({ outcome: "publish_requested", requests: [good], draftText: "含糊结果" }), {
        allowEvidencePass: true, redact: s => s, forgottenTerms: [],
      })).toMatchObject({ ok: false, reason: "invalid_evidence_query" });
      expect(parseBackstageVerdict(JSON.stringify({ outcome: "needs_evidence", evidenceQuery: { query: "旧查询", sourceApps: [] } }), {
        allowEvidencePass: true, redact: s => s, forgottenTerms: [],
      })).toMatchObject({ ok: true, query: { query: "旧查询" } });
      const fx = await createHubFixture({ ambient: () => JSON.stringify({
        outcome: "needs_evidence", requests: [good, { op: "search", query: "未授权来源" }],
      }) });
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, { fetchAuthorizedEvidence: async ({ query }) =>
        query.query === good.query ? { authorized: true, items: [{ sourceApp: "spark", summary: "已完成" }] }
          : { authorized: false, reason: "evidence_source_revoked" } });
      expect(await runBackstageReview(host, { title: "核实", summary: "进度", track: "requested" })).toMatchObject({
        outcome: "blocked", outcomeReason: "evidence_source_revoked", llmCalls: 1, usedEvidencePass: true,
      });
    });

    it("keeps personal event searches unavailable for group decisions even if a model requests the legacy format", async () => {
      const prompts: string[] = [];
      const fx = await createHubFixture({ ambient: ctx => {
        prompts.push(extractSystemText(ctx));
        return JSON.stringify({ outcome: "needs_evidence", evidenceQuery: { query: "新的合同" } });
      } });
      await authorizeApiReviewFixture(fx);
      const member = await fx.hub.collaboration.saveAgent({ name: "Aria", instructions: "", memory: "" });
      const group = await fx.hub.collaboration.saveTopic({ title: "讨论", members: ["kulo", member.id] });
      const fetchAuthorizedEvidence = vi.fn(async () => ({ authorized: true, items: [{ summary: "个人摘要" }] }));
      const result = await runBackstageReview(makeReviewHost(fx, { fetchAuthorizedEvidence }), {
        topicId: group.id, conversationId: group.conversationId, title: "核实", summary: "进度", track: "requested",
      });
      expect(fetchAuthorizedEvidence).not.toHaveBeenCalled();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('"op":"search"');
      expect(result).toMatchObject({ outcome: "uncertain", llmCalls: 1, usedEvidencePass: false });
    });

    it("allows at most 1 authorized sanitized evidence fetch and maps a second needs_evidence to uncertain", async () => {
      const seenUserPayloads: string[] = [];
      let mode: "resolve_on_second" | "infinite_needs_evidence" = "resolve_on_second";
      let pass = 0;

      const fx = await createHubFixture({
        ambient: (ctx) => {
          pass++;
          const lastMsg = ctx.messages.at(-1);
          const payload = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
          seenUserPayloads.push(payload);
          if (pass === 1 || mode === "infinite_needs_evidence") {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "需核实报价邮件是否有后续补充附件",
              whyDelivery: "确认前不盲目提醒",
              evidenceQuery: { query: "报价 附件", sourceApps: ["spark-mail"] },
            });
          }
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "刚帮你核对了一下，对方补充的合同附件已经发到邮箱了，今天下班前确认即可。",
            whyEvidence: "补证确认附件已到达",
            whyDelivery: "涉及今天下班节点，值得提醒",
          });
        },
      });

      let fetchCalls = 0;
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async (req) => {
          fetchCalls++;
          expect(req.topicId).toBe("root");
          return {
            authorized: true,
            signalCoverage: "partial",
            items: [
              { id: "ev-mail-1", sourceApp: "spark-mail", summary: "对方已补发附件 v2，含 TOP_SECRET_TOKEN" },
              { id: "ev-health-1", sourceApp: "apple-health", isPrivateHealth: true, summary: "心率变异性 42ms 私密健康数据" },
            ],
          };
        },
      });

      // Case A: Pass 1 needs_evidence -> 1 Hub evidence fetch (redacted & privateHealth stripped) -> Pass 2 deliver
      const resolved = await runBackstageReview(host, {
        candidateKey: "ev-case-a",
        track: "requested",
        title: "核对报价后续",
        summary: "检查是否有新邮件",
      });
      expect(fetchCalls).toBe(1);
      expect(resolved.usedEvidencePass).toBe(true);
      expect(resolved.llmCalls).toBe(2);
      expect(resolved.outcome).toBe("publish_requested");
      expect(resolved.draftText).toContain("合同附件已经发到邮箱");
      expect(seenUserPayloads[1]).toContain("[REDACTED]");
      expect(seenUserPayloads[1]).not.toContain("TOP_SECRET_TOKEN");
      expect(seenUserPayloads[1]).not.toContain("心率变异性");
      expect(seenUserPayloads[1]).not.toContain("apple-health");

      // Case B: Model stubbornly returns needs_evidence on Pass 2 -> strictly capped at 2 calls, lands in `uncertain`
      pass = 0;
      mode = "infinite_needs_evidence";
      const exhausted = await runBackstageReview(host, {
        candidateKey: "ev-case-b",
        track: "requested",
        title: "持续缺失证据事项",
        summary: "模拟模型死循环补证",
      });
      expect(fetchCalls).toBe(2);
      expect(exhausted.llmCalls).toBe(2);
      expect(exhausted.outcome).toBe("uncertain");
      expect(exhausted.outcomeReason).toBe("needs_evidence_exhausted");
      expect(exhausted.deliveryStatus).toBe("owed");

      // Case C: Unauthorized evidence query -> blocked without running Pass 2
      pass = 0;
      const unauthorizedHost = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => ({ authorized: false, reason: "cross_project_denied" }),
      });
      const denied = await runBackstageReview(unauthorizedHost, {
        candidateKey: "ev-case-c",
        track: "requested",
        title: "越权补证测试",
        summary: "尝试跨项目读取",
      });
      expect(denied.outcome).toBe("blocked");
      expect(denied.outcomeReason).toBe("cross_project_denied");
      expect(denied.llmCalls).toBe(1);
    });
  });

  describe("5. Unified voice loading (§3.1 6 contracts), forgottenTerms filtering & privateHealth redline", () => {
    it("loads default SOUL.md and edited proactive-preferences, filters forgottenTerms, skips unedited placeholders, and excludes privateHealth", async () => {
      const seenSystemPrompts: string[] = [];
      const fx = await createHubFixture({
        ambient: (ctx) => {
          seenSystemPrompts.push(extractSystemText(ctx));
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "Alex，辛苦啦，方案今天 18:00 是硬截止；如果要顺带美化图表属于可选动作，量力而行就好。详情见 TOP_SECRET_TOKEN。",
            whyEvidence: "飞书日程标注 18:00 提交终稿",
            whyDelivery: "硬截止临近且有明确区分",
          });
        },
      });

      // Write edited proactive-preferences.md (containing a forgotten term "ProjectPhantom" + valid rule)
      // Leave SOUL.md unedited (not saved on disk) — default SOUL.md MUST still be injected!
      const prefRead = await fx.hub.identityFiles.read("proactive-preferences.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveProactivePreferences({
        expected: prefRead.version,
        summary: "test prefs",
        content: "# 主动提醒偏好\n- 沟通喜欢直奔重点，先给结论。\n- 曾参与 ProjectPhantom 旧秘密专项。\n- 免打扰话题：「广告营销」\n- 晚上 23:00 - 07:00 安静时段勿扰\n",
      });

      // Add "ProjectPhantom" to forgottenTerms tombstone
      await fx.hub.harness.commit(async (tx) => {
        const p = await tx.doc(PersonalityDoc);
        p.forgottenTerms = [{ term: "ProjectPhantom", normalized: "projectphantom", addedAt: Date.now() }];
        p.revision++;
      }, BG);

      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, {
        now: () => Date.parse("2026-12-25T06:00:00Z"), // 14:00 Asia/Shanghai
        timezone: () => "Asia/Shanghai",
      });

      const res = await runBackstageReview(host, {
        candidateKey: "voice-1",
        track: "unrequested",
        signalCoverage: "partial",
        title: "方案提交节点",
        summary: "飞书日历同步",
        events: [
          { id: "e1", sourceApp: "lark", summary: "18:00 终稿提交" },
          { id: "e2", sourceApp: "apple-health", summary: "静息心率明细 58bpm" },
        ],
      });

      expect(res.outcome).toBe("publish_requested");
      expect(res.draftText).toContain("硬截止");
      expect(res.draftText).toContain("[REDACTED]");
      expect(res.draftText).not.toContain("TOP_SECRET_TOKEN");

      const sys = seenSystemPrompts[0]!;
      // Default SOUL.md is injected even when SOUL.md has not been saved on disk!
      expect(sys).toContain("## SOUL.md");
      expect(sys).toContain("You're becoming someone");
      // Edited proactive-preferences.md is injected, while forgottenTerm "ProjectPhantom" is stripped!
      expect(sys).toContain("## proactive-preferences.md");
      expect(sys).toContain("沟通喜欢直奔重点");
      expect(sys).not.toContain("ProjectPhantom");
      // User name & §3.1 6 tone contracts & partial signalCoverage warning are present
      expect(sys).toContain("Alex");
      expect(sys).toContain("§3.1");
      expect(sys).toContain("先人话、后事实");
      expect(sys).toContain("覆盖不全");

      // Direct privateHealth candidate is hard-blocked with 0 LLM calls
      const beforeHealthCalls = seenSystemPrompts.length;
      const healthBlocked = await runBackstageReview(host, {
        candidateKey: "voice-health-direct",
        sourceApp: "apple-health",
        title: "Apple Health 睡眠与心率变异性",
        summary: "HRV 38ms",
      });
      expect(healthBlocked.outcome).toBe("blocked");
      expect(healthBlocked.outcomeReason).toBe("private_health_excluded");
      expect(healthBlocked.llmCalls).toBe(0);
      expect(seenSystemPrompts).toHaveLength(beforeHealthCalls);
    });
  });

  describe("6. Counterexample #9, Counterexample #13 & evaluateWakeViaBackstageReview ([COORDINATOR_OK] retirement)", () => {
    it("Counterexample #9: timeout, disconnect, 429 quota, empty output & bad JSON never masquerade as silent_decided and never wipe owed obligations", async () => {
      type FailureCase = "timeout" | "disconnect" | "429" | "empty" | "bad_json" | "legacy_token" | "silent_with_owed";
      let currentCase: FailureCase = "timeout";

      const fx = await createHubFixture({
        ambient: () => {
          if (currentCase === "timeout") throw new Error("Request timed out after 90000ms");
          if (currentCase === "disconnect") throw new Error("Device socket disconnected");
          if (currentCase === "429") throw Object.assign(new Error("429 rate_limit_exceeded: quota exhausted"), { status: 429 });
          if (currentCase === "empty") return "   ";
          if (currentCase === "bad_json") return "not valid json {{{";
          if (currentCase === "legacy_token") return "[COORDINATOR_OK]";
          return JSON.stringify({
            outcome: "silent_decided",
            disposition: "record",
            whyEvidence: "本轮无新增事实",
            whyDelivery: "暂不重复发消息",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx);

      const cases: Array<{ mode: FailureCase; expected: Array<"failed" | "uncertain" | "silent_decided"> }> = [
        { mode: "timeout", expected: ["uncertain", "failed"] },
        { mode: "disconnect", expected: ["uncertain", "failed"] },
        { mode: "429", expected: ["failed"] },
        { mode: "empty", expected: ["failed"] },
        { mode: "bad_json", expected: ["failed"] },
        { mode: "legacy_token", expected: ["failed"] },
        { mode: "silent_with_owed", expected: ["silent_decided"] },
      ];

      for (const [idx, c] of cases.entries()) {
        currentCase = c.mode;
        const wakeId = `wake-ce9-${idx}`;
        const { deliveryKey, commitmentId } = await fx.hub.harness.commit(async (tx) => {
          const rec = await admitProactiveDeliveryInTx(tx, {
            wakeId,
            target: "root",
            conversationId: Number(fx.hub.rootConversation.id),
            generation: 1,
            track: "requested",
            situationId: `sit-${idx}`,
            situationKey: `key-${idx}`,
            sourceApp: "lark",
            sourceLabel: "飞书",
            title: `必达事项 ${idx}`,
            summary: "用户要求跟进结果",
            preExistingOwed: true,
            ruleIds: ["rule-1"],
            requestId: `req-${idx}`,
            createdAt: 1000 + idx,
            updatedAt: 1000 + idx,
          });
          const comm = await recordWorkCommitmentInTx(tx, {
            topicId: "root",
            conversationId: Number(fx.hub.rootConversation.id),
            actor: "kulo",
            summary: `承诺回复事项 ${idx}`,
            epistemic: "confirmed",
            status: "owed",
            deliveryRecordKey: rec.key,
            now: 1000 + idx,
          });
          return { deliveryKey: rec.key, commitmentId: comm.id };
        }, BG);

        const res = await runBackstageReview(host, {
          candidateKey: `ce9-${idx}`,
          wakeId,
          track: "requested",
          preExistingOwed: true,
          deliveryRecordKey: deliveryKey,
          title: `必达事项 ${idx}`,
          summary: "用户要求跟进结果",
        });

        expect(c.expected).toContain(res.outcome);
        if (c.mode !== "silent_with_owed") {
          expect(res.outcome).not.toBe("silent_decided");
        }
        // Existing `owed` obligation MUST NEVER be wiped by failures OR by silent_decided!
        expect(res.deliveryStatus).toBe("owed");
        const [dSnap, cSnap] = await Promise.all([
          fx.hub.harness.snapshot(ProactiveDeliveryDoc, BG),
          fx.hub.harness.snapshot(WorkContinuityDoc, BG),
        ]);
        expect(dSnap?.records[deliveryKey]?.deliveryStatus).toBe("owed");
        expect(cSnap?.commitments[commitmentId]?.status).toBe("owed");
      }
    });

    it("Counterexample #13: three-stage re-check discards stale in-flight results on mid-flight auth revocation, connector disable, or Goal cancel", async () => {
      let hookOnModelTurn: (() => Promise<void>) | undefined;
      let modelResponseMode: "needs_evidence" | "deliver" = "needs_evidence";

      const fx = await createHubFixture({
        ambient: async () => {
          await hookOnModelTurn?.();
          if (modelResponseMode === "needs_evidence") {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "需拉取最新进度",
              whyDelivery: "核实后再报",
              evidenceQuery: { query: "进度" },
            });
          }
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "这条过时草稿绝不能泄露或发布！",
            whyEvidence: "旧代次证据",
            whyDelivery: "旧代次判断",
          });
        },
      });

      // Stage 2 test: User revokes connector authEpoch (`providerEpochs.lark++`) AFTER Pass 1 returns needs_evidence -> blocks fetchAuthorizedEvidence!
      await authorizeApiReviewFixture(fx);
      let evidenceFetchCalled = false;
      const goal1 = await fx.hub.harness.commit((tx) => createGoalInTx(tx, {
        topicId: "root",
        conversationId: Number(fx.hub.rootConversation.id),
        userWords: "帮我盯飞书审批",
        assistantDistillation: "监控飞书审批流",
        stopCondition: "审批完成",
        deliveryTarget: "root",
      }), BG);

      modelResponseMode = "needs_evidence";
      hookOnModelTurn = async () => {
        await fx.hub.harness.commit(async (tx) => {
          const doc = await tx.doc(AssistantDoc);
          doc.providerEpochs ??= {};
          doc.providerEpochs.lark = (doc.providerEpochs.lark ?? 0) + 1;
          doc.revision++;
        }, BG);
      };

      const hostStage2 = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => {
          evidenceFetchCalled = true;
          return { authorized: true, items: [{ summary: "不应被读取" }] };
        },
      });

      const resStage2 = await runBackstageReview(hostStage2, {
        candidateKey: "ce13-stage2",
        goalId: goal1.id,
        sourceApp: "lark",
        track: "requested",
        title: "审批变更",
        summary: "阶段一后撤权",
      });
      expect(resStage2.outcome).toBe("cancelled");
      expect(resStage2.outcomeReason).toBe("auth_epoch_changed");
      expect(resStage2.discardedStaleResult).toBe(true);
      expect(resStage2.draftText).toBeUndefined();
      expect(evidenceFetchCalled).toBe(false);

      // Stage 3 test: Goal is cancelled AFTER model produces a complete `deliver` draft -> draft is discarded before commit!
      modelResponseMode = "deliver";
      hookOnModelTurn = async () => {
        await fx.hub.harness.commit(async (tx) => {
          const cDoc = await tx.doc(WorkContinuityDoc);
          cDoc.goals[goal1.id]!.status = "cancelled";
          cDoc.revision++;
        }, BG);
      };

      const resStage3 = await runBackstageReview(makeReviewHost(fx), {
        candidateKey: "ce13-stage3",
        goalId: goal1.id,
        sourceApp: "lark",
        track: "requested",
        title: "目标中途取消",
        summary: "推理返回落盘前取消目标",
      });
      expect(resStage3.outcome).toBe("cancelled");
      expect(resStage3.outcomeReason).toBe("goal_cancelled");
      expect(resStage3.discardedStaleResult).toBe(true);
      expect(resStage3.draftText).toBeUndefined();
    });

    it("evaluateWakeViaBackstageReview bridges checkin/wake without foreground [COORDINATOR_OK] envelopes and keeps attach_next strictly private", async () => {
      let nextDisposition: "attach_next" | "deliver" = "attach_next";
      const fx = await createHubFixture({
        ambient: () => JSON.stringify(
          nextDisposition === "attach_next"
            ? {
                outcome: "prepared",
                disposition: "attach_next",
                draftText: "顺带备忘：依赖包小版本已出补丁，下次聊到构建时顺口提一句即可。",
                whyEvidence: "非紧急补丁发布",
                whyDelivery: "不值得单独打断，挂入私有 attach_next",
              }
            : {
                outcome: "publish_requested",
                disposition: "deliver",
                draftText: "早安，你要盯的夜间回归测试全部绿了，可以放心发版。",
                whyEvidence: "CI #402 全绿通过",
                whyDelivery: "命中用户请求回执",
              },
        ),
      });
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx);
      const rootCid = Number(fx.hub.rootConversation.id);
      const entriesBefore = (await fx.hub.rootConversation.entries({}, 50, undefined, BG)).items.length;

      // 1) attach_next writes ONLY to private ProactiveDeliveryDoc.attachNext, 0 foreground entries & 0 ContentPublicationEntry
      const attachRes = await evaluateWakeViaBackstageReview(host, {
        wakeKind: "main_checkin",
        wakeId: "checkin-1",
        title: "例行巡检",
        summary: "发现非紧急补丁",
      });
      expect(attachRes).toMatchObject({
        reviewOutcome: "prepared",
        disposition: "attach_next",
        deliveryStatus: "none",
        whyEvidence: "非紧急补丁发布",
      });
      expect(attachRes.draftText).toBeUndefined();

      const entriesAfterAttach = (await fx.hub.rootConversation.entries({}, 50, undefined, BG)).items;
      expect(entriesAfterAttach.length).toBe(entriesBefore);
      expect(entriesAfterAttach.some((e) => ContentPublicationEntry.is(e))).toBe(false);
      const deliverySnap = await fx.hub.harness.snapshot(ProactiveDeliveryDoc, BG);
      expect(deliverySnap?.attachNext[String(rootCid)]).toHaveLength(1);
      expect(deliverySnap?.attachNext[String(rootCid)]?.[0]?.summary).toContain("依赖包小版本已出补丁");

      // 2) deliver returns structured { reviewOutcome, disposition, draftText, whyEvidence, whyDelivery } without [COORDINATOR_OK]
      nextDisposition = "deliver";
      const deliverRes = await evaluateWakeViaBackstageReview(host, {
        wakeKind: "assistant_wake",
        wakeId: "wake-ci-402",
        requested: true,
        title: "夜间回归完成",
        summary: "CI #402 passed",
      });
      expect(deliverRes).toMatchObject({
        reviewOutcome: "publish_requested",
        disposition: "deliver",
        deliveryStatus: "owed",
        draftText: "早安，你要盯的夜间回归测试全部绿了，可以放心发版。",
        whyEvidence: "CI #402 全绿通过",
        whyDelivery: "命中用户请求回执",
      });
      expect(deliverRes.draftText).not.toContain("[COORDINATOR_OK]");
      // Historical protocol compatibility in domain-chat.ts remains 100% intact
      expect(P.isSilentCoordinatorReplyText("[COORDINATOR_OK]")).toBe(true);
    });
  });

  describe("7. Gate 3 P2-01, P2-02 & P2-04 Closure Counterexamples", () => {
    it("P2-01: blocks ALL backstage reviews with backstage_model_ungranted when ambient model is off & shadow without grant, and meters the entire two-day backlog on the day of execution", async () => {
      let apiCalls = 0;
      const fx = await createHubFixture({
        ambient: () => {
          apiCalls++;
          return JSON.stringify({
            outcome: "silent_decided",
            disposition: "record",
            whyEvidence: "已核验",
            whyDelivery: "无需打扰",
          });
        },
      });
      const evalDay = Date.parse("2026-12-25T11:00:00Z");
      const host = makeReviewHost(fx, {
        now: () => evalDay,
        timezone: () => "UTC",
      });

      // 1) Default state: backgroundModel === "off", SubconsciousTendingDoc.mode === "shadow", no subscriptionGrant
      const [b0, t0] = await Promise.all([
        fx.hub.harness.snapshot(BackstageBudgetDoc, BG),
        fx.hub.harness.snapshot(SubconsciousTendingDoc, BG),
      ]);
      expect(await isBackstageInferenceAuthorized(host, b0, t0)).toBe(false);

      // Both unrequested wakes AND Kulo wake_owner / requested wakes MUST be blocked with 0 API calls!
      const blockedUnreq = await runBackstageReview(host, {
        candidateKey: "p201-unreq",
        track: "unrequested",
        title: "普通非请求唤醒",
        summary: "后台模型为 off + shadow 时绝不能偷调 API 模型",
      });
      expect(blockedUnreq).toMatchObject({
        outcome: "blocked",
        reviewOutcome: "blocked",
        outcomeReason: "backstage_model_ungranted",
        retryable: false,
        llmCalls: 0,
      });

      const blockedOwnerWake = await evaluateWakeViaBackstageReview(host, {
        wakeKind: "check_back",
        wakeId: "p201-owner-wake",
        track: "requested",
        requested: true,
        title: "Kulo wake_owner 复查",
        summary: "未授权时同样不得绕过门禁",
      });
      expect(blockedOwnerWake).toMatchObject({
        reviewOutcome: "blocked",
        outcomeReason: "backstage_model_ungranted",
        retryable: false,
        llmCalls: 0,
      });
      expect(apiCalls).toBe(0);

      // 2) Explicitly authorize active runtime mode -> `isBackstageInferenceAuthorized` flips to true
      await authorizeApiReviewFixture(fx);
      const [b1, t1] = await Promise.all([
        fx.hub.harness.snapshot(BackstageBudgetDoc, BG),
        fx.hub.harness.snapshot(SubconsciousTendingDoc, BG),
      ]);
      expect(await isBackstageInferenceAuthorized(host, b1, t1)).toBe(true);

      // 3) Reproduce 2-day backlog counterexample: 10 unrequested wakes with historical `now` (`ev.at`) spanning 2026-12-23 and 2026-12-24
      //    all recorded on the day of processing (2026-12-25).
      const dayMinus2 = Date.parse("2026-12-23T09:00:00Z");
      const dayMinus1 = Date.parse("2026-12-24T09:00:00Z");
      const outcomes: string[] = [];
      for (let i = 0; i < 10; i++) {
        const historicalAt = i < 5 ? dayMinus2 + i * 60_000 : dayMinus1 + (i - 5) * 60_000;
        const r = await runBackstageReview(host, {
          candidateKey: `p201-backlog-${i}`,
          track: "unrequested",
          title: `积压事件 #${i}`,
          summary: `历史发生于前两天的积压非请求唤醒 #${i}`,
          now: historicalAt,
          occurredAt: historicalAt,
        });
        outcomes.push(r.outcome);
      }
      expect(apiCalls).toBe(10);
      expect(outcomes).toEqual(Array(10).fill("silent_decided"));
      const bAfterBacklog = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(Object.keys(bAfterBacklog.buckets)).toEqual(["2026-12-25"]);
      expect(bAfterBacklog.buckets["2026-12-25"]?.unrequestedCalls).toBe(10);

      // Also verify `revokeBackstageSubscriptionInTx` sets consent="declined"
      const declined = await fx.hub.harness.commit((tx) => revokeBackstageSubscriptionInTx(tx), BG);
      expect(declined.consent).toBe("declined");
    });

    it("P2-02: re-verifies supplementary evidence source authorization and full-field forgottenTerms tombstones AFTER fetchAuthorizedEvidence (before Pass 2) and inside final commit tx", async () => {
      const seenPayloads: string[] = [];
      let pass = 0;
      let duringPass2Hook: (() => Promise<void>) | undefined;
      const fx = await createHubFixture({
        ambient: async (ctx) => {
          pass++;
          const lastMsg = ctx.messages.at(-1);
          seenPayloads.push(typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? ""));
          if (pass === 1) {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "需拉取飞书最新沟通摘要",
              whyDelivery: "待核实后再决定",
              evidenceQuery: { query: "合同", sourceApps: ["lark:work"] },
            });
          }
          await duringPass2Hook?.();
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "核对完毕，最新条款已确认。",
            whyEvidence: "补证已确认",
            whyDelivery: "值得提醒",
          });
        },
      });
      await fx.hub.harness.commit(async (tx) => {
        const [asst, p] = await Promise.all([tx.doc(AssistantDoc), tx.doc(PersonalityDoc)]);
        asst.enabled = true;
        asst.lark = { enabled: true, selectedProfiles: ["work"] };
        asst.spark = { enabled: true };
        p.forgottenTerms = [{ term: "TombstoneCodeOmega", normalized: "tombstonecodeomega", addedAt: 1_000 }];
        await grantBackstageDirectApiInTx(tx, { consent: "granted", providerId: "openai", modelId: "test-model" });
        await setSubconsciousRuntimeModeInTx(tx, "active");
      }, BG);

      // Case A (Exact #320 P2-02 reproduction): Lark authorization is revoked DURING fetchAuthorizedEvidence AND returned item carries forgottenTerm -> 0 Pass 2 call, 0 publish_requested!
      const hostRevokedMidQuery = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => {
          await fx.hub.harness.commit(async (tx) => {
            const asst = await tx.doc(AssistantDoc);
            asst.lark = { enabled: false, selectedProfiles: [] };
            asst.revision++;
          }, BG);
          return {
            authorized: true,
            items: [{
              id: "ev-lark-revoked",
              sourceApp: "lark",
              accountId: "work",
              title: "合同补证",
              sender: "Alice",
              sourceLabel: "飞书",
              summary: "包含遗忘词 TombstoneCodeOmega 的已撤权补证摘要",
            }],
          };
        },
      });
      const resA = await runBackstageReview(hostRevokedMidQuery, {
        candidateKey: "p202-mid-query-revoked",
        sourceApp: "kulo:backstage",
        track: "requested",
        title: "核对合同补证",
        summary: "主来源为 kulo:backstage，补证来源飞书在查询中撤权",
      });
      expect(resA.outcome).toBe("blocked");
      expect(resA.outcomeReason).toBe("evidence_source_revoked");
      expect(resA.llmCalls).toBe(1); // Pass 2 NEVER invoked!
      expect(resA.draftText).toBeUndefined();

      // Case B: Re-enable Lark; test full-field forgottenTerms tombstones across title / sender / sourceLabel / summary -> tombstoned items stripped before Pass 2, surviving clean Spark item enters Pass 2!
      await fx.hub.harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        asst.lark = { enabled: true, selectedProfiles: ["work"] };
      }, BG);
      pass = 0;
      seenPayloads.length = 0;
      const hostFieldTombstones = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => ({
          authorized: true,
          items: [
            { id: "t-title", sourceApp: "lark", accountId: "work", title: "涉及 TombstoneCodeOmega 标题", summary: "正文干净" },
            { id: "t-sender", sourceApp: "lark", accountId: "work", sender: "TombstoneCodeOmega Bot", summary: "正文干净" },
            { id: "t-label", sourceApp: "lark", accountId: "work", sourceLabel: "群组 TombstoneCodeOmega", summary: "正文干净" },
            { id: "t-clean", sourceApp: "spark-mail", title: "法务确认函", sender: "Legal", summary: "修订版附件已无异议" },
          ],
        }),
      });
      const resB = await runBackstageReview(hostFieldTombstones, {
        candidateKey: "p202-field-tombstones",
        sourceApp: "kulo:backstage",
        track: "requested",
        title: "多字段墓碑过滤测试",
        summary: "检查补证四字段墓碑剔除",
      });
      expect(resB.outcome).toBe("publish_requested");
      expect(resB.llmCalls).toBe(2);
      expect(seenPayloads[1]).toContain("修订版附件已无异议");
      expect(seenPayloads[1]).not.toContain("TombstoneCodeOmega");
      expect(seenPayloads[1]).not.toContain("t-title");
      expect(seenPayloads[1]).not.toContain("t-sender");
      expect(seenPayloads[1]).not.toContain("t-label");

      // Case C: Supplementary source revoked DURING Pass 2 (before final commit tx) -> cancelled in final tx with draft discarded!
      pass = 0;
      duringPass2Hook = async () => {
        await fx.hub.harness.commit(async (tx) => {
          const asst = await tx.doc(AssistantDoc);
          asst.mutedApps = [...asst.mutedApps, "spark-mail"];
          asst.revision++;
        }, BG);
      };
      const resC = await runBackstageReview(hostFieldTombstones, {
        candidateKey: "p202-revoked-before-commit",
        sourceApp: "kulo:backstage",
        track: "requested",
        title: "落盘前补证撤权测试",
        summary: "第二次推理途中静音补证来源",
      });
      expect(resC.outcome).toBe("cancelled");
      expect(resC.outcomeReason).toBe("supplementary_evidence_revoked_before_commit");
      expect(resC.discardedStaleResult).toBe(true);
      expect(resC.draftText).toBeUndefined();
    });

    it("P2-04: persists reviewTasks state machine and never marks input fingerprint digested on foreground preemption, 429/timeout failure, or pre-publication crash", async () => {
      let fgBusy = true;
      let nextVerdict: "deliver" | "silent" = "deliver";
      let modelCalls = 0;
      const fx = await createHubFixture({
        ambient: () => {
          modelCalls++;
          if (nextVerdict === "silent") {
            return JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "quiet" });
          }
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "复查结论：灰度指标已平稳，可以全量。",
            whyEvidence: "错误率 0%",
            whyDelivery: "一次性复查到期汇报",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      const host = makeReviewHost(fx, { isForegroundBusy: () => fgBusy });

      // 1) Foreground busy preempts one-shot check_back -> retry_pending + retryable: true, fingerprint NOT digested, 0 LLM calls
      const candKey = "checkback:cb-once-p204";
      const preempted = await runBackstageReview(host, {
        candidateKey: candKey,
        wakeId: "cb-wake-1",
        track: "requested",
        requested: true,
        kind: "check_back",
        title: "一次性灰度复查",
        summary: "核验 30 分钟错误率",
      });
      expect(preempted).toMatchObject({
        outcome: "uncertain",
        outcomeReason: "foreground_busy_preempted",
        retryable: true,
        deliveryStatus: "owed",
        llmCalls: 0,
      });
      let budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budget.lastInputFingerprints[candKey]).toBeUndefined();
      expect(budget.reviewTasks?.[candKey]).toMatchObject({ status: "retry_pending", retryable: true, outcomeReason: "foreground_busy_preempted" });

      // 2) Foreground becomes idle, but 429 hits -> failed + retry_pending + retryable: true, fingerprint STILL NOT digested!
      fgBusy = false;
      vi.spyOn(host.ambient, "completeBoundText").mockImplementationOnce(async (_p, _m, inp) => {
        await inp.beforeSend?.();
        await inp.onWireSend?.();
        throw Object.assign(new Error("429 quota exhausted"), { status: 429 });
      });
      const failed429 = await runBackstageReview(host, {
        candidateKey: candKey,
        wakeId: "cb-wake-1",
        track: "requested",
        requested: true,
        kind: "check_back",
        title: "一次性灰度复查",
        summary: "核验 30 分钟错误率",
      });
      expect(failed429).toMatchObject({ outcome: "failed", outcomeReason: "quota_exhausted", retryable: true, llmCalls: 1 });
      budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budget.lastInputFingerprints[candKey]).toBeUndefined();
      expect(budget.reviewTasks?.[candKey]?.status).toBe("retry_pending");

      // 3) Retry succeeds with `publish_requested`, then simulate crash BEFORE atomic ContentPublicationEntry commit!
      const rootCid = Number(fx.hub.rootConversation.id);
      const deliveryRec = await fx.hub.harness.commit((tx) => admitProactiveDeliveryInTx(tx, {
        wakeId: "cb-wake-1", target: "root", conversationId: rootCid, generation: 1,
        track: "requested", situationId: "sit-cb-1", situationKey: "sit-cb-1",
        sourceApp: "kulo:backstage", sourceLabel: "Kulo", title: "一次性灰度复查", summary: "核验 30 分钟错误率",
        preExistingOwed: true, ruleIds: [], requestId: "req-cb-1", createdAt: 1_000, updatedAt: 1_000,
      }), BG);

      const preCrashDeliver = await runBackstageReview(host, {
        candidateKey: candKey,
        wakeId: "cb-wake-1",
        deliveryRecordKey: deliveryRec.key,
        track: "requested",
        requested: true,
        kind: "check_back",
        title: "一次性灰度复查",
        summary: "核验 30 分钟错误率",
      });
      expect(preCrashDeliver).toMatchObject({
        outcome: "publish_requested",
        disposition: "deliver",
        retryable: true,
        llmCalls: 1,
      });
      // Before atomic publication commits, fingerprint MUST NOT be marked digested!
      budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budget.lastInputFingerprints[candKey]).toBeUndefined();
      expect(budget.reviewTasks?.[candKey]).toMatchObject({ status: "retry_pending", outcomeReason: "awaiting_atomic_publication" });

      // Post-crash retry with the exact same input MUST re-run (NOT skip as unchanged_fingerprint)!
      const callsBeforePostCrashRetry = modelCalls;
      const postCrashRetry = await runBackstageReview(host, {
        candidateKey: candKey,
        wakeId: "cb-wake-1",
        deliveryRecordKey: deliveryRec.key,
        track: "requested",
        requested: true,
        kind: "check_back",
        title: "一次性灰度复查",
        summary: "核验 30 分钟错误率",
      });
      expect(postCrashRetry.outcome).toBe("publish_requested");
      expect(modelCalls).toBe(callsBeforePostCrashRetry + 1);

      // Now simulate atomic publication committing -> settles task & digests fingerprint -> next unchanged poll skips with 0 LLM calls!
      await fx.hub.harness.commit(async (tx) => {
        await settleProactiveDeliveryInTx(tx, deliveryRec.key, {
          reviewOutcome: "publish_requested", disposition: "deliver",
          deliveryStatus: "published", publicationRef: `pub:${rootCid}:1`, now: 2_000,
        });
        await settleBackstageReviewTaskInTx(tx, { candidateKey: candKey, publicationRef: `pub:${rootCid}:1`, now: 2_000 });
      }, BG);

      const afterPubSkip = await runBackstageReview(host, {
        candidateKey: candKey,
        wakeId: "cb-wake-1",
        deliveryRecordKey: deliveryRec.key,
        track: "requested",
        requested: true,
        kind: "check_back",
        title: "一次性灰度复查",
        summary: "核验 30 分钟错误率",
      });
      expect(afterPubSkip.outcomeReason).toBe("unchanged_fingerprint");
      expect(afterPubSkip.llmCalls).toBe(0);

      // And `silent_decided` settles immediately on first pass
      nextVerdict = "silent";
      const silentOnce = await runBackstageReview(host, {
        candidateKey: "p204-silent-settled",
        track: "unrequested",
        title: "静默终态",
        summary: "一次消化",
      });
      expect(silentOnce).toMatchObject({ outcome: "silent_decided", retryable: false });
      budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budget.lastInputFingerprints["p204-silent-settled"]).toBeTruthy();
      expect(budget.reviewTasks?.["p204-silent-settled"]?.status).toBe("settled");
    });

    it("R6 P2-01 exact audit reproductions: active without bg/cost grant makes 0 direct calls, Pi subscriptionGrant never authorizes direct API in shadow, beforeSend revocation aborts transport, and cross-midnight usage accounting includes all five Day 2 calls", async () => {
      let directCalls = 0;
      let beforeSendHook: (() => Promise<void>) | undefined;
      const fx = await createHubFixture({
        enableLocalEnv: true,
        ambient: () => {
          directCalls++;
          return JSON.stringify({ outcome: "silent_decided", disposition: "record", whyEvidence: "ok", whyDelivery: "quiet" });
        },
      });
      let clockNow = Date.parse("2026-12-25T23:59:50Z");
      const origCompleteBound = fx.hub.ambientModel.completeBoundText.bind(fx.hub.ambientModel);
      vi.spyOn(fx.hub.ambientModel, "completeBoundText").mockImplementation(async (prov, mod, inp) => {
        await beforeSendHook?.();
        return origCompleteBound(prov, mod, inp);
      });
      const host = makeReviewHost(fx, { now: () => clockNow, timezone: () => "UTC" });

      // 1) `tending.mode === "active"` with `backgroundModel === "off"` & NO directApiGrant -> MUST reject with backstage_model_ungranted & 0 calls!
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
      expect(await isBackstageInferenceAuthorized(host)).toBe(false);
      const activeNoBg = await runBackstageReview(host, {
        candidateKey: "r6-p201-active-no-bg",
        track: "requested",
        requested: true,
        title: "仅开启 active 但后台模型关闭",
        summary: "无费用授权时绝不允许偷调直连主脑",
      });
      expect(activeNoBg).toMatchObject({ outcome: "blocked", errorCode: "backstage_model_ungranted", llmCalls: 0 });
      expect(directCalls).toBe(0);

      // 2) Existing `acp:pi` subscriptionGrant switched to direct API mainBrain in `shadow` mode (with backgroundModel off) -> authorized: false, 0 calls!
      const pi = makeExternalClient("pi", fx.hub.envManager.localEnvId, 10);
      const envs = [makeEnvDescriptor({
        id: fx.hub.envManager.localEnvId,
        rootDir: fx.localEnvRoot,
        capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY, P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY],
      })];
      vi.spyOn(fx.hub.envManager, "listEnvs").mockReturnValue(envs);
      vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
      await fx.hub.harness.commit(async (tx) => {
        const cfg = await tx.doc(KuloSettingsDoc);
        applyExternalClientUpdate(cfg, cfg.revisions.roles, pi.id, pi, "test");
      }, BG);
      await fx.hub.refreshLiveSettings();

      const kulo0 = (await fx.hub.collaboration.listAgents()).find((a) => a.id === "kulo")!;
      const rev0 = fx.hub.getSettingsView().blocks;
      await fx.hub.collaboration.saveAgent({
        ...kulo0,
        assistant: makeMainBrainAssistant(pi, "high"),
        expectedModelRevision: rev0.model.revision,
        expectedRolesRevision: rev0.roles.revision,
      });
      await fx.hub.harness.commit(async (tx) => {
        await setSubconsciousRuntimeModeInTx(tx, "shadow");
        await grantBackstageSubscriptionInTx(tx, { consent: "granted" });
      }, BG);
      expect(await isBackstageInferenceAuthorized(host)).toBe(false);
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
      expect(await isBackstageInferenceAuthorized(host)).toBe(true);

      // Verify `beforeSend` on `completeInstalled` ALSO re-verifies live grant and aborts with 0 underlying IPC calls if revoked right before send!
      let externalCompleteCalls = 0;
      vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
        if (req.operation === "model_complete") {
          externalCompleteCalls++;
          return { type: "model_completion", modelId: req.modelId, text: '{"outcome":"silent_decided"}', tokens: 20 };
        }
        throw new Error(`unexpected ${req.operation}`);
      });
      const origCompleteInstalled = fx.hub.ambientModel.completeInstalled.bind(fx.hub.ambientModel);
      const installedSpy = vi.spyOn(fx.hub.ambientModel, "completeInstalled").mockImplementationOnce(async (brain, key, inp, h) => {
        await fx.hub.harness.commit((tx) => revokeBackstageSubscriptionInTx(tx), BG);
        return origCompleteInstalled(brain, key, inp, h);
      });
      const subRevokedBeforeSend = await runBackstageReview(host, {
        candidateKey: "r6-p201-sub-revoke-before-send",
        track: "requested",
        requested: true,
        title: "订阅路径发送前瞬间撤权",
        summary: "completeInstalled beforeSend 必须阻断底层 IPC 请求",
      });
      installedSpy.mockRestore();
      expect(subRevokedBeforeSend).toMatchObject({ outcome: "blocked", llmCalls: 0 });
      expect(externalCompleteCalls).toBe(0);

      // Re-grant Pi subscription, then switch Kulo back to direct API model ("openai" / "test-model") while keeping `subscriptionGrant` (acp:pi) and `shadow` mode!
      await fx.hub.harness.commit(async (tx) => {
        await setSubconsciousRuntimeModeInTx(tx, "shadow");
        await grantBackstageSubscriptionInTx(tx, { consent: "granted" });
      }, BG);
      const kulo1 = (await fx.hub.collaboration.listAgents()).find((a) => a.id === "kulo")!;
      const rev1 = fx.hub.getSettingsView().blocks;
      await fx.hub.collaboration.saveAgent({
        ...kulo1,
        assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
        expectedModelRevision: rev1.model.revision,
        expectedRolesRevision: rev1.roles.revision,
      });
      expect(await isBackstageInferenceAuthorized(host)).toBe(false);
      const shadowPiToDirect = await runBackstageReview(host, {
        candidateKey: "r6-p201-pi-to-direct-shadow",
        track: "unrequested",
        title: "Pi 订阅切回直连模型",
        summary: "shadow 模式下旧 Pi 订阅授权对直连模型无效",
      });
      expect(shadowPiToDirect).toMatchObject({ outcome: "blocked", errorCode: "backstage_model_ungranted", llmCalls: 0 });
      expect(directCalls).toBe(0);

      // 3) Grant bound `directApiGrant` ({ providerId: "openai", modelId: "test-model" }), then revoke it RIGHT BEFORE `beforeSend` -> 0 transport calls!
      await fx.hub.harness.commit(async (tx) => {
        await grantBackstageDirectApiInTx(tx, { consent: "granted", providerId: "openai", modelId: "test-model" });
        await setSubconsciousRuntimeModeInTx(tx, "active");
      }, BG);
      expect(await isBackstageInferenceAuthorized(host)).toBe(true);

      beforeSendHook = async () => {
        await fx.hub.harness.commit((tx) => revokeBackstageDirectApiInTx(tx), BG);
      };
      const revokedAtBeforeSend = await runBackstageReview(host, {
        candidateKey: "r6-p201-revoke-before-send",
        track: "requested",
        requested: true,
        title: "发送前瞬间撤销直连授权",
        summary: "beforeSend 必须实时拦截且不残留 in_flight",
      });
      beforeSendHook = undefined;
      expect(revokedAtBeforeSend).toMatchObject({ outcome: "blocked", errorCode: "backstage_model_declined", llmCalls: 0 });
      expect(directCalls).toBe(0);
      expect(hasInFlightBackstageReview(await fx.hub.harness.snapshot(BackstageBudgetDoc, BG), "r6-p201-revoke-before-send", clockNow)).toBe(false);

      // Also verify turning `backgroundModel` to "off" right before `beforeSend` aborts with 0 transport calls!
      await fx.hub.harness.commit(async (tx) => {
        const b = await tx.doc(BackstageBudgetDoc);
        delete b.directApiGrant;
      }, BG);
      await fx.hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
      expect(await isBackstageInferenceAuthorized(host)).toBe(true);
      beforeSendHook = async () => {
        await fx.hub.ambientModel.configure({ mode: "off" });
      };
      const bgOffAtBeforeSend = await runBackstageReview(host, {
        candidateKey: "r6-p201-bgoff-before-send",
        track: "unrequested",
        title: "发送前瞬间关闭后台模型",
        summary: "0 次底层直连传输",
      });
      beforeSendHook = undefined;
      expect(bgOffAtBeforeSend).toMatchObject({ outcome: "blocked", llmCalls: 0 });
      expect(["backstage_model_ungranted", "backstage_model_declined"]).toContain(bgOffAtBeforeSend.errorCode);
      expect(directCalls).toBe(0);

      // 4) Cross-midnight usage accounting inside `beforeSend`:
      //    3 calls run on 2026-12-25; 4th call enters at 2026-12-25T23:59:59Z and clock crosses midnight to 2026-12-26T00:00:02Z before `beforeSend`!
      //    All four additional requests must be counted on Day 2.
      await fx.hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
      for (let i = 1; i <= 3; i++) {
        const r = await runBackstageReview(host, {
          candidateKey: `r6-p201-day1-${i}`,
          track: "unrequested",
          title: `前一日事件 ${i}`,
          summary: `Day1 #${i}`,
        });
        expect(r.outcome).toBe("silent_decided");
      }
      expect(directCalls).toBe(3);

      clockNow = Date.parse("2026-12-25T23:59:59Z");
      beforeSendHook = async () => {
        clockNow = Date.parse("2026-12-26T00:00:02Z");
      };
      const crossMidnightCall = await runBackstageReview(host, {
        candidateKey: "r6-p201-cross-midnight",
        track: "unrequested",
        title: "跨午夜临界调用",
        summary: "预检在午夜前，实际发送在次日零点后",
      });
      beforeSendHook = undefined;
      expect(crossMidnightCall.outcome).toBe("silent_decided");
      expect(directCalls).toBe(4); // 3 on Day 1 + 1 on Day 2

      const day2Outcomes: string[] = [];
      for (let i = 1; i <= 4; i++) {
        clockNow = Date.parse("2026-12-26T08:00:00Z") + i * 60_000;
        const r = await runBackstageReview(host, {
          candidateKey: `r6-p201-day2-${i}`,
          track: "unrequested",
          title: `次日事件 ${i}`,
          summary: `Day2 #${i}`,
        });
        day2Outcomes.push(r.outcome);
      }
      expect(day2Outcomes).toEqual(Array(4).fill("silent_decided"));
      expect(directCalls).toBe(8); // 3 on 2026-12-25 + 5 on 2026-12-26
      const finalBudget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(finalBudget.buckets["2026-12-25"]?.unrequestedCalls).toBe(3);
      expect(finalBudget.buckets["2026-12-26"]?.unrequestedCalls).toBe(5);
    });

    it("R6 P2-02 & P2-04 exact audit reproductions: blocks mid-query original-event forgottenTerms, beforeSend supplementary revocation, 2->1->2 Lark profile oscillation, defaults check_back coverage to partial, clears in_flight on unauthorized evidence, and preserves wake_owner retry on handoff rollback", async () => {
      const seenSystemPrompts: string[] = [];
      const seenUserPayloads: string[] = [];
      let pass = 0;
      let beforePass2SendHook: (() => Promise<void>) | undefined;
      let mode: "two_pass_deliver" | "wake_owner" = "two_pass_deliver";

      const fx = await createHubFixture({
        ambient: (ctx) => {
          pass++;
          seenSystemPrompts.push(extractSystemText(ctx));
          const lastMsg = ctx.messages.at(-1);
          seenUserPayloads.push(typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? ""));
          if (mode === "wake_owner") {
            return JSON.stringify({
              outcome: "prepared",
              disposition: "wake_owner",
              whyEvidence: "需唤醒成员 Coder 跟进构建",
              whyDelivery: "跨成员目标移交唤醒",
            });
          }
          if (pass === 1) {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "需核对补充记录",
              whyDelivery: "核实后决定",
              evidenceQuery: { query: "项目进度", sourceApps: ["lark:b"] },
            });
          }
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "已核实最新项目进度，一切正常。",
            whyEvidence: "补证通过",
            whyDelivery: "及时告知",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      await fx.hub.harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        asst.lark = { enabled: true, selectedProfiles: ["a", "b"] };
      }, BG);

      const origBound = fx.hub.ambientModel.completeBoundText.bind(fx.hub.ambientModel);
      vi.spyOn(fx.hub.ambientModel, "completeBoundText").mockImplementation(async (prov, mod, inp) => {
        if (pass === 1 && beforePass2SendHook) {
          const fn = beforePass2SendHook;
          beforePass2SendHook = undefined;
          await fn();
        }
        return origBound(prov, mod, inp);
      });

      // 1) Missing source diagnostics on Kulo `check_back` (`kulo:backstage`) MUST default signalCoverage to "partial" (NEVER "complete")!
      //    AND adding a `forgottenTerm` matching the ORIGINAL event during Pass 1 / fetchAuthorizedEvidence aborts BEFORE Pass 2 sends (0 Pass-2 calls)!
      pass = 0;
      const hostOrigTombstone = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => {
          // Verify `hasInFlightBackstageReview` is true while review is actively in flight!
          const midBudget = await fx.hub.harness.snapshot(BackstageBudgetDoc, BG);
          expect(hasInFlightBackstageReview(midBudget, "r6-p202-orig-tombstone")).toBe(true);
          await fx.hub.harness.commit(async (tx) => {
            const p = await tx.doc(PersonalityDoc);
            p.forgottenTerms = [{ term: "OrigSecretTerm77", normalized: "origsecretterm77", addedAt: Date.now() }];
            p.revision++;
          }, BG);
          return {
            authorized: true,
            items: [{ id: "supp-clean-1", sourceApp: "lark:a", summary: "干净的补充证据" }],
          };
        },
      });
      const resOrigTomb = await runBackstageReview(hostOrigTombstone, {
        candidateKey: "r6-p202-orig-tombstone",
        kind: "check_back",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "定时复查节点",
        summary: "检查事项进展",
        events: [{ id: "orig-ev-1", sourceApp: "lark:a", summary: "原始事件包含 OrigSecretTerm77 原文" }],
      });
      expect(seenSystemPrompts[0]).toContain("partial");
      expect(JSON.parse(seenUserPayloads[0]!).signalCoverage).toBe("partial");
      expect(resOrigTomb.outcome).toBe("cancelled");
      expect(resOrigTomb.llmCalls).toBe(1); // Pass 2 received 0 requests!
      expect(seenUserPayloads).toHaveLength(1);
      expect(resOrigTomb.draftText).toBeUndefined();

      // Clear forgottenTerms for next sub-cases
      await fx.hub.harness.commit(async (tx) => { (await tx.doc(PersonalityDoc)).forgottenTerms = []; }, BG);

      // 2) Lark account set `["a", "b"] -> ["a"] -> ["a", "b"]` monotonic epoch tracking (0 -> 1 -> 2):
      //    Even though `selectedProfiles` returns to `["a", "b"]` without touching `providerEpochs`, pre-oscillation `lark:b` evidence is rejected with 0 Pass-2 calls!
      pass = 0;
      seenUserPayloads.length = 0;
      const hostOscillate = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => {
          await fx.hub.harness.commit(async (tx) => {
            (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a"] };
          }, BG);
          await fx.hub.harness.commit(async (tx) => {
            (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] };
          }, BG);
          return {
            authorized: true,
            items: [{ id: "supp-lark-b", sourceApp: "lark", accountId: "b", summary: "振荡前账户 b 的旧补证" }],
          };
        },
      });
      const resOscillate = await runBackstageReview(hostOscillate, {
        candidateKey: "r6-p202-lark-2-1-2",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "账户集合 2->1->2 振荡",
        summary: "验证单调代次阻断旧结果",
      });
      expect(resOscillate.outcome).toBe("blocked");
      expect(resOscillate.outcomeReason).toBe("evidence_source_revoked");
      expect(resOscillate.llmCalls).toBe(1);
      expect(seenUserPayloads).toHaveLength(1);

      // 3) Supplementary account revoked AFTER fetchAuthorizedEvidence right before Pass 2 `beforeSend` -> Pass 2 model NEVER receives the revoked item!
      pass = 0;
      seenUserPayloads.length = 0;
      beforePass2SendHook = async () => {
        await fx.hub.harness.commit(async (tx) => {
          (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a"] }; // revokes lark:b right before Pass 2 send!
        }, BG);
      };
      const hostRevokeBeforePass2Send = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => ({
          authorized: true,
          items: [{ id: "supp-b-late", sourceApp: "lark:b", summary: "绝不能在发送前撤权后发给模型的补证内容" }],
        }),
      });
      const resLateRevoke = await runBackstageReview(hostRevokeBeforePass2Send, {
        candidateKey: "r6-p202-revoke-before-pass2-send",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "Pass 2 发送前瞬间撤权补证账户",
        summary: "模型严禁先收到补证再取消",
      });
      expect(resLateRevoke.outcome).toBe("cancelled");
      expect(resLateRevoke.llmCalls).toBe(1); // Pass 2 beforeSend aborted BEFORE transmission!
      expect(seenUserPayloads).toHaveLength(1);

      // 4) P2-04: `fetchAuthorizedEvidence` returning `{ authorized: false }` MUST clear `in_flight` on `reviewTasks`!
      await fx.hub.harness.commit(async (tx) => {
        (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] };
      }, BG);
      pass = 0;
      const hostUnauthEv = makeReviewHost(fx, {
        fetchAuthorizedEvidence: async () => ({ authorized: false, reason: "evidence_account_ungranted" }),
      });
      const resUnauthEv = await runBackstageReview(hostUnauthEv, {
        candidateKey: "r6-p204-unauth-evidence",
        wakeId: "wake-p204-unauth",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "补证未授权状态机测试",
        summary: "绝不能残留在 in_flight",
      });
      expect(resUnauthEv.outcome).toBe("blocked");
      const budgetAfterUnauth = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budgetAfterUnauth.reviewTasks?.["r6-p204-unauth-evidence"]?.status).toBe("retry_pending");
      expect(hasInFlightBackstageReview(budgetAfterUnauth, "r6-p204-unauth-evidence")).toBe(false);
      expect(hasInFlightBackstageReview(budgetAfterUnauth, "wake-p204-unauth")).toBe(false);

      // 5) P2-04: `prepared / wake_owner` external handoff transaction rolls back once -> retry MUST NOT skip as `unchanged_fingerprint`!
      mode = "wake_owner";
      pass = 0;
      const hostWakeOwner = makeReviewHost(fx);
      const wakeCandKey = "backstage-wake:member-goal-1";
      const firstWakeAttempt = await runBackstageReview(hostWakeOwner, {
        candidateKey: wakeCandKey,
        wakeId: "member-goal-1",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "跨成员唤醒派发",
        summary: "通知 Coder 处理失败构建",
      });
      expect(firstWakeAttempt).toMatchObject({ outcome: "prepared", disposition: "wake_owner", retryable: true });

      // Simulate external member-enqueue transaction rolling back!
      await expect(fx.hub.harness.commit(async (tx) => {
        await settleBackstageReviewTaskInTx(tx, { candidateKey: wakeCandKey });
        throw new Error("simulated_member_enqueue_tx_rollback");
      }, BG)).rejects.toThrow("simulated_member_enqueue_tx_rollback");

      const budgetAfterRollback = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(budgetAfterRollback.lastInputFingerprints[wakeCandKey]).toBeUndefined();
      expect(budgetAfterRollback.reviewTasks?.[wakeCandKey]?.status).toBe("retry_pending");

      // Retry with identical input MUST re-run and return `disposition: "wake_owner"` (NOT `silent_decided` / `unchanged_fingerprint`)!
      const secondWakeAttempt = await runBackstageReview(hostWakeOwner, {
        candidateKey: wakeCandKey,
        wakeId: "member-goal-1",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "跨成员唤醒派发",
        summary: "通知 Coder 处理失败构建",
      });
      expect(secondWakeAttempt).toMatchObject({ outcome: "prepared", disposition: "wake_owner", llmCalls: 1 });

      // Once caller's handoff transaction commits `settleBackstageReviewTaskInTx`, subsequent duplicate skips with 0 calls
      await fx.hub.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, { candidateKey: wakeCandKey }), BG);
      const thirdWakeSkip = await runBackstageReview(hostWakeOwner, {
        candidateKey: wakeCandKey,
        wakeId: "member-goal-1",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "跨成员唤醒派发",
        summary: "通知 Coder 处理失败构建",
      });
      expect(thirdWakeSkip).toMatchObject({ outcome: "silent_decided", outcomeReason: "unchanged_fingerprint", llmCalls: 0 });
    });

    it("R7 Astra P2-01/P2-02/P2-03(#2) regressions: shadow mode post-grant block, 23:59:59->00:00:02 SDK onPayload wire-send accounting, omitted-sourceApps [a,b]->[a]->[a,b] restamped-epoch block, proactive-preferences.md-only forgottenTerm before onPayload, and usedEvidenceSources propagation", async () => {
      let wireCalls = 0;
      const seenSysPrompts: string[] = [];
      const seenUsrPayloads: string[] = [];
      let passNum = 0;
      let queryWithoutSourceApps = true;

      const fx = await createHubFixture({
        ambient: (ctx) => {
          wireCalls++;
          passNum++;
          seenSysPrompts.push(extractSystemText(ctx));
          const last = ctx.messages.at(-1);
          seenUsrPayloads.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""));
          if (passNum === 1 && queryWithoutSourceApps) {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "需核对跨渠道补充记录",
              whyDelivery: "确认后再通知",
              evidenceQuery: { query: "季度评审" }, // OMITTED sourceApps!
            });
          }
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: "季度评审材料已对齐，下午可按计划推进。",
            whyEvidence: "多渠道证据一致",
            whyDelivery: "影响下午评审准备",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      await fx.hub.harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        asst.lark = { enabled: true, selectedProfiles: ["a", "b"] };
        asst.spark = { enabled: true };
        await grantBackstageDirectApiInTx(tx, { consent: "granted", providerId: "openai", modelId: "test-model" });
      }, BG);

      let clockNow = Date.parse("2026-12-25T23:59:50Z");
      let beforeOnPayloadHook: (() => Promise<void>) | undefined;
      const underlyingModels = fx.scripted!.models;
      spyAmbientCompletion(underlyingModels, async () => {
        const fn = beforeOnPayloadHook;
        beforeOnPayloadHook = undefined;
        await fn?.();
      });

      const host = makeReviewHost(fx, { now: () => clockNow, timezone: () => "UTC" });

      // (1) P2-01 #2: Switching back to `shadow` AFTER cost grant (`directApiGrant: granted` + `backgroundModel: kulo-provider`) MUST block with 0 wire calls!
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "shadow"), BG);
      expect(await isBackstageInferenceAuthorized(host)).toBe(false);
      const shadowAfterGrant = await runBackstageReview(host, {
        candidateKey: "r7-p201-shadow-after-grant",
        track: "requested",
        requested: true,
        title: "费用已授权但切回影子模式",
        summary: "shadow 模式下绝不可调用一次模型",
      });
      expect(shadowAfterGrant).toMatchObject({
        outcome: "blocked",
        outcomeReason: "backstage_shadow_mode",
        errorCode: "backstage_shadow_mode",
        llmCalls: 0,
      });
      expect(wireCalls).toBe(0);

      // Flipping `active -> shadow` AFTER entry `beforeSend` right before SDK `onPayload` ALSO aborts with 0 wire sends!
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
      beforeOnPayloadHook = async () => {
        await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "shadow"), BG);
      };
      const midPayloadShadow = await runBackstageReview(host, {
        candidateKey: "r7-p201-shadow-at-onpayload",
        track: "requested",
        requested: true,
        title: "SDK 发送瞬间切回 shadow",
        summary: "onPayload 必须实时拦截",
      });
      expect(midPayloadShadow).toMatchObject({
        outcome: "blocked",
        outcomeReason: "backstage_shadow_mode",
        errorCode: "backstage_shadow_mode",
        llmCalls: 0,
      });
      expect(wireCalls).toBe(0);

      // (2) P2-01 #3: Entry `beforeSend` at 23:59:59, SDK `onPayload` at 00:00:02 next day -> charge the following day.
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
      queryWithoutSourceApps = false;
      for (let i = 1; i <= 3; i++) {
        passNum = 0;
        const r = await runBackstageReview(host, {
          candidateKey: `r7-day1-${i}`,
          track: "unrequested",
          title: `Day1 #${i}`,
          summary: `Day1 summary #${i}`,
        });
        expect(r.outcome).toBe("publish_requested");
      }
      expect(wireCalls).toBe(3);

      // 4th call: `completeBoundText`'s first `beforeSend` runs at `23:59:59`, then clock crosses midnight to `00:00:02` right before `onPayload`!
      clockNow = Date.parse("2026-12-25T23:59:59Z");
      beforeOnPayloadHook = async () => {
        clockNow = Date.parse("2026-12-26T00:00:02Z");
      };
      passNum = 0;
      const straddle = await runBackstageReview(host, {
        candidateKey: "r7-straddle-235959-000002",
        track: "unrequested",
        title: "跨午夜 onPayload 调用",
        summary: "beforeSend 在 23:59:59，SDK onPayload 在 00:00:02",
      });
      expect(straddle.outcome).toBe("publish_requested");
      expect(wireCalls).toBe(4);

      const day2Results: string[] = [];
      for (let i = 1; i <= 4; i++) {
        clockNow = Date.parse("2026-12-26T09:00:00Z") + i * 60_000;
        passNum = 0;
        const r = await runBackstageReview(host, {
          candidateKey: `r7-day2-${i}`,
          track: "unrequested",
          title: `Day2 #${i}`,
          summary: `Day2 summary #${i}`,
        });
        day2Results.push(r.outcome);
      }
      expect(day2Results).toEqual(Array(4).fill("publish_requested"));
      expect(wireCalls).toBe(8); // 3 on 2026-12-25 + 5 on 2026-12-26
      const bSnap = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(bSnap.buckets["2026-12-25"]?.unrequestedCalls).toBe(3);
      expect(bSnap.buckets["2026-12-26"]?.unrequestedCalls).toBe(5);

      // (3) P2-02 #1: Omitted `sourceApps` in `needs_evidence` + `[a,b] -> [a] -> [a,b]` rotation during `fetchAuthorizedEvidence`
      //     EVEN WHEN callback stamps latest post-rotation `authEpoch` and `observedEpoch` onto old `lark:b` item!
      queryWithoutSourceApps = true;
      passNum = 0;
      const callsBeforeOsc = wireCalls;
      const hostOmittedSrcOsc = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        fetchAuthorizedEvidence: async () => {
          await fx.hub.harness.commit(async (tx) => {
            (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a"] };
          }, BG);
          await fx.hub.harness.commit(async (tx) => {
            (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["a", "b"] };
          }, BG);
          const postAsst = await fx.hub.harness.snapshot(AssistantDoc, BG);
          const latestObs = getObservedConnectorEpoch(fx.hub.harness, postAsst, "lark:b");
          return {
            authorized: true,
            items: [{
              id: "restamped-lark-b",
              sourceApp: "lark:b",
              observedEpoch: latestObs, // Deliberately re-stamped with post-oscillation epoch!
              summary: "绝不可流入第二轮模型的旧账户 b 证据",
            }],
          };
        },
      });
      const oscBlocked = await runBackstageReview(hostOmittedSrcOsc, {
        candidateKey: "r7-p202-omitted-sourceapps-osc",
        sourceApp: "kulo:backstage",
        track: "requested",
        requested: true,
        title: "未指定 sourceApps 的补证振荡",
        summary: "主来源 kulo:backstage",
      });
      expect(oscBlocked.outcome).toBe("blocked");
      expect(oscBlocked.outcomeReason).toBe("evidence_source_revoked");
      expect(oscBlocked.llmCalls).toBe(1);
      expect(wireCalls).toBe(callsBeforeOsc + 1); // Pass 2 NEVER ran!
      expect(seenUsrPayloads.join("\n")).not.toContain("绝不可流入第二轮模型的旧账户 b 证据");

      // (4) P2-02 #2: Phrase present ONLY in `proactive-preferences.md` added to `forgottenTerms` right before SDK `onPayload` -> 0 wire sends containing phrase!
      const pref0 = await fx.hub.identityFiles.read("proactive-preferences.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveProactivePreferences({
        expected: pref0.version,
        summary: "pref secret",
        content: "# 主动提醒偏好\n- 汇报节奏保持简洁\n- 专属绝密短语青松暗语99\n",
      });
      queryWithoutSourceApps = false;
      passNum = 0;
      const callsBeforeRelTomb = wireCalls;
      beforeOnPayloadHook = async () => {
        await fx.hub.harness.commit(async (tx) => {
          const p = await tx.doc(PersonalityDoc);
          p.forgottenTerms = [{ term: "青松暗语99", normalized: "青松暗语99", addedAt: clockNow }];
          p.revision++;
        }, BG);
      };
      const relTombCancelled = await runBackstageReview(host, {
        candidateKey: "r7-p202-rel-only-forgotten-before-onpayload",
        track: "requested",
        requested: true,
        title: "完全不含遗忘词的用户载荷",
        summary: "遗忘词仅存在于 proactive-preferences.md 系统提示词中",
      });
      expect(relTombCancelled).toMatchObject({
        outcome: "cancelled",
        outcomeReason: "forgotten_term_revoked",
        llmCalls: 0,
      });
      expect(wireCalls).toBe(callsBeforeRelTomb); // 0 wire calls dispatched!
      expect(seenSysPrompts.join("\n")).not.toContain("青松暗语99");

      // (5) P2-03 (#2): `usedEvidenceSources` exports all bound + supplementary external sources with their verified `authEpoch` and `observedEpoch`!
      queryWithoutSourceApps = true;
      passNum = 0;
      const hostWithSparkSupp = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        fetchAuthorizedEvidence: async () => ({
          authorized: true,
          items: [{ id: "spark-supp-1", sourceApp: "spark", summary: "Spark 补充确认邮件正文" }],
        }),
      });
      const wakeWithSupp = await evaluateWakeViaBackstageReview(hostWithSparkSupp, {
        candidateKey: "r7-p203-used-evidence-sources",
        wakeId: "wake-used-ev-1",
        track: "requested",
        requested: true,
        sourceApp: "lark:a",
        title: "主事件飞书 + 补证 Spark",
        summary: "验证 usedEvidenceSources 透传",
        events: [{ id: "bound-lark-a", sourceApp: "lark", accountId: "a", summary: "飞书主事件" }],
      });
      expect(wakeWithSupp.reviewOutcome).toBe("publish_requested");
      expect(wakeWithSupp.usedEvidenceSources).toEqual([
        { sourceApp: "lark:a", authEpoch: expect.any(String), observedEpoch: expect.stringMatching(/^p\d+:o\d+$/) },
        { sourceApp: "spark", authEpoch: expect.any(String), observedEpoch: expect.stringMatching(/^p\d+:o\d+$/) },
      ]);
      // And previously forgotten "青松暗语99" in proactive-preferences.md is ALSO stripped cleanly on fresh systemPrompt build!
      expect(seenSysPrompts.at(-1)).not.toContain("青松暗语99");
    });

    it("R8 Astra P2-01(#2/#3), P2-02 & P2-03(#1/#4) regressions: local bg running with empty grants never calls paid direct Main Brain, 23:59:59 queued onWireSend tx releasing at 00:00:02 charges new day, proactive-preferences.md forgottenTerm committed during last async connector check makes 0 sends/0 budget charge, and deferTaskSettleToCaller holds active in_flight lease + exports usedEvidenceEventIds", async () => {
      // --- Part A: P2-01 (#2) Local background model running + empty grants + active mode NEVER calls paid direct Main Brain ---
      let localChatHits = 0;
      const localSrv = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-local" }] }));
          return;
        }
        req.resume();
        req.on("end", () => {
          localChatHits++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  outcome: "publish_requested",
                  disposition: "deliver",
                  draftText: "本地模型已完成审议，零云端计费。",
                  whyEvidence: "本地后台模型核对通过",
                  whyDelivery: "仅走本机 loopback",
                }),
              },
            }],
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          }));
        });
      });
      await new Promise<void>((resolve) => localSrv.listen(0, "127.0.0.1", () => resolve()));
      registerCleanup(() => new Promise<void>((resolve) => localSrv.close(() => resolve())));
      const localPort = (localSrv.address() as { port: number }).port;

      let paidDirectCalls = 0;
      const fxLocal = await createHubFixture({
        provider: "openai",
        modelId: "paid-main-brain",
        scripted: { provider: "openai", models: [{ id: "paid-main-brain", maxTokens: 8_192 }] },
        ambient: () => {
          paidDirectCalls++;
          return fauxAssistantMessage(fauxText('{"outcome":"silent_decided","disposition":"record","whyEvidence":"paid","whyDelivery":"paid"}'));
        },
      });
      const boundSpy = vi.spyOn(fxLocal.hub.ambientModel, "completeBoundText");
      const hostLocal = makeReviewHost(fxLocal);

      await fxLocal.hub.harness.commit(async (tx) => {
        const asst = await tx.doc(AssistantDoc);
        asst.backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-local", port: localPort, revision: 2 };
        await setSubconsciousRuntimeModeInTx(tx, "active");
      }, BG);
      await fxLocal.hub.ambientModel.start();

      // Verify both grants are completely empty
      const emptyBudget = await fxLocal.hub.harness.snapshot(BackstageBudgetDoc, BG);
      expect(emptyBudget?.subscriptionGrant).toBeUndefined();
      expect(emptyBudget?.directApiGrant).toBeUndefined();

      const localRes = await runBackstageReview(hostLocal, {
        candidateKey: "r8-p201-local-only",
        track: "unrequested",
        title: "仅开启本地后台模型与 active",
        summary: "两个付费 grant 均为空时严禁调用付费直连主脑",
      });
      expect(localRes.outcome).toBe("publish_requested");
      expect(localRes.draftText).toContain("本地模型已完成审议");
      expect(localChatHits).toBe(1);
      expect(paidDirectCalls).toBe(0);
      expect(boundSpy).not.toHaveBeenCalled();

      // Also verify legacy/test `mode: "local"` string routes exclusively to local loopback and ungranted `kulo-provider` without `consent: "granted"` is blocked
      await fxLocal.hub.harness.commit(async (tx) => {
        (await tx.doc(AssistantDoc)).backgroundModel = { mode: "kulo-provider", providerId: "openai", modelId: "paid-main-brain", revision: 3 };
      }, BG);
      const ungrantedKuloProv = await runBackstageReview(hostLocal, {
        candidateKey: "r8-p201-ungranted-kulo-prov",
        track: "unrequested",
        title: "未显式 consent 的 kulo-provider",
        summary: "必须拦截且 0 次直连调用",
      });
      expect(ungrantedKuloProv).toMatchObject({ outcome: "blocked", errorCode: "backstage_model_ungranted", llmCalls: 0 });
      expect(paidDirectCalls).toBe(0);

      // Verify HubRuntime.configureAssistantSpark & configureAssistantNotifications monotonically bump durable AssistantDoc.providerEpochs
      await fxLocal.hub.configureAssistantSpark({ enabled: true });
      const epSpark1 = (await fxLocal.hub.harness.snapshot(AssistantDoc, BG))?.providerEpochs?.spark ?? 0;
      expect(epSpark1).toBeGreaterThanOrEqual(1);
      await fxLocal.hub.configureAssistantSpark({ enabled: false });
      await fxLocal.hub.configureAssistantSpark({ enabled: true });
      const epSpark3 = (await fxLocal.hub.harness.snapshot(AssistantDoc, BG))?.providerEpochs?.spark ?? 0;
      expect(epSpark3).toBe(epSpark1 + 2);
      await fxLocal.hub.configureAssistantNotifications({ enabled: true, muteApp: "Slack" });
      await fxLocal.hub.configureAssistantNotifications({ unmuteApp: "Slack" });
      expect((await fxLocal.hub.harness.snapshot(AssistantDoc, BG))?.providerEpochs?.Slack).toBe(2);

      // --- Part B: P2-01 (#3) `23:59:59` `onWireSend` queued behind prior transaction until `00:00:02` + P2-02 & P2-03 (#1/#4) ---
      let wireCalls = 0;
      let passNum = 0;
      let emitNeedsEvidence = false;
      let nextDisposition: "deliver" | "attach_next" = "deliver";
      const seenSys: string[] = [];

      const fx = await createHubFixture({
        ambient: (ctx) => {
          wireCalls++;
          passNum++;
          seenSys.push(extractSystemText(ctx));
          if (emitNeedsEvidence && passNum === 1) {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "补查 Spark 关联邮件",
              whyDelivery: "确认后再生成正文",
              evidenceQuery: { query: "合同定稿", sourceApps: ["spark"] },
            });
          }
          return JSON.stringify({
            outcome: nextDisposition === "deliver" ? "publish_requested" : "prepared",
            disposition: nextDisposition,
            draftText: "R8 正式审议正文：合同定稿与飞书确认均已齐备。",
            whyEvidence: "主事件与补证一致",
            whyDelivery: "直接影响签署动作",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      await fx.hub.harness.commit(async (tx) => {
        await grantBackstageDirectApiInTx(tx, { consent: "granted", providerId: "openai", modelId: "test-model" });
      }, BG);

      let clockNow = Date.parse("2026-12-25T23:59:50Z");
      let onEnterOnPayload: (() => Promise<void>) | undefined;
      const underlyingModels = fx.scripted!.models;
      spyAmbientCompletion(underlyingModels, async () => {
        const fn = onEnterOnPayload;
        onEnterOnPayload = undefined;
        await fn?.();
      });

      let onConnectorCheck: ((src: string, count: number) => Promise<void>) | undefined;
      let connCheckCount = 0;
      const host = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        isConnectorEnabled: async (src) => {
          connCheckCount++;
          await onConnectorCheck?.(src, connCheckCount);
          return true;
        },
      });

      // 3 calls on 2026-12-25
      for (let i = 1; i <= 3; i++) {
        passNum = 0;
        const r = await runBackstageReview(host, {
          candidateKey: `r8-day1-${i}`,
          track: "unrequested",
          title: `R8 Day1 #${i}`,
          summary: `Day1 summary #${i}`,
        });
        expect(r.outcome).toBe("publish_requested");
      }
      expect(wireCalls).toBe(3);

      // 4th call enters `onWireSend` at 23:59:59 while a prior `harness.commit` holds the commit lock until 00:00:02!
      clockNow = Date.parse("2026-12-25T23:59:59Z");
      let releaseBlockingTx!: () => void;
      let blockingTxAcquired!: () => void;
      const blockingTxReady = new Promise<void>((r) => { blockingTxAcquired = r; });
      let blockingTxPromise: Promise<unknown> | undefined;
      onConnectorCheck = async (_src, count) => {
        // Trigger inside `onWireSend`'s `verifyPreWireGates` so `onWireSend` is already active at 23:59:59 when it queues on `harness.commit`!
        if (count === 3 && !blockingTxPromise) {
          blockingTxPromise = fx.hub.harness.commit(async (tx) => {
            await tx.doc(AssistantDoc);
            blockingTxAcquired();
            await new Promise<void>((r) => { releaseBlockingTx = r; });
          }, BG);
          await blockingTxReady;
          // Advance clock to 00:00:02 right before releasing the prior commit lock!
          setTimeout(() => {
            clockNow = Date.parse("2026-12-26T00:00:02Z");
            releaseBlockingTx();
          }, 10);
        }
      };
      connCheckCount = 0;
      passNum = 0;
      const queuedStraddle = await runBackstageReview(host, {
        candidateKey: "r8-queued-235959-000002",
        sourceApp: "lark",
        track: "unrequested",
        title: "23:59:59 进入 onWireSend 排队至 00:00:02 放行",
        summary: "必须记入新的一天 2026-12-26",
      });
      await blockingTxPromise;
      onConnectorCheck = undefined;
      expect(queuedStraddle.outcome).toBe("publish_requested");
      expect(wireCalls).toBe(4);

      // Four more distinct reviews must be counted on the second day.
      const r8Day2: string[] = [];
      for (let i = 1; i <= 4; i++) {
        clockNow = Date.parse("2026-12-26T08:00:00Z") + i * 60_000;
        passNum = 0;
        const r = await runBackstageReview(host, {
          candidateKey: `r8-day2-${i}`,
          track: "unrequested",
          title: `R8 Day2 #${i}`,
          summary: `Day2 summary #${i}`,
        });
        r8Day2.push(r.outcome);
      }
      expect(r8Day2).toEqual(Array(4).fill("publish_requested"));
      expect(wireCalls).toBe(8);
      const afterDay2Budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(afterDay2Budget.buckets["2026-12-25"]?.unrequestedCalls).toBe(3);
      expect(afterDay2Budget.buckets["2026-12-26"]?.unrequestedCalls).toBe(5);

      // --- Part C: P2-02 `proactive-preferences.md`-only forgottenTerm committed DURING `onWireSend`'s last async `isConnectorEnabled` check ---
      clockNow = Date.parse("2026-12-27T10:00:00Z");
      const pref0 = await fx.hub.identityFiles.read("proactive-preferences.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveProactivePreferences({
        expected: pref0.version,
        summary: "r8 secret",
        content: "# 主动提醒偏好\n- 先给结论\n- 仅在偏好文档出现的绝密词松涛暗语R8\n",
      });
      const callsBeforeP202 = wireCalls;
      connCheckCount = 0;
      let injectedDuringOnWireConnCheck = false;
      onEnterOnPayload = async () => {
        // Arm the hook right when `onPayload` (`runWireHooks` -> `onWireSend`) begins!
        onConnectorCheck = async () => {
          if (!injectedDuringOnWireConnCheck) {
            injectedDuringOnWireConnCheck = true;
            await fx.hub.harness.commit(async (tx) => {
              const p = await tx.doc(PersonalityDoc);
              p.forgottenTerms = [{ term: "松涛暗语R8", normalized: "松涛暗语r8", addedAt: clockNow }];
              p.revision++;
            }, BG);
          }
        };
      };
      const p202Res = await runBackstageReview(host, {
        candidateKey: "r8-p202-during-last-async-conn-check",
        sourceApp: "lark",
        track: "unrequested",
        title: "用户消息不含任何敏感词",
        summary: "在最后一次异步连接器检查期间提交 proactive-preferences.md 遗忘词",
        events: [{ id: "ev-clean-1", sourceApp: "lark", summary: "普通飞书进展" }],
      });
      onConnectorCheck = undefined;
      expect(injectedDuringOnWireConnCheck).toBe(true);
      expect(p202Res).toMatchObject({
        outcome: "cancelled",
        outcomeReason: "forgotten_term_revoked",
        llmCalls: 0,
      });
      expect(wireCalls).toBe(callsBeforeP202); // 0 wire sends!
      expect(seenSys.join("\n")).not.toContain("松涛暗语R8");
      const p202Budget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(p202Budget.buckets["2026-12-27"]?.unrequestedCalls ?? 0).toBe(0); // 0 budget deducted!

      // --- Part D: P2-03 (#1 & #4) `deferTaskSettleToCaller: true` holds active `in_flight` lease + persists draft + exports `usedEvidenceEventIds` ---
      clockNow = Math.max(clockNow, Date.now());
      emitNeedsEvidence = true;
      nextDisposition = "deliver";
      passNum = 0;
      const wakeId = "wake-r8-defer-1";
      const taskCandKey = `wake:assistant_wake:${wakeId}`;
      const admittedRec = await fx.hub.harness.commit(async (tx) => {
        const b = await tx.doc(BackstageBudgetDoc);
        const rec = await admitProactiveDeliveryInTx(tx, {
          wakeId, target: "root", conversationId: 1, generation: 1, track: "requested",
          situationId: "sit-r8-defer", situationKey: "lark:r8-defer", sourceApp: "lark", sourceLabel: "飞书",
          title: "原始事项摘要", summary: "绝不能被重连恢复抢先降级为原始事项摘要",
          ruleIds: ["watch-once-1"], requestId: `kulo:assistant-wake:${wakeId}`, createdAt: clockNow, updatedAt: clockNow,
        });
        b.reviewTasks![taskCandKey] = {
          candidateKey: taskCandKey, fingerprint: `admit:${wakeId}`, track: "requested", status: "in_flight",
          wakeId, topicId: "root", conversationId: 1, deliveryRecordKey: rec.key, retryable: true, attempts: 0, updatedAt: clockNow,
        };
        b.revision++;
        return rec;
      }, BG);

      const hostSupp = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        fetchAuthorizedEvidence: async () => ({
          authorized: true,
          items: [{ id: "digest:77", eventIds: ["ev-supp-spark-77"], sourceApp: "spark", summary: "Spark 补证确认合同附件齐备" }],
        }),
      });
      const wakeRes = await evaluateWakeViaBackstageReview(hostSupp, {
        candidateKey: taskCandKey,
        wakeId,
        deliveryRecordKey: admittedRec.key,
        deferTaskSettleToCaller: true,
        track: "requested",
        requested: true,
        sourceApp: "lark",
        title: "原始事项摘要",
        summary: "合同终稿确认",
        events: [{ id: "ev-primary-lark-1", sourceApp: "lark", summary: "飞书触发一次性规则" }],
      });
      expect(wakeRes.reviewOutcome).toBe("publish_requested");
      expect(wakeRes.draftText).toContain("R8 正式审议正文");
      expect(wakeRes.usedEvidenceEventIds).toEqual(["ev-primary-lark-1", "digest:77", "ev-supp-spark-77"]);

      // Right after review returns (before caller's `pubStage` commits!), lease MUST still be `in_flight` with recoverable draft persisted!
      const [midBudgetSnap, midDelivSnap] = await Promise.all([
        fx.hub.harness.snapshot(BackstageBudgetDoc, BG),
        fx.hub.harness.snapshot(ProactiveDeliveryDoc, BG),
      ]);
      const midTask = midBudgetSnap?.reviewTasks?.[taskCandKey];
      expect(midTask).toMatchObject({
        status: "in_flight",
        lastOutcome: "publish_requested",
        lastDisposition: "deliver",
        draftText: expect.stringContaining("R8 正式审议正文"),
        usedEvidenceEventIds: ["ev-primary-lark-1", "digest:77", "ev-supp-spark-77"],
      });
      expect(hasActiveInFlightBackstageReview(midBudgetSnap, admittedRec, clockNow + 5_000)).toBe(true);
      expect(midDelivSnap?.records?.[admittedRec.key]?.reviewOutcome).toBe("pending");

      // Reconnect recovery running in this gap MUST skip `admittedRec` (0 `recovered_empty_output` preemptions!)
      const failedCallbacks: string[] = [];
      const recCount = await reconcilePendingProactiveDeliveries(fx.hub.harness, {
        isClosed: () => false,
        now: () => clockNow + 5_000,
        onInFlight: () => {},
        onFailedOrUncertain: async (_r, _k, reason) => { failedCallbacks.push(reason); },
      }, BG);
      expect(recCount).toBe(0);
      expect(failedCallbacks).toEqual([]);

      // Also verify `attach_next` with `deferTaskSettleToCaller: true` keeps `ProactiveDeliveryDoc` record recoverable (`reviewOutcome === "pending"`) until caller enqueues & settles
      nextDisposition = "attach_next";
      passNum = 0;
      const attachWakeId = "wake-r8-attach-defer";
      const attachCandKey = `wake:assistant_wake:${attachWakeId}`;
      const attachRec = await fx.hub.harness.commit(async (tx) => admitProactiveDeliveryInTx(tx, {
        wakeId: attachWakeId, target: "root", conversationId: 1, generation: 1, track: "unrequested",
        situationId: "sit-r8-attach", situationKey: "lark:r8-attach", sourceApp: "lark", sourceLabel: "飞书",
        title: "待附带提醒", summary: "顺带提及事项", ruleIds: [], requestId: `kulo:assistant-wake:${attachWakeId}`,
        createdAt: clockNow, updatedAt: clockNow,
      }), BG);
      const attachRes = await evaluateWakeViaBackstageReview(hostSupp, {
        candidateKey: attachCandKey,
        wakeId: attachWakeId,
        deliveryRecordKey: attachRec.key,
        deferTaskSettleToCaller: true,
        track: "unrequested",
        sourceApp: "lark",
        title: "待附带提醒",
        summary: "顺带提及事项",
        events: [{ id: "ev-attach-1", sourceApp: "lark", summary: "飞书普通更新" }],
      });
      expect(attachRes.disposition).toBe("attach_next");
      const midAttachDeliv = (await fx.hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records[attachRec.key]!;
      expect(midAttachDeliv.reviewOutcome).toBe("pending");
      expect(isRecoverableProactiveDelivery(midAttachDeliv)).toBe(true);

      // Once caller commits `settleBackstageReviewTaskInTx`, `in_flight` lease clears and persisted draft is scrubbed
      await fx.hub.harness.commit(async (tx) => {
        await settleBackstageReviewTaskInTx(tx, { candidateKey: taskCandKey, publicationRef: "pub:1:99", now: clockNow + 6_000 });
        await settleBackstageReviewTaskInTx(tx, { candidateKey: attachCandKey, now: clockNow + 6_000 });
      }, BG);
      const settledBudget = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      expect(settledBudget.reviewTasks?.[taskCandKey]?.status).toBe("settled");
      expect(settledBudget.reviewTasks?.[taskCandKey]?.draftText).toBeUndefined();
      expect(hasActiveInFlightBackstageReview(settledBudget, admittedRec, clockNow + 6_000)).toBe(false);
    });

    it("R9 Astra P2-01 regressions: persisted localOnly strictly overrides historical directApiGrant/subscriptionGrant, same-name model baseUrl drift fails closed with backstage_direct_binding_drifted (never masked by local model), and onWireSend locks route & bindingKey inside tx", async () => {
      let localHits = 0;
      let localHealthy = true;
      const localSrv = http.createServer((req, res) => {
        if (!localHealthy) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "local_down" }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-omlx" }] }));
          return;
        }
        req.resume();
        req.on("end", () => {
          localHits++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  outcome: "publish_requested",
                  disposition: "deliver",
                  draftText: "R9 本地 oMLX 零计费审议完成。",
                  whyEvidence: "仅本地模型推理",
                  whyDelivery: "符合用户不计费约束",
                }),
              },
            }],
            usage: { prompt_tokens: 32, completion_tokens: 18, total_tokens: 50 },
          }));
        });
      });
      await new Promise<void>((resolve) => localSrv.listen(0, "127.0.0.1", () => resolve()));
      registerCleanup(() => new Promise<void>((resolve) => localSrv.close(() => resolve())));
      const localPort = (localSrv.address() as { port: number }).port;

      let paidDirectCalls = 0;
      const fx = await createHubFixture({
        provider: "kulo-gateway",
        modelId: "paid-main-brain",
        scripted: { provider: "kulo-gateway", models: [{ id: "paid-main-brain", maxTokens: 8_192 }] },
        ambient: () => {
          paidDirectCalls++;
          return fauxAssistantMessage(fauxText('{"outcome":"silent_decided","disposition":"record","whyEvidence":"paid","whyDelivery":"paid"}'));
        },
      });
      const boundSpy = vi.spyOn(fx.hub.ambientModel, "completeBoundText");
      let clockNow = Date.parse("2026-12-28T09:00:00Z");
      let onWireConnHook: (() => Promise<void>) | undefined;
      let connChecks = 0;
      const host = makeReviewHost(fx, {
        defaultProviderId: "kulo-gateway",
        now: () => clockNow,
        timezone: () => "UTC",
        isConnectorEnabled: async () => {
          connChecks++;
          await onWireConnHook?.();
          return true;
        },
      });

      // 1) Seed paid direct Main Brain on vendor-a (`kulo-gateway`), grant `directApiGrant` (with `bindingKey`), then switch to `shadow` keeping historical grant!
      const grantedV1 = await fx.hub.harness.commit(async (tx) => {
        const s = await tx.doc(KuloSettingsDoc);
        s.model.defaultProvider = "kulo-gateway";
        s.model.defaultModel = "paid-main-brain";
        s.model.baseUrl = "https://api.vendor-a.example/v1";
        s.model.gatewayModels = [{ id: "paid-main-brain", name: "Paid Main Brain" }];
        const asst = await tx.doc(AssistantDoc);
        asst.enabled = true;
        asst.lark = { enabled: true, selectedProfiles: ["ops"] };
        await setSubconsciousRuntimeModeInTx(tx, "active");
        return grantBackstageDirectApiInTx(tx, { consent: "granted", defaultProviderId: "kulo-gateway", now: clockNow });
      }, BG);
      expect(grantedV1.bindingKey).toBeTruthy();

      const paidOk = await runBackstageReview(host, {
        candidateKey: "r9-p201-initial-paid",
        track: "unrequested",
        title: "初始合法付费授权",
        summary: "验证基线直连可运行",
      });
      expect(paidOk.outcome).toBe("silent_decided");
      expect(paidDirectCalls).toBe(1);

      // Switch to shadow while keeping historical `directApiGrant.consent === "granted"`, start local oMLX, set `localOnly = true` + `active`!
      await fx.hub.harness.commit(async (tx) => {
        await setSubconsciousRuntimeModeInTx(tx, "shadow");
        (await tx.doc(AssistantDoc)).backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-omlx", port: localPort, revision: 2 };
      }, BG);
      await fx.hub.ambientModel.start();

      await fx.hub.harness.commit(async (tx) => {
        await setBackstageLocalOnlyInTx(tx, true, clockNow + 1_000);
        await setSubconsciousRuntimeModeInTx(tx, "active");
      }, BG);
      // Verify historical `directApiGrant.consent` is STILL `"granted"`, yet `localOnly === true` strictly overrides it!
      expect((await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.directApiGrant?.consent).toBe("granted");
      expect((await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.localOnly).toBe(true);

      boundSpy.mockClear();
      const authLocalOnly = await inspectBackstageInferenceAuthorization(host);
      expect(authLocalOnly).toMatchObject({ authorized: true, route: "local_ambient", localModelId: "qwen3-omlx" });

      const localOnlyRun = await runBackstageReview(host, {
        candidateKey: "r9-p201-historical-grant-local-only",
        track: "unrequested",
        title: "保留历史直连 grant 后开启仅本地无计费",
        summary: "严禁调用付费直连主脑",
      });
      expect(localOnlyRun.outcome).toBe("publish_requested");
      expect(localOnlyRun.draftText).toContain("R9 本地 oMLX 零计费审议完成");
      expect(localHits).toBe(1);
      expect(paidDirectCalls).toBe(1); // 0 additional paid calls!
      expect(boundSpy).not.toHaveBeenCalled();

      // Also verify `localOnly = true` + explicit `directApiGrant: declined` & `subscriptionGrant: declined` STILL routes to `local_ambient` (never 409/declined)!
      await fx.hub.harness.commit(async (tx) => {
        await revokeBackstageDirectApiInTx(tx, { now: clockNow + 2_000 });
        await revokeBackstageSubscriptionInTx(tx, { now: clockNow + 2_000 });
      }, BG);
      const localWithDeclinedPaid = await runBackstageReview(host, {
        candidateKey: "r9-p201-declined-paid-local-only",
        track: "unrequested",
        title: "明确拒绝付费授权同时保持仅本地",
        summary: "必须继续走本地模型",
      });
      expect(localWithDeclinedPaid.outcome).toBe("publish_requested");
      expect(localHits).toBe(2);
      expect(paidDirectCalls).toBe(1);

      // When `localOnly === true` and local background model becomes unavailable (even if historical `directApiGrant` had `consent: "granted"`!), fail closed with `backstage_local_only_unavailable`!
      await fx.hub.harness.commit(async (tx) => {
        await grantBackstageDirectApiInTx(tx, { consent: "granted", defaultProviderId: "kulo-gateway", now: clockNow + 3_000 });
        (await tx.doc(AssistantDoc)).backgroundModel = { mode: "off", revision: 3 };
      }, BG);
      const localUnavailable = await runBackstageReview(host, {
        candidateKey: "r9-p201-local-only-unavailable",
        track: "requested",
        requested: true,
        title: "仅本地模式下本地模型关闭",
        summary: "即使存在历史付费授权也必须阻断",
      });
      expect(localUnavailable).toMatchObject({
        outcome: "blocked",
        errorCode: "backstage_local_only_unavailable",
        outcomeReason: "backstage_local_only_unavailable",
        llmCalls: 0,
      });
      expect(paidDirectCalls).toBe(1);

      // 2) Bug 2: Same-name direct model changing `baseUrl` WHILE local oMLX model IS running & healthy MUST fail closed with `backstage_direct_binding_drifted`!
      localHealthy = true;
      await fx.hub.harness.commit(async (tx) => {
        await setBackstageLocalOnlyInTx(tx, false, clockNow + 4_000);
        (await tx.doc(AssistantDoc)).backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-omlx", port: localPort, revision: 4 };
        await grantBackstageDirectApiInTx(tx, { consent: "granted", defaultProviderId: "kulo-gateway", now: clockNow + 4_000 });
      }, BG);
      await fx.hub.ambientModel.start();
      expect((await inspectBackstageInferenceAuthorization(host)).route).toBe("direct_main_brain");

      // Mutate `baseUrl` on the same-named `kulo-gateway` / `paid-main-brain` to vendor-b!
      await fx.hub.harness.commit(async (tx) => {
        (await tx.doc(KuloSettingsDoc)).model.baseUrl = "https://api.vendor-b.example/v1";
      }, BG);
      const driftedInspection = await inspectBackstageInferenceAuthorization(host);
      expect(driftedInspection).toMatchObject({ authorized: false, errorCode: "backstage_direct_binding_drifted" });
      expect(await isBackstageInferenceAuthorized(host)).toBe(false);

      const driftedRun = await runBackstageReview(host, {
        candidateKey: "r9-p201-same-name-baseurl-drift",
        track: "requested",
        requested: true,
        title: "同名直连模型更换 baseUrl",
        summary: "本地模型就绪也不得掩盖漂移或静默跨路由回退",
      });
      expect(driftedRun).toMatchObject({
        outcome: "blocked",
        errorCode: "backstage_direct_binding_drifted",
        outcomeReason: "backstage_direct_binding_drifted",
        llmCalls: 0,
      });
      expect(paidDirectCalls).toBe(1);
      expect(localHits).toBe(2); // Local model was NEVER silently substituted either!

      // 3) Bug 3: Unified precheck & `onWireSend` route/bindingKey lock inside `onWireSend`'s serialized `harness.commit` transaction!
      // Re-grant for vendor-b so initial precheck locks `route: "direct_main_brain"` + `lockedBindingKey`, then flip `localOnly = true` (and in 2nd run flip `baseUrl`) right before `onWireSend`'s `tx`!
      await fx.hub.harness.commit(async (tx) => {
        await grantBackstageDirectApiInTx(tx, { consent: "granted", defaultProviderId: "kulo-gateway", now: clockNow + 5_000 });
      }, BG);
      const underlyingModels = fx.scripted!.models;
      let onPayloadBeforeTxHook: (() => Promise<void>) | undefined;
      spyAmbientCompletion(underlyingModels);

      // Flip `localOnly = true` during `onWireSend`'s last connector check (while `onWireSend` is already entered, right before its `harness.commit`!):
      // Note that `txAuth.authorized` is `true` (via `local_ambient`), yet `txAuth.route` ("local_ambient") !== `lockedRoute` ("direct_main_brain") -> MUST block!
      connChecks = 0;
      onWireConnHook = async () => {
        if (connChecks === 3 && onPayloadBeforeTxHook) {
          const fn = onPayloadBeforeTxHook;
          onPayloadBeforeTxHook = undefined;
          await fn();
        }
      };
      onPayloadBeforeTxHook = async () => {
        await fx.hub.harness.commit((tx) => setBackstageLocalOnlyInTx(tx, true, clockNow + 6_000), BG);
      };
      const routeSwitchedAtWire = await runBackstageReview(host, {
        candidateKey: "r9-p201-wire-route-lock",
        sourceApp: "lark:ops",
        track: "unrequested",
        title: "发送事务前路由从直连变为本地",
        summary: "onWireSend 必须因 lockedRoute 不一致而阻断",
      });
      expect(routeSwitchedAtWire).toMatchObject({ outcome: "blocked", llmCalls: 0 });
      expect(paidDirectCalls).toBe(1);

      // Restore `localOnly = false`, then flip `baseUrl` right before `onWireSend`'s `harness.commit` -> `txAuth` fails `backstage_direct_binding_drifted` inside `tx` with 0 sends & 0 budget charge!
      await fx.hub.harness.commit((tx) => setBackstageLocalOnlyInTx(tx, false, clockNow + 7_000), BG);
      connChecks = 0;
      onPayloadBeforeTxHook = async () => {
        await fx.hub.harness.commit(async (tx) => {
          (await tx.doc(KuloSettingsDoc)).model.baseUrl = "https://api.vendor-c.example/v1";
        }, BG);
      };
      const bindingSwitchedAtWire = await runBackstageReview(host, {
        candidateKey: "r9-p201-wire-binding-lock",
        sourceApp: "lark:ops",
        track: "unrequested",
        title: "发送事务前瞬间更换同名模型 baseUrl",
        summary: "onWireSend 事务内必须拦截且 0 计费",
      });
      onWireConnHook = undefined;
      expect(bindingSwitchedAtWire).toMatchObject({
        outcome: "blocked",
        errorCode: "backstage_direct_binding_drifted",
        llmCalls: 0,
      });
      expect(paidDirectCalls).toBe(1);
      const dayKey = formatBackstageDayKey(clockNow, "UTC");
      // Only the 3 completed unrequested runs (1 baseline paid + 2 local oMLX) were charged; both aborted onWireSend runs charged 0!
      expect((await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.buckets[dayKey]?.unrequestedCalls).toBe(3);
    });

    it("R9 Astra P2-03 regressions: mints leaseToken on in_flight reviewTasks, recovers persisted deliver/attach_next/silent_decided drafts via claimExpiredBackstageDraftForRecoveryInTx after 60,001ms & restart, and fences out stalled callers via expectedLeaseToken CAS", async () => {
      let currentMode: "deliver" | "attach_next" | "silent" = "deliver";
      let pass = 0;
      const fx = await createHubFixture({
        ambient: () => {
          pass++;
          if (pass === 1 && currentMode !== "silent") {
            return JSON.stringify({
              outcome: "needs_evidence",
              whyEvidence: "补查 Spark 合同定稿确认邮件",
              whyDelivery: "确认后再定交付方式",
              evidenceQuery: { query: "R9_LEASE_RECOVERY", sourceApps: ["spark"] },
            });
          }
          if (currentMode === "deliver") {
            return JSON.stringify({
              outcome: "publish_requested",
              disposition: "deliver",
              draftText: "R9 租约恢复正式草稿：法务与财务均已签批，可直接归档。",
              whyEvidence: "飞书与 Spark 补证均已确认签批",
              whyDelivery: "一次性关注规则命中",
            });
          }
          if (currentMode === "attach_next") {
            return JSON.stringify({
              outcome: "prepared",
              disposition: "attach_next",
              draftText: "R9 租约恢复顺带提草稿：补充回执已齐备，下次对话顺带告知。",
              whyEvidence: "补证邮件已确认",
              whyDelivery: "非紧急事项走下次顺带提",
            });
          }
          return JSON.stringify({
            outcome: "silent_decided",
            disposition: "record",
            whyEvidence: "常规心跳无新动作",
            whyDelivery: "静默记录",
          });
        },
      });
      await authorizeApiReviewFixture(fx);
      let clockNow = Date.parse("2026-12-29T10:00:00Z");
      const host = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        fetchAuthorizedEvidence: async () => ({
          authorized: true,
          items: [{ id: "digest:901", eventIds: ["ev-spark-901"], sourceApp: "spark", summary: "Spark 补证确认法务已签批" }],
        }),
      });

      for (const mode of ["deliver", "attach_next", "silent"] as const) {
        currentMode = mode;
        pass = 0;
        clockNow += 100_000;
        const wakeId = `wake-r9-p203-${mode}`;
        const candKey = `wake:assistant_wake:${wakeId}`;
        const track = mode === "deliver" ? ("requested" as const) : ("unrequested" as const);
        const rec = await fx.hub.harness.commit((tx) => admitProactiveDeliveryInTx(tx, {
          wakeId, target: "root", conversationId: 1, generation: 1, track,
          situationId: `sit-${mode}`, situationKey: `lark:${mode}`, sourceApp: "lark", sourceLabel: "飞书",
          title: `原始摘要-${mode}`, summary: `绝不能退化为原始摘要-${mode}`,
          ruleIds: mode === "deliver" ? ["rule-once-r9"] : [],
          requestId: `kulo:assistant-wake:${wakeId}`, createdAt: clockNow, updatedAt: clockNow,
        }), BG);

        const reviewRes = await evaluateWakeViaBackstageReview(host, {
          candidateKey: candKey,
          wakeId,
          deliveryRecordKey: rec.key,
          deferTaskSettleToCaller: true,
          track,
          requested: track === "requested",
          sourceApp: "lark",
          title: `原始摘要-${mode}`,
          summary: `触发审议-${mode}`,
          events: [{ id: `ev-lark-${mode}`, sourceApp: "lark", summary: "飞书主事件" }],
        });
        expect(reviewRes.leaseToken).toMatch(/^lease-/);
        const originalLeaseToken = reviewRes.leaseToken!;

        // Before 60,000ms (at +59,999ms), `claimExpiredBackstageDraftForRecoveryInTx` MUST return `undefined` and leave `leaseToken` untouched!
        const earlyClaim = await fx.hub.harness.commit((tx) => claimExpiredBackstageDraftForRecoveryInTx(tx, {
          deliveryRecordKey: rec.key,
          wakeId,
          topicId: "root",
          now: clockNow + BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS - 1,
        }), BG);
        expect(earlyClaim).toBeUndefined();

        // Advance simulated clock by 60,001ms: `claimExpiredBackstageDraftForRecoveryInTx` atomically claims & rotates `leaseToken`!
        const expiredAt = clockNow + BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS + 1;
        const claimed = await fx.hub.harness.commit((tx) => claimExpiredBackstageDraftForRecoveryInTx(tx, {
          deliveryRecordKey: rec.key,
          wakeId,
          topicId: "root",
          now: expiredAt,
        }), BG);
        expect(claimed).toBeDefined();
        // Returned object MUST be plain JSON (serializable outside `harness.commit` without `Cannot use a settled overlay`!)
        expect(() => JSON.stringify(claimed)).not.toThrow();
        expect(claimed!.recoveryLeaseToken).toMatch(/^recover-/);
        expect(claimed!.recoveryLeaseToken).not.toBe(originalLeaseToken);
        if (mode === "deliver") {
          expect(claimed).toMatchObject({
            reviewOutcome: "publish_requested",
            disposition: "deliver",
            draftText: expect.stringContaining("R9 租约恢复正式草稿"),
            usedEvidenceEventIds: [`ev-lark-${mode}`, "digest:901", "ev-spark-901"],
          });
          expect(claimed!.usedEvidenceSources).toEqual(expect.arrayContaining([
            expect.objectContaining({ sourceApp: "lark" }),
            expect.objectContaining({ sourceApp: "spark" }),
          ]));
        } else if (mode === "attach_next") {
          expect(claimed).toMatchObject({
            reviewOutcome: "prepared",
            disposition: "attach_next",
            draftText: expect.stringContaining("R9 租约恢复顺带提草稿"),
            usedEvidenceEventIds: [`ev-lark-${mode}`, "digest:901", "ev-spark-901"],
          });
        } else {
          expect(claimed).toMatchObject({
            reviewOutcome: "silent_decided",
            disposition: "record",
          });
        }

        // Immediately after claim (+1ms), a second concurrent recovery check sees the refreshed 60s recovery lease and returns `undefined`!
        const concurrentClaim = await fx.hub.harness.commit((tx) => claimExpiredBackstageDraftForRecoveryInTx(tx, {
          deliveryRecordKey: rec.key,
          wakeId,
          topicId: "root",
          now: expiredAt + 1,
        }), BG);
        expect(concurrentClaim).toBeUndefined();

        // Stalled original caller waking up with `originalLeaseToken` MUST be fenced out (`false`) while recovery holds the lease!
        const staleSettleWhileInFlight = await fx.hub.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, {
          candidateKey: candKey,
          expectedLeaseToken: originalLeaseToken,
          publicationRef: "pub:1:9999",
          outcomeReason: "stale_caller_should_fail",
          now: expiredAt + 5,
        }), BG);
        expect(staleSettleWhileInFlight).toBe(false);
        expect((await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.reviewTasks?.[candKey]?.status).toBe("in_flight");

        // Recovery caller settles with `claimed.recoveryLeaseToken` -> succeeds (`true`) and scrubs `draftText`!
        const recoverySettled = await fx.hub.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, {
          candidateKey: candKey,
          expectedLeaseToken: claimed!.recoveryLeaseToken,
          publicationRef: mode === "deliver" ? "pub:1:501" : undefined,
          outcomeReason: "recovered_persisted_draft",
          now: expiredAt + 10,
        }), BG);
        expect(recoverySettled).toBe(true);
        const afterSettleTask = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.reviewTasks?.[candKey];
        expect(afterSettleTask).toMatchObject({
          status: "settled",
          leaseToken: claimed!.recoveryLeaseToken,
          outcomeReason: "recovered_persisted_draft",
        });
        expect(afterSettleTask?.draftText).toBeUndefined();

        // Late stalled original caller arriving AFTER recovery settled MUST ALSO be fenced out (`false`) and never overwrite settled outcomeReason!
        const staleSettleAfterDone = await fx.hub.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, {
          candidateKey: candKey,
          expectedLeaseToken: originalLeaseToken,
          publicationRef: "pub:1:8888",
          outcomeReason: "late_stale_overwrite",
          now: expiredAt + 20,
        }), BG);
        expect(staleSettleAfterDone).toBe(false);
        expect((await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))?.reviewTasks?.[candKey]?.outcomeReason).toBe("recovered_persisted_draft");
      }
    });

    it("R10 Astra P3-01 (#1.2): AssistantLedger.withVerificationBarrier strictly serializes concurrent deleteEvents/pruneExpiredBodies/recall against async MemoryStorage.commit with zero race window", async () => {
      const fx = await createHubFixture({ fallback: "unused" });
      const ledgerDir = useTempDir("kulo-r10-ledger-barrier");
      const ledger = new AssistantLedger({ stateDir: ledgerDir, rawBodyTtlMs: 100 });
      registerCleanup(() => ledger.close());

      const baseNow = Date.parse("2026-12-30T10:00:00Z");
      const ingested = await ledger.ingestBatch("env-local", {
        batchId: "batch-r10-1",
        driverId: "lark-cli",
        streamId: "lark:ops",
        sourceEpoch: "ep-1",
        events: [
          { nativeEventId: "msg-r10-1", eventVersion: "v1", appId: "lark:ops", appLabel: "飞书", title: "单测报告 E1", body: "Vitest: 18 passed, 0 failed", occurredAt: baseNow },
          { nativeEventId: "msg-r10-2", eventVersion: "v1", appId: "lark:ops", appLabel: "飞书", title: "单测报告 E2", body: "Vitest: 12 passed, 0 failed", occurredAt: baseNow + 10 },
          { nativeEventId: "msg-r10-3", eventVersion: "v1", appId: "lark:ops", appLabel: "飞书", title: "单测报告 E3", body: "Vitest: 6 passed, 0 failed", occurredAt: baseNow + 20 },
          { nativeEventId: "msg-r10-4", eventVersion: "v1", appId: "lark:ops", appLabel: "飞书", title: "单测报告 E4", body: "Vitest: 4 passed, 0 failed", occurredAt: baseNow + 30 },
        ],
      }, (s) => s, baseNow);
      const [e1, e2, e3, e4] = ingested.inserted.map((e) => e.id) as [string, string, string, string];
      expect(await ledger.verifySourceEvents([e1, e2])).toBe(true);

      // Case A (Exact Astra R9 P3-01 #1.2 counterexample):
      // `deleteEvents([E1])` is fired on the exact microtask right after `verifySourceEvents([E1, E2])` returns `true`
      // and BEFORE `MemoryStorage.commit` completes inside `withVerificationBarrier`!
      const timeline: string[] = [];
      let concurrentDeletePromise: Promise<number> | undefined;
      ledger.setOnWrite(() => { timeline.push("sqlite_on_write"); });

      const commitOutcome = await ledger.withVerificationBarrier(async () => {
        const alive4 = await ledger.verifySourceEvents([e1, e2], { [e1]: "v1", [e2]: "v1" });
        expect(alive4).toBe(true);
        timeline.push("batch4_verified_true");

        // Spawn concurrent `deleteEvents([E1])` right between `verifySourceEvents` and `harness.commit`!
        concurrentDeletePromise = ledger.deleteEvents([e1]).then((erased) => {
          timeline.push(`delete_events_resolved_${erased}`);
          return erased;
        });

        // Yield across microtasks & macrotasks while `deleteEvents([E1])` is waiting on the barrier!
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 15));

        // Nested `withVerificationBarrier` and inner `verifySourceEvents` MUST NOT deadlock and MUST still see `E1` alive!
        const stillAliveNested = await ledger.withVerificationBarrier(() => ledger.verifySourceEvents([e1, e2]));
        expect(stillAliveNested).toBe(true);

        return fx.hub.harness.commit(async (tx) => {
          timeline.push("memory_commit_enter");
          const aliveAtCommit = await ledger.verifySourceEvents([e1, e2]);
          expect(aliveAtCommit).toBe(true);
          const wc = await tx.doc(WorkContinuityDoc);
          await createGoalInTx(tx, {
            id: "goal-r10-barrier",
            topicId: "root",
            conversationId: 1,
            userWords: "验证账本删除与持久化提交串行化",
            assistantDistillation: "验证无删除竞争窗口",
            stopCondition: "单测通过",
            deliveryTarget: "root",
            now: baseNow + 100,
          });
          expect(wc.goals["goal-r10-barrier"]).toBeDefined();
          timeline.push("goal_accepted_committed");
          return "accepted" as const;
        }, BG);
      });

      expect(commitOutcome).toBe("accepted");
      expect(await concurrentDeletePromise).toBe(1);
      // SQLite write (`sqlite_on_write`) strictly occurred AFTER `goal_accepted_committed`!
      expect(timeline).toEqual([
        "batch4_verified_true",
        "memory_commit_enter",
        "goal_accepted_committed",
        "sqlite_on_write",
        "delete_events_resolved_1",
      ]);
      expect(await ledger.verifySourceEvents([e1, e2])).toBe(false);

      // Case B: `deleteEvents([E2])` starts FIRST -> `withVerificationBarrier` MUST wait until `E2` is deleted in SQLite so `verifySourceEvents` sees `false`!
      ledger.setOnWrite(undefined);
      const orderB: string[] = [];
      ledger.setOnWrite(() => { orderB.push("sqlite_deleted_e2"); });
      const delFirst = ledger.deleteEvents([e2]);
      const barrierAfterDelete = await ledger.withVerificationBarrier(async () => {
        orderB.push("barrier_entered");
        return ledger.verifySourceEvents([e2]);
      });
      expect(await delFirst).toBe(1);
      expect(barrierAfterDelete).toBe(false);
      expect(orderB).toEqual(["sqlite_deleted_e2", "barrier_entered"]);

      // Case C: `pruneExpiredBodies` and message-recall `ingestBatch` (`deleted: true`) also respect `withVerificationBarrier`!
      ledger.setOnWrite(undefined);
      const orderC: string[] = [];
      ledger.setOnWrite(() => { orderC.push("sqlite_mutated"); });
      let pruneP: Promise<number> | undefined;
      let recallP: Promise<unknown> | undefined;
      await ledger.withVerificationBarrier(async () => {
        expect(await ledger.verifySourceEvents([e3, e4])).toBe(true);
        pruneP = ledger.pruneExpiredBodies(baseNow + 1_000);
        recallP = ledger.ingestBatch("env-local", {
          batchId: "batch-r10-recall",
          driverId: "lark-cli",
          streamId: "lark:ops",
          sourceEpoch: "ep-1",
          events: [{
            nativeEventId: "msg-r10-4",
            eventVersion: "v2-del",
            appId: "lark:ops",
            appLabel: "飞书",
            title: "",
            body: "",
            messageMeta: { deleted: true },
            occurredAt: baseNow + 40,
          }],
        }, (s) => s, baseNow + 50);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(await ledger.verifySourceEvents([e3, e4])).toBe(true);
        orderC.push("commit_finished");
      });
      await Promise.all([pruneP, recallP]);
      expect(orderC[0]).toBe("commit_finished");
      expect(await ledger.verifySourceEvents([e3])).toBe(false);
      expect(await ledger.verifySourceEvents([e4])).toBe(false);
    });

    it("R10 Astra P2-01: inspectBackstageWakePolicy returns restrictiveBlock: true when active+localOnly has running=false, in shadow+localOnly, or when baseUrl/grant is drifted/declined/ungranted", async () => {
      const localSrv = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-omlx" }] }));
          return;
        }
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"outcome":"silent_decided"}' } }] }));
        });
      });
      await new Promise<void>((resolve) => localSrv.listen(0, "127.0.0.1", () => resolve()));
      registerCleanup(() => new Promise<void>((resolve) => localSrv.close(() => resolve())));
      const localPort = (localSrv.address() as { port: number }).port;

      const fx = await createHubFixture({
        provider: "kulo-gateway",
        modelId: "paid-main-brain",
        scripted: { provider: "kulo-gateway", models: [{ id: "paid-main-brain", maxTokens: 8_192 }] },
      });
      const host = makeReviewHost(fx, { defaultProviderId: "kulo-gateway" });

      await fx.hub.harness.commit(async (tx) => {
        const s = await tx.doc(KuloSettingsDoc);
        s.model.defaultProvider = "kulo-gateway";
        s.model.defaultModel = "paid-main-brain";
        s.model.baseUrl = "https://api.vendor-a.example/v1";
        s.model.gatewayModels = [{ id: "paid-main-brain", name: "Paid Main Brain" }];
        const asst = await tx.doc(AssistantDoc);
        asst.enabled = true;
        asst.backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-omlx", port: localPort, revision: 1 };
      }, BG);
      await fx.hub.ambientModel.start();

      // 1) Pure unrestricted shadow (`mode = "shadow"`, `localOnly = false`) -> `restrictiveBlock: false`
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "shadow",
        localOnly: false,
        authorized: false,
        restrictiveBlock: false,
        errorCode: "backstage_shadow_mode",
      });

      // 2) `shadow + localOnly = true` -> `restrictiveBlock: true` (paid Main-Brain auto-turns forbidden even in shadow!)
      await fx.hub.harness.commit((tx) => setBackstageLocalOnlyInTx(tx, true), BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "shadow",
        localOnly: true,
        authorized: false,
        restrictiveBlock: true,
      });

      // 3) `active + localOnly = true` while local oMLX is running -> `authorized: true`, `route: "local_ambient"`, `restrictiveBlock: true`
      await fx.hub.harness.commit((tx) => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "active",
        localOnly: true,
        authorized: true,
        restrictiveBlock: true,
        route: "local_ambient",
      });

      // 4) Local ambient model transitions to `running = false` under `active + localOnly = true` -> `authorized: false`, `restrictiveBlock: true`, `errorCode: "backstage_local_only_unavailable"`!
      const statusSpy = vi.spyOn(fx.hub.ambientModel, "status").mockResolvedValue({
        mode: "local-managed",
        engine: "omlx",
        modelId: "qwen3-omlx",
        running: false,
        revision: 1,
      });
      expect((await fx.hub.ambientModel.status()).running).toBe(false);
      const stoppedLocalPolicy = await inspectBackstageWakePolicy(host);
      expect(stoppedLocalPolicy).toMatchObject({
        mode: "active",
        localOnly: true,
        authorized: false,
        restrictiveBlock: true,
        errorCode: "backstage_local_only_unavailable",
        reason: "backstage_local_only_unavailable",
      });
      expect(await inspectBackstageWakeRestriction(host)).toEqual(stoppedLocalPolicy);
      statusSpy.mockRestore();

      // 5) `active + localOnly = false`: ungranted -> `restrictiveBlock: true`; granted -> `restrictiveBlock: false`; `baseUrl` drifted -> `restrictiveBlock: true` (`backstage_direct_binding_drifted`); declined -> `restrictiveBlock: true` (`backstage_model_declined`)!
      await fx.hub.harness.commit(async (tx) => {
        await setBackstageLocalOnlyInTx(tx, false);
        (await tx.doc(AssistantDoc)).backgroundModel = { mode: "off", revision: 2 };
      }, BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "active",
        localOnly: false,
        authorized: false,
        restrictiveBlock: true,
        errorCode: "backstage_model_ungranted",
      });

      await fx.hub.harness.commit((tx) => grantBackstageDirectApiInTx(tx, { consent: "granted", defaultProviderId: "kulo-gateway" }), BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "active",
        localOnly: false,
        authorized: true,
        restrictiveBlock: false,
        route: "direct_main_brain",
      });

      await fx.hub.harness.commit(async (tx) => {
        (await tx.doc(KuloSettingsDoc)).model.baseUrl = "https://api.drifted-vendor.example/v1";
      }, BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "active",
        localOnly: false,
        authorized: false,
        restrictiveBlock: true,
        errorCode: "backstage_direct_binding_drifted",
        reason: "backstage_direct_binding_drifted",
      });

      await fx.hub.harness.commit((tx) => revokeBackstageDirectApiInTx(tx), BG);
      expect(await inspectBackstageWakePolicy(host)).toMatchObject({
        mode: "active",
        localOnly: false,
        authorized: false,
        restrictiveBlock: true,
        errorCode: "backstage_model_declined",
        reason: "backstage_model_declined",
      });
    });

    it("R10 Astra P2-03 (#3.2): project-topic review unions personal (projectId = null) forgottenTerms ('通知偏好蓝色海豚') across initial load, pre-wire gates, verdict parsing, and final commit", async () => {
      const seenSysPrompts: string[] = [];
      const seenPayloads: string[] = [];
      let nextDraft = "项目评审已更新，请今天确认。";
      let nextWhyDelivery = "项目一次性规则触发";
      let beforeCommitHook: (() => Promise<void>) | undefined;

      const fx = await createHubFixture({
        ambient: (ctx) => {
          seenSysPrompts.push(extractSystemText(ctx));
          const lastMsg = ctx.messages.at(-1);
          seenPayloads.push(typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? ""));
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: nextDraft,
            whyEvidence: "项目文档已签批",
            whyDelivery: nextWhyDelivery,
          });
        },
      });
      await authorizeApiReviewFixture(fx);

      const createdConv = await fx.hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
      const projConvId = Number(createdConv.id);
      const pref0 = await fx.hub.identityFiles.read("proactive-preferences.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveProactivePreferences({
        expected: pref0.version,
        summary: "seed personal preference",
        content: "# 主动提醒偏好\n- 汇报保持简明扼要\n- 紧急提醒使用通知偏好蓝色海豚暗号\n",
      });

      const clockNow = Date.parse("2026-12-30T14:00:00Z");
      await fx.hub.harness.commit(async (tx) => {
        const [st, p] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(PersonalityDoc)]);
        st.topics["topic-proj-dolphin"] = {
          id: "topic-proj-dolphin",
          conversationId: projConvId,
          projectId: "proj-dolphin",
          title: "海豚专项工程",
          createdAt: clockNow,
          updatedAt: clockNow,
        };
        st.conversationToTopic[String(projConvId)] = "topic-proj-dolphin";
        p.forgottenTerms = [];
        p.forgottenPreferences = [
          { term: "通知偏好蓝色海豚", normalized: "通知偏好蓝色海豚", projectId: null, addedAt: clockNow },
          { term: "仅限海豚项目机密", normalized: "仅限海豚项目机密", projectId: "proj-dolphin", addedAt: clockNow },
          { term: "其他项目独立偏好", normalized: "其他项目独立偏好", projectId: "proj-unrelated", addedAt: clockNow },
        ];
        p.revision++;
      }, BG);

      // 1) `collectScopedForgottenTerms` for non-null `projectId` MUST union personal `projectId: null` + matching `proj-dolphin`, while excluding `proj-unrelated`!
      const pSnap = await fx.hub.harness.snapshot(PersonalityDoc, BG);
      const scopedTerms = collectScopedForgottenTerms(pSnap, "proj-dolphin").map((t) => t.term);
      expect(scopedTerms).toContain("通知偏好蓝色海豚");
      expect(scopedTerms).toContain("仅限海豚项目机密");
      expect(scopedTerms).not.toContain("其他项目独立偏好");

      let checkSeq = 0;
      const host = makeReviewHost(fx, {
        now: () => clockNow,
        timezone: () => "UTC",
        isConnectorEnabled: async () => {
          checkSeq++;
          if (beforeCommitHook) {
            const fn = beforeCommitHook;
            beforeCommitHook = undefined;
            await fn();
          }
          return true;
        },
      });

      // 2a) Project topic review (even when `input.projectId` is omitted and resolved from `topic-proj-dolphin`!) immediately cancels with 0 LLM calls when a primary event hits personal (`projectId = null`) `通知偏好蓝色海豚`!
      const eventHitCancelled = await runBackstageReview(host, {
        candidateKey: "r10-proj-dolphin-event-hit",
        topicId: "topic-proj-dolphin",
        conversationId: projConvId,
        sourceApp: "lark",
        track: "requested",
        requested: true,
        title: "专项进度更新（事件命中个人墓碑）",
        summary: "测试主事件命中 projectId=null 墓碑",
        events: [
          { id: "ev-d1", sourceApp: "lark", summary: "包含已删除个人偏好：通知偏好蓝色海豚" },
          { id: "ev-d2", sourceApp: "lark", summary: "法务合同终稿已归档" },
        ],
      });
      expect(eventHitCancelled).toMatchObject({
        outcome: "cancelled",
        outcomeReason: "forgotten_term_revoked",
        llmCalls: 0,
      });
      expect(seenSysPrompts).toHaveLength(0);

      // 2b) When primary event is clean, project topic review strips personal `通知偏好蓝色海豚` from `proactive-preferences.md` while keeping unrelated `其他项目独立偏好`!
      const cleanRes = await runBackstageReview(host, {
        candidateKey: "r10-proj-dolphin-clean",
        topicId: "topic-proj-dolphin",
        conversationId: projConvId,
        sourceApp: "lark",
        track: "requested",
        requested: true,
        title: "专项进度更新",
        summary: "包含其他项目独立偏好可正常可见",
        events: [{ id: "ev-d2", sourceApp: "lark", summary: "法务合同终稿已归档" }],
      });
      expect(cleanRes.outcome).toBe("publish_requested");
      expect(seenSysPrompts[0]).not.toContain("通知偏好蓝色海豚");
      expect(seenPayloads[0]).not.toContain("通知偏好蓝色海豚");
      expect(seenPayloads[0]).toContain("法务合同终稿已归档");
      expect(seenPayloads[0]).toContain("其他项目独立偏好");

      // 3) Model outputting personal forgotten term `通知偏好蓝色海豚` in project-topic `draftText` (single-line OR multi-line!) or `whyDelivery` MUST fail with `forgotten_term_violation`!
      nextDraft = "第一行正常提醒。\n第二行携带已删除个人偏好：通知偏好蓝色海豚。";
      const multiLineDraftBlocked = await runBackstageReview(host, {
        candidateKey: "r10-proj-dolphin-draft-hit",
        topicId: "topic-proj-dolphin",
        projectId: "proj-dolphin",
        conversationId: projConvId,
        sourceApp: "lark",
        track: "requested",
        requested: true,
        title: "专项进度更新 2",
        summary: "测试多行草稿命中个人遗忘词",
      });
      expect(multiLineDraftBlocked).toMatchObject({
        outcome: "failed",
        outcomeReason: "forgotten_term_violation",
      });
      expect(multiLineDraftBlocked.draftText).toBeUndefined();

      nextDraft = "干净草稿正文";
      nextWhyDelivery = "依据用户通知偏好蓝色海豚发送";
      const whyDeliveryBlocked = await runBackstageReview(host, {
        candidateKey: "r10-proj-dolphin-why-hit",
        topicId: "topic-proj-dolphin",
        projectId: "proj-dolphin",
        conversationId: projConvId,
        sourceApp: "lark",
        track: "unrequested",
        title: "专项进度更新 3",
        summary: "测试理由字段命中个人遗忘词",
      });
      expect(whyDeliveryBlocked).toMatchObject({
        outcome: "failed",
        outcomeReason: "forgotten_term_violation",
      });

      // 4) Personal (`projectId = null`) preference deleted mid-flight right before final commit tx -> intercepted in commit tx with 0 leaked draft!
      nextDraft = "提醒：按海豚海风暗语99节奏跟进。";
      nextWhyDelivery = "正常交付理由";
      let modelFinished = false;
      const fxMidFlight = await createHubFixture({
        ambient: () => {
          modelFinished = true;
          return JSON.stringify({
            outcome: "publish_requested",
            disposition: "deliver",
            draftText: nextDraft,
            whyEvidence: "证据充分",
            whyDelivery: nextWhyDelivery,
          });
        },
      });
      await authorizeApiReviewFixture(fxMidFlight);
      const midHost = makeReviewHost(fxMidFlight, {
        now: () => clockNow,
        timezone: () => "UTC",
        isConnectorEnabled: async () => {
          if (modelFinished) {
            modelFinished = false;
            await fxMidFlight.hub.harness.commit(async (tx) => {
              const p = await tx.doc(PersonalityDoc);
              p.forgottenPreferences = [
                ...(p.forgottenPreferences ?? []),
                { term: "海豚海风暗语99", normalized: "海豚海风暗语99", projectId: null, addedAt: clockNow + 10 },
              ];
              p.revision++;
            }, BG);
          }
          return true;
        },
      });
      const midFlightBlocked = await runBackstageReview(midHost, {
        candidateKey: "r10-proj-dolphin-midflight-commit",
        topicId: "root",
        projectId: "proj-dolphin",
        sourceApp: "lark",
        track: "requested",
        requested: true,
        title: "落稿后提交前删除个人偏好",
        summary: "项目作用域必须拦截新写入的 projectId=null 墓碑",
      });
      expect(midFlightBlocked).toMatchObject({
        outcome: "failed",
        outcomeReason: "forgotten_term_violation",
      });
      expect(midFlightBlocked.draftText).toBeUndefined();
      expect(checkSeq).toBeGreaterThan(0);

      // 5) parseBackstageVerdict enforces forgottenTerms across needs_evidence whyEvidence / whyDelivery / evidenceQuery
      const fTerms = [{ term: "secret-project", normalized: "secret-project", addedAt: 1 }];
      for (const payload of [
        { outcome: "needs_evidence", disposition: "record", whyEvidence: "需要核实 secret-project 进度", whyDelivery: "待查", evidenceQuery: { query: "status update" } },
        { outcome: "needs_evidence", disposition: "record", whyEvidence: "正常核实", whyDelivery: "包含 secret-project", evidenceQuery: { query: "status update" } },
        { outcome: "needs_evidence", disposition: "record", whyEvidence: "正常核实", whyDelivery: "正常裁决", evidenceQuery: { query: "secret-project latest update" } },
        { outcome: "needs_evidence", disposition: "record", whyEvidence: "正常核实", whyDelivery: "正常裁决", evidenceQuery: { query: "latest update", scope: "secret-project" } },
      ]) {
        expect(parseBackstageVerdict(JSON.stringify(payload), {
          allowEvidencePass: true, redact: (s) => s, forgottenTerms: fTerms,
        })).toEqual({ ok: false, outcome: "failed", reason: "forgotten_term_violation" });
      }
      expect(parseBackstageVerdict(JSON.stringify({
        outcome: "needs_evidence", disposition: "record", whyEvidence: "正常核实", whyDelivery: "正常裁决", evidenceQuery: { query: "clean update" },
      }), { allowEvidencePass: true, redact: (s) => s, forgottenTerms: fTerms })).toMatchObject({
        ok: true, outcome: "needs_evidence", query: { query: "clean update" },
      });

      // 6) snapshotObservedConnectorEpochs advances mixed-case Lark / LARK sources on global Lark disable
      const epochFx = await createHubFixture({ prefix: "kulo-lark-obs-case-", enableLocalEnv: false });
      await epochFx.hub.harness.commit(async (tx) => {
        const ad = await tx.doc(AssistantDoc);
        ad.lark = { enabled: true, selectedProfiles: ["work"] };
      }, BG);
      const snapBefore = snapshotObservedConnectorEpochs(epochFx.hub.harness, await epochFx.hub.harness.snapshot(AssistantDoc, BG));
      expect([snapBefore("lark:work"), snapBefore("Lark:work"), snapBefore("LARK")]).toEqual(["p0:o1", "p0:o1", "p0:o1"]);
      await epochFx.hub.harness.commit(async (tx) => {
        const ad = await tx.doc(AssistantDoc);
        ad.lark = { enabled: false, selectedProfiles: ["work"] };
      }, BG);
      const snapAfter = snapshotObservedConnectorEpochs(epochFx.hub.harness, await epochFx.hub.harness.snapshot(AssistantDoc, BG));
      expect([snapAfter("lark:work"), snapAfter("Lark:work"), snapAfter("LARK")]).toEqual(["p0:o2", "p0:o2", "p0:o2"]);
    });
  });
});
