import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  HUB_REMOTE_ENV_ID,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalClientConnection,
  type RolePreset,
} from "@kulo/protocol";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import {
  advanceMainBrainInstructionState, computeMainBrainRolesHash, planMainBrainTurnInstructions,
} from "../packages/hub/src/main-brain-delta-sync.js";
import {
  buildMainBrainEnvironmentView, buildMainBrainRolesDelta, buildMainBrainSessionSeed,
  buildMainBrainStaticPrompt,
} from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createScriptedModels, textTurn } from "./helpers/hub-harness.js";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await Promise.resolve(fn()).catch(() => {});
});

describe("Main Brain role awareness, online status & rolesHash mid-session delta sync", () => {
  it("Turn 1 seed includes redacted single-line truncated whenToUse, prioritizes online roles, marks offline roles, treats hub as online, and supports 12 agents", () => {
    const envs = [
      makeEnvDescriptor({ id: "local", name: "Mac Studio", kind: "local", online: true, rootDir: "/srv" }),
      makeEnvDescriptor({ id: "mac-off", name: "MacBook Offline", kind: "reverse-ws", online: false, rootDir: "/Users/dev" }),
    ];
    const roles: Record<string, RolePreset> = {
      offlineFirst: makeRolePreset({
        id: "offline_first", label: "Offline Specialist",
        whenToUse: "Handles remote mac tasks\nwith secret sk-rolesecret1234567890abcdef and extra verbose trailing details beyond eighty characters limit",
        enabled: true, readOnly: false,
        external: { kind: "codex", envId: "mac-off", verifiedAt: 1 },
      }),
      hubCloud: makeRolePreset({
        id: "cloud_research", label: "Cloud Researcher",
        whenToUse: "Deep web research via hub remote cloud binding.",
        enabled: true, readOnly: true,
        external: { kind: "gemini-deep-research", envId: HUB_REMOTE_ENV_ID, verifiedAt: 1 },
      }),
      localScout: makeRolePreset({
        id: "scout", label: "侦察员",
        whenToUse: "快速检索代码、追踪调用链与联网核实一手资料。",
        enabled: true, readOnly: true, modelId: "gpt-5.4", thinkingLevel: "low",
        external: { kind: "codex", envId: "local", verifiedAt: 1 },
      }),
      missingNode: makeRolePreset({
        id: "missing_env_role", label: "Missing Node Worker",
        whenToUse: "Runs on disconnected node",
        enabled: true,
        external: { kind: "claude-code", envId: "never-seen-env", verifiedAt: 1 },
      }),
    };
    const externalClients: Record<string, ExternalClientConnection> = {
      "claude-code:mac-off": { id: "claude-code:mac-off", kind: "claude-code", envId: "mac-off", models: [], updatedAt: 1, verifiedAt: 1 },
      "antigravity:local": { id: "antigravity:local", kind: "antigravity", envId: "local", models: [], updatedAt: 1, verifiedAt: 1 },
      "perplexity:hub": { id: "perplexity:hub", kind: "perplexity", envId: HUB_REMOTE_ENV_ID, models: [], updatedAt: 1, verifiedAt: 1 },
    };

    const seedEn = buildMainBrainSessionSeed({ language: "en", envs, localEnvId: "local", roles, externalClients });
    // Online roles (hub + local) appear BEFORE offline roles (mac-off + missing-env)
    const idxCloud = seedEn.indexOf("id=cloud_research");
    const idxScout = seedEn.indexOf("id=scout");
    const idxOff = seedEn.indexOf("id=offline_first");
    const idxMissing = seedEn.indexOf("id=missing_env_role");
    expect(idxCloud).toBeGreaterThan(-1);
    expect(idxScout).toBeGreaterThan(idxCloud);
    expect(idxOff).toBeGreaterThan(idxScout);
    expect(idxMissing).toBeGreaterThan(idxOff);

    // Concise, redacted, single-line, <=80-char truncated whenToUse; offline tagged clearly
    expect(seedEn).toContain("Cloud Researcher (id=cloud_research, gemini-deep-research@hub, read-only): Deep web research via hub remote cloud binding.");
    expect(seedEn).toContain("Scout (id=scout, codex@local, model=gpt-5.4 [low], read-only): Fast codebase reconnaissance, call-chain tracing, and primary-source web verifi…");
    expect(seedEn).toContain("Offline Specialist (id=offline_first, codex@mac-off, offline): Handles remote mac tasks with secret [已隐藏] and extra verbose trailing details b…");
    expect(seedEn).toContain("Missing Node Worker (id=missing_env_role, claude-code@never-seen-env, offline): Runs on disconnected node");
    expect(seedEn).not.toContain("sk-rolesecret1234567890abcdef");
    expect(seedEn).not.toContain("beyond eighty characters");
    expect(seedEn).not.toContain("侦察");

    // Extra clients also sort online before offline and tag offline clients
    const idxExtraLocal = seedEn.indexOf("id=antigravity:local");
    const idxExtraHub = seedEn.indexOf("id=perplexity:hub");
    const idxExtraOff = seedEn.indexOf("id=claude-code:mac-off, claude-code@mac-off, offline");
    expect(idxExtraLocal).toBeGreaterThan(-1);
    expect(idxExtraHub).toBeGreaterThan(idxExtraLocal);
    expect(idxExtraOff).toBeGreaterThan(idxExtraHub);

    // Chinese localization tags offline roles with 离线
    const seedZh = buildMainBrainSessionSeed({ language: "zh-CN", envs, localEnvId: "local", roles, externalClients });
    expect(seedZh).toContain("侦察员 (id=scout, codex@local, model=gpt-5.4 [low], 只读)：快速检索代码、追踪调用链与联网核实一手资料。");
    expect(seedZh).toContain("Offline Specialist (id=offline_first, codex@mac-off, 离线)：");
    expect(seedZh).toContain("claude-code@mac-off, 离线");

    // MAX_SEED_AGENTS raised to 12: 12 roles all appear without truncation; 14 roles cap at 12 and report total
    const twelveRoles = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
      `role_${i + 1}`,
      makeRolePreset({
        id: `role_${i + 1}`, label: `Role ${i + 1}`, whenToUse: `Job ${i + 1}`,
        enabled: true, external: { kind: "codex", envId: "local", verifiedAt: 1 },
      }),
    ]));
    const seed12 = buildMainBrainSessionSeed({ language: "en", envs, roles: twelveRoles });
    expect(seed12).toContain("- Agents:\n");
    expect(seed12).toContain("id=role_12");
    expect(seed12).not.toContain("- Agents (");

    const fourteenRoles = {
      ...twelveRoles,
      role_13: makeRolePreset({ id: "role_13", label: "Role 13", whenToUse: "Job 13", enabled: true, external: { kind: "codex", envId: "local", verifiedAt: 1 } }),
      role_14: makeRolePreset({ id: "role_14", label: "Role 14", whenToUse: "Job 14", enabled: true, external: { kind: "codex", envId: "local", verifiedAt: 1 } }),
    };
    const seed14 = buildMainBrainSessionSeed({ language: "en", envs, roles: fourteenRoles });
    expect(seed14).toContain("- Agents (14 total):\n");
    expect(seed14).toContain("id=role_12");
    expect(seed14).not.toContain("id=role_13");
  });

  it("buildMainBrainEnvironmentView reports online boolean consistently on both agents and externalClients", () => {
    const envs = [
      makeEnvDescriptor({ id: "local", name: "Mac", kind: "local", online: true, rootDir: "/tmp" }),
      makeEnvDescriptor({ id: "mac-off", name: "MacOff", kind: "reverse-ws", online: false, rootDir: "/tmp" }),
    ];
    const roles: Record<string, RolePreset> = {
      localCoder: makeRolePreset({ id: "coder", label: "Coder", whenToUse: "Code", enabled: true, external: { kind: "codex", envId: "local", verifiedAt: 1 } }),
      offChecker: makeRolePreset({ id: "checker", label: "Checker", whenToUse: "Review", enabled: true, readOnly: true, external: { kind: "claude-code", envId: "mac-off", verifiedAt: 1 } }),
      hubCloud: makeRolePreset({ id: "cloud", label: "Cloud", whenToUse: "Research", enabled: true, external: { kind: "gemini-deep-research", envId: HUB_REMOTE_ENV_ID, verifiedAt: 1 } }),
      ghost: makeRolePreset({ id: "ghost", label: "Ghost", whenToUse: "Gone", enabled: true, external: { kind: "opencode", envId: "unknown-env", verifiedAt: 1 } }),
    };
    const externalClients: Record<string, ExternalClientConnection> = {
      "codex:local": { id: "codex:local", kind: "codex", envId: "local", models: [], updatedAt: 1, verifiedAt: 1 },
      "claude-code:mac-off": { id: "claude-code:mac-off", kind: "claude-code", envId: "mac-off", models: [], updatedAt: 1, verifiedAt: 1 },
      "perplexity:hub": { id: "perplexity:hub", kind: "perplexity", envId: HUB_REMOTE_ENV_ID, models: [], updatedAt: 1, verifiedAt: 1 },
    };

    const view = buildMainBrainEnvironmentView({ language: "en", envs, localEnvId: "local", roles, externalClients });
    const agents = view.agents as Array<{ id: string; online: boolean }>;
    const clients = view.externalClients as Array<{ id: string; online: boolean }>;

    expect(agents.map((a) => ({ id: a.id, online: a.online }))).toEqual([
      { id: "coder", online: true },
      { id: "checker", online: false },
      { id: "cloud", online: true },
      { id: "ghost", online: false },
    ]);
    expect(clients.map((c) => ({ id: c.id, online: c.online }))).toEqual([
      { id: "codex:local", online: true },
      { id: "claude-code:mac-off", online: false },
      { id: "perplexity:hub", online: true },
    ]);
  });

  it("buildMainBrainStaticPrompt reinforces star orchestration & task_kind auto-routing while remaining cache-stable", () => {
    const enIso = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "antigravity", posture: "isolated_brain" });
    const zhIso = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "antigravity", posture: "isolated_brain" });
    const enFed = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os" });
    const zhFed = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os" });

    for (const p of [enIso, enFed]) {
      expect(p).toContain("scout/checker");
      expect(p).toContain("architect/coder/designer/writer");
      expect(p).toContain("task_kind");
    }
    for (const p of [zhIso, zhFed]) {
      expect(p).toContain("scout/checker");
      expect(p).toContain("architect/coder/designer/writer");
      expect(p).toContain("task_kind");
    }
    // Cache-stable regardless of roles / envs mutations
    expect(enIso).toBe(buildMainBrainStaticPrompt({
      agentName: "Kulo", language: "en", kind: "antigravity", posture: "isolated_brain",
      envs: [makeEnvDescriptor({ id: "local", name: "Mac", online: false, rootDir: "/tmp" })],
      roles: { c: makeRolePreset({ id: "c", label: "C", whenToUse: "changed", external: { kind: "codex", envId: "local", verifiedAt: 1 } }) },
    }));
  });

  it("computeMainBrainRolesHash & planMainBrainTurnInstructions detect role toggle, field edits, online transitions, and empty state", () => {
    const baseEnv = makeEnvDescriptor({ id: "local", name: "Mac", online: true, rootDir: "/tmp" });
    const baseRole = makeRolePreset({
      id: "coder", label: "Coder", whenToUse: "Write code", modelId: "gpt-5.4", thinkingLevel: "medium",
      readOnly: false, enabled: true, external: { kind: "codex", envId: "local", verifiedAt: 1 },
    });
    const baseCtx = { language: "en", envs: [baseEnv], roles: { coder: baseRole } };
    const hBase = computeMainBrainRolesHash(baseCtx);

    // Every meaningful change alters rolesHash
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, enabled: false } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, label: "Senior Coder" } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, modelId: "gpt-5.4-pro" } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, thinkingLevel: "high" } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, readOnly: true } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, roles: { coder: { ...baseRole, whenToUse: "Refactor and fix bugs" } } })).not.toBe(hBase);
    expect(computeMainBrainRolesHash({ ...baseCtx, envs: [{ ...baseEnv, online: false }] })).not.toBe(hBase);

    // Legacy state with undefined rolesHash does NOT trigger spurious delta on first resumed turn
    const turn1 = planMainBrainTurnInstructions({ promptCtx: baseCtx, reanchor: true });
    const legacyPrev = advanceMainBrainInstructionState({
      sameClient: true, reanchored: true,
      staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
    });
    expect(legacyPrev.rolesHash).toBeUndefined();
    const afterLegacy = planMainBrainTurnInstructions({
      promptCtx: { ...baseCtx, envs: [{ ...baseEnv, online: false }] }, reanchor: false, prev: legacyPrev,
    });
    expect(afterLegacy.contextDelta).toBeUndefined();

    // Once rolesHash is persisted, subsequent change triggers exact buildMainBrainRolesDelta
    const withRolesHash = advanceMainBrainInstructionState({
      prev: legacyPrev, sameClient: true, reanchored: false,
      staticHash: turn1.staticHash, bindingHash: turn1.bindingHash, identityHash: turn1.identityHash,
      rolesHash: hBase,
    });
    expect(withRolesHash.rolesHash).toBe(hBase);
    const offlineCtx = { ...baseCtx, envs: [{ ...baseEnv, online: false }] };
    const deltaPlan = planMainBrainTurnInstructions({ promptCtx: offlineCtx, reanchor: false, prev: withRolesHash });
    expect(deltaPlan.contextDelta).toBe(buildMainBrainRolesDelta(offlineCtx));
    expect(deltaPlan.contextDelta).toContain("# Agents Updated");
    expect(deltaPlan.contextDelta).toContain("offline");
  });

  it("MainBrainAcpRunner delivers mid-session rolesHash deltas on toggle, edit, online/offline change, and empty roster without resetting native session", async () => {
    const registry = createRegistry();
    registry.install(defineExtension({
      name: "mb-roles-delta-test",
      docs: [MainBrainStateDoc],
      entries: [KuloUserEntry],
    }));
    const scripted = createScriptedModels("test-api", "test-model", [() => textTurn("unused")]);
    const harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry }, BG);
    cleanups.push(() => harness.close(BG));
    const conv = await harness.root(BG, { agent: { model: { provider: "test-api", modelId: "test-model" } } });
    const cid = Number(conv.id);

    let remoteOnline = true;
    let language: "en" | "zh-CN" = "en";
    const envs = () => [
      makeEnvDescriptor({ id: "local", name: "MacStudio", kind: "local", online: true, rootDir: "/tmp" }),
      makeEnvDescriptor({ id: "mac-remote", name: "MacBook", kind: "reverse-ws", online: remoteOnline, rootDir: "/tmp/rem" }),
    ];
    let roles: Record<string, RolePreset> = {
      coder: makeRolePreset({
        id: "coder", label: "Coder", whenToUse: "Build features and run tests", modelId: "gpt-5.4",
        enabled: true, readOnly: false, external: { kind: "codex", envId: "local", verifiedAt: 1 },
      }),
      scout: makeRolePreset({
        id: "scout", label: "Scout", whenToUse: "Read-only repo recon", enabled: false, readOnly: true,
        external: { kind: "claude-code", envId: "mac-remote", verifiedAt: 1 },
      }),
    };
    const agyClient: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local",
      models: [{ id: "gemini-4-neon", name: "Neon" }], updatedAt: 1,
    };
    const extraOpenCode: ExternalClientConnection = {
      id: "opencode:local", kind: "opencode", envId: "local",
      models: [], updatedAt: 1, verifiedAt: 1,
    };
    let externalClients: Record<string, ExternalClientConnection> = {
      [agyClient.id]: agyClient,
      [extraOpenCode.id]: extraOpenCode,
    };

    const seenRuns: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    const runner = new MainBrainAcpRunner({
      harness,
      pollIntervalMs: 5,
      envManager: {
        localEnvId: "local",
        getEnvDescriptor: (id) => envs().find((e) => e.id === id),
        listEnvs: () => envs(),
        requestExternalAgent: async (_envId, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          if (req.operation === "run") {
            seenRuns.push(req);
            return {
              type: "run",
              run: {
                id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: "antigravity",
                sessionId: req.sessionId ?? "agy-sess-1", state: "completed",
                text: `reply-${seenRuns.length}`, events: [], nextSequence: 1, permissions: [],
              },
            };
          }
          throw new Error(`Unexpected op: ${req.operation}`);
        },
      },
      getSettings: () => ({
        model: { mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" } },
        presentation: { agentName: "Kulo", language },
        roles,
        externalClients,
      }),
      onLiveChange: () => {},
    });
    cleanups.push(() => runner.close());

    const runTurn = async (text: string) => {
      const before = seenRuns.length;
      await runner.enqueueTurn({ topicId: "root", conversationId: cid, promptText: text }).done;
      expect(seenRuns.length, `turn "${text}" did not execute`).toBe(before + 1);
      return seenRuns.at(-1)!;
    };

    // Turn 1: initial bootstrap includes Turn 1 sessionSeed with coder's whenToUse, persists rolesHash
    const t1 = await runTurn("hello 1");
    expect(t1.sessionId).toBeUndefined();
    expect(t1.mainBrain?.reanchorInstructions).toBe(true);
    expect(t1.mainBrain?.sessionSeed).toContain("Coder (id=coder, codex@local, model=gpt-5.4): Build features and run tests");
    expect(t1.mainBrain?.sessionSeed).not.toContain("id=scout");
    expect(t1.mainBrain?.contextDelta).toBeUndefined();
    const stateAfterT1 = (await harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(cid)]?.instructionState;
    expect(stateAfterT1?.rolesHash).toMatch(/^[a-f0-9]{16}$/);

    // Turn 2: steady turn emits no seed and no delta, reuses native session
    const t2 = await runTurn("hello 2");
    expect(t2.sessionId).toBe("agy-sess-1");
    expect(t2.mainBrain?.reanchorInstructions).toBe(false);
    expect(t2.mainBrain?.sessionSeed).toBeUndefined();
    expect(t2.mainBrain?.contextDelta).toBeUndefined();

    // Turn 3: enable scout mid-session -> triggers Plane 3 # Agents Updated delta without resetting session
    roles = { ...roles, scout: { ...roles.scout!, enabled: true } };
    const t3 = await runTurn("hello 3");
    expect(t3.sessionId).toBe("agy-sess-1");
    expect(t3.mainBrain?.reanchorInstructions).toBe(false);
    expect(t3.mainBrain?.contextDelta).toContain("# Agents Updated");
    expect(t3.mainBrain?.contextDelta).toContain("Scout (id=scout, claude-code@mac-remote, read-only): Read-only repo recon");
    const stateAfterT3 = (await harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(cid)]?.instructionState;
    expect(stateAfterT3?.rolesHash).not.toBe(stateAfterT1?.rolesHash);

    // Turn 4: edit coder's whenToUse & modelId mid-session -> triggers delta without resetting session
    roles = { ...roles, coder: { ...roles.coder!, modelId: "gpt-5.4-pro", whenToUse: "Architecture & heavy refactors" } };
    const t4 = await runTurn("hello 4");
    expect(t4.sessionId).toBe("agy-sess-1");
    expect(t4.mainBrain?.reanchorInstructions).toBe(false);
    expect(t4.mainBrain?.contextDelta).toContain("# Agents Updated");
    expect(t4.mainBrain?.contextDelta).toContain("model=gpt-5.4-pro");
    expect(t4.mainBrain?.contextDelta).toContain("Architecture & heavy refactors");

    // Turn 5: mac-remote goes offline -> triggers delta tagging scout as offline & placing it after online coder
    remoteOnline = false;
    const t5 = await runTurn("hello 5");
    expect(t5.sessionId).toBe("agy-sess-1");
    expect(t5.mainBrain?.reanchorInstructions).toBe(false);
    expect(t5.mainBrain?.contextDelta).toContain("Scout (id=scout, claude-code@mac-remote, read-only, offline)");
    expect(t5.mainBrain!.contextDelta!.indexOf("id=coder")).toBeLessThan(t5.mainBrain!.contextDelta!.indexOf("id=scout"));

    // Turn 6: steady after offline -> 0 contextDelta bytes
    const t6 = await runTurn("hello 6");
    expect(t6.sessionId).toBe("agy-sess-1");
    expect(t6.mainBrain?.contextDelta).toBeUndefined();

    // Turn 7: mac-remote comes back online -> triggers delta removing offline tag
    remoteOnline = true;
    const t7 = await runTurn("hello 7");
    expect(t7.sessionId).toBe("agy-sess-1");
    expect(t7.mainBrain?.contextDelta).toContain("Scout (id=scout, claude-code@mac-remote, read-only)");
    expect(t7.mainBrain?.contextDelta).not.toContain("offline");

    // Turn 8: disable all roles while an extra verified client remains -> delta removes roles and lists remaining extra client
    roles = {
      coder: { ...roles.coder!, enabled: false },
      scout: { ...roles.scout!, enabled: false },
    };
    const t8 = await runTurn("hello 8");
    expect(t8.sessionId).toBe("agy-sess-1");
    expect(t8.mainBrain?.contextDelta).toContain("# Agents Updated");
    expect(t8.mainBrain?.contextDelta).not.toContain("id=coder");
    expect(t8.mainBrain?.contextDelta).not.toContain("id=scout");
    expect(t8.mainBrain?.contextDelta).toContain("Extra clients (agent=<id>): OpenCode(id=opencode:local, opencode@local)");

    // Turn 9: no verified roles and no verified extra clients -> delta emits (none) without resetting session
    externalClients = { [agyClient.id]: agyClient };
    const t9 = await runTurn("hello 9");
    expect(t9.sessionId).toBe("agy-sess-1");
    expect(t9.mainBrain?.reanchorInstructions).toBe(false);
    expect(t9.mainBrain?.contextDelta).toBe("# Agents Updated\n(none)");

    // Turn 10: steady after empty -> 0 contextDelta bytes again
    const t10 = await runTurn("hello 10");
    expect(t10.sessionId).toBe("agy-sess-1");
    expect(t10.mainBrain?.contextDelta).toBeUndefined();
  });
});
