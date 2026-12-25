import fs from "node:fs";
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
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import {
  BackstageBudgetDoc, BACKSTAGE_THINKING_HEADROOM_TOKENS, DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP,
  evaluateWakeViaBackstageReview, formatBackstageDayKey, grantBackstageSubscriptionInTx,
  runBackstageReview, type BackstageReviewHost,
} from "../packages/hub/src/backstage-review.js";
import { installedGrantKey } from "../packages/hub/src/installed-model.js";
import { PersonalityDoc } from "../packages/hub/src/personality.js";
import { admitProactiveDeliveryInTx, ProactiveDeliveryDoc } from "../packages/hub/src/proactive-delivery.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { createGoalInTx, recordWorkCommitmentInTx } from "../packages/hub/src/work-continuity.js";
import { WorkContinuityDoc } from "../packages/hub/src/work-continuity-doc.js";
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

        // 1) Without explicit consent -> immediately blocked with 0 LLM calls (daily quota alone never authorizes!)
        const noConsent = await runBackstageReview(host, {
          candidateKey: `sub-no-consent-${client.kind}`,
          title: "迁移报告更新",
          summary: "v3 已出",
        });
        expect(noConsent.outcome).toBe("blocked");
        expect(noConsent.errorCode).toBe("backstage_subscription_consent_required");
        expect(noConsent.llmCalls).toBe(0);

        // 2) Grant explicit consent + pin bindingKey -> succeeds via purpose: "backstage_review"
        const grant = await fx.hub.harness.commit((tx) => grantBackstageSubscriptionInTx(tx, { consent: "granted" }), BG);
        expect(grant.consent).toBe("granted");
        expect(grant.bindingKey).toBeTruthy();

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

        // Reset grant to declined before next provider iteration so next provider tests consent_required cleanly
        await fx.hub.harness.commit((tx) => grantBackstageSubscriptionInTx(tx, { consent: "declined" }), BG);
      }
    });
  });

  describe("3. Three-track budget, <=4/day unrequested cap, zero-delta 0-call & foreground preemption", () => {
    it("enforces zero-delta 0-call, <=4/day unrequested cap, independent requested track, and foreground preemption", async () => {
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

      // 2) Spontaneous unrequested daily cap <= 4 (4 succeed, unchanged fingerprint skips with 0 calls, 5th distinct is blocked)
      expect(DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP).toBe(4);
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

      // 5th distinct unrequested call on same day -> blocked by daily cap!
      const fifth = await runBackstageReview(host, {
        candidateKey: "cand-unreq-5",
        track: "unrequested",
        title: "自发事件 5",
        summary: "增量内容 5",
      });
      expect(fifth.outcome).toBe("blocked");
      expect(fifth.outcomeReason).toBe("unrequested_daily_cap_reached");
      expect(fifth.llmCalls).toBe(0);
      expect(ambientCalls).toBe(4);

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
      expect(ambientCalls).toBe(5);

      const budgetSnap = (await fx.hub.harness.snapshot(BackstageBudgetDoc, BG))!;
      const dayKey = formatBackstageDayKey(fixedNow, "UTC");
      const bucket = budgetSnap.buckets[dayKey]!;
      expect(bucket.unrequestedCalls).toBe(4);
      expect(bucket.requestedCalls).toBe(1);
      expect(bucket.llmCalls).toBe(5);
      expect(bucket.zeroDeltaSkips).toBe(2);
      expect(bucket.meteredThinkingHeadroomTokens).toBe(5 * BACKSTAGE_THINKING_HEADROOM_TOKENS);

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
      expect(preempted.outcomeReason).toBe("foreground_preempted");
      expect(preempted.deliveryStatus).toBe("owed");
      expect(preempted.llmCalls).toBe(0);
    });
  });

  describe("4. Controlled max-1 Hub-authorized evidence fetch (needs_evidence) & loop breaker", () => {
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
    it("loads edited identity/relationship/proactive-preferences, filters forgottenTerms, skips unedited placeholders, and excludes privateHealth", async () => {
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

      // Write edited relationship.md (containing a forgotten term "ProjectPhantom" + valid habit)
      // Leave identity-agreement.md unedited (template) first, and write proactive-preferences.md
      const relRead = await fx.hub.identityFiles.read("relationship.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveRelationship({
        expected: relRead.version,
        summary: "test relationship",
        content: "# 协作默契\n- 沟通喜欢直奔重点，先给结论。\n- 曾参与 ProjectPhantom 旧秘密专项。\n",
      });
      const prefRead = await fx.hub.identityFiles.read("proactive-preferences.md", { language: "zh-CN" });
      await fx.hub.identityFiles.saveProactivePreferences({
        expected: prefRead.version,
        summary: "test prefs",
        content: "# 主动提醒偏好\n- 免打扰话题：「广告营销」\n- 晚上 23:00 - 07:00 安静时段勿扰\n",
      });

      // Add "ProjectPhantom" to forgottenTerms tombstone
      await fx.hub.harness.commit(async (tx) => {
        const p = await tx.doc(PersonalityDoc);
        p.forgottenTerms = [{ term: "ProjectPhantom", normalized: "projectphantom", addedAt: Date.now() }];
        p.revision++;
      }, BG);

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
      // Unedited identity-agreement.md template is skipped (0 boilerplate injection)
      expect(sys).not.toContain("## identity-agreement.md");
      // Edited relationship.md & proactive-preferences.md are injected, while forgottenTerm "ProjectPhantom" is stripped!
      expect(sys).toContain("## relationship.md");
      expect(sys).toContain("沟通喜欢直奔重点");
      expect(sys).not.toContain("ProjectPhantom");
      expect(sys).toContain("## proactive-preferences.md");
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
});
