import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { EXTERNAL_CHAT_KINDS, type MainBrainRunOptions } from "@kulo/protocol";
import { mainBrainStateDir, prepareMainBrainAcpLaunchConfig, renderMainBrainAgentMarkdown } from "../packages/env/src/main-brain-acp-host.js";
import { isExternalAgentRequest } from "../packages/env/src/external-agent-validation.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { workspacePrompt } from "../packages/hub/src/workspace-context.js";
import type { KuloDurableState } from "../packages/hub/src/state.js";
import { stubEnv, useTempDir } from "./helpers/temp-env.js";

function profile(memory = "", instructions = "", direct = true, enabled = true) {
  const member = { id: "one", name: "Neon", topicId: "private", instructions, memory };
  const topic = direct ? "private" : "group";
  const state = {
    workspaceAgents: {
      one: member,
      kulo: { id: "kulo", name: "Kulo", topicId: "root", instructions: "owner-role", memory: "owner-memory" },
      two: { id: "two", name: "Mica", topicId: "other", instructions: "other-role", memory: "other-memory" },
    },
    workspaceReplies: { 12: { author: member } },
    conversationToTopic: { 12: topic },
    topics: { [topic]: { id: topic, conversationId: 12, collaboration: direct
      ? { kind: "direct", members: ["one"] }
      : { kind: "topic", members: ["kulo", "one", "two"], note: "shared-note" } } },
  } as unknown as KuloDurableState;
  return workspacePrompt(state, 12, "Owner", "chat", enabled);
}

function member(memberId: string, conversationId: number, staticPrompt: string): MainBrainRunOptions {
  return { mode: "main_brain", memberId, conversationId, agentName: "member",
    posture: "isolated_brain", turnToken: "fixture", staticPrompt };
}

it.each(EXTERNAL_CHAT_KINDS)("keeps member identity, notes and native state separate with %s", kind => {
  const root = useTempDir("kulo-member"), homeDir = useTempDir("kulo-empty-home");
  stubEnv({ HERMES_HOME: undefined });
  const build = (p: ReturnType<typeof profile>) => buildMainBrainStaticPrompt({
    kind, posture: "isolated_brain", language: "zh", scoped: p.scoped, workspaceMemberId: p.author?.id,
    agentName: p.author?.name, userName: "Nickname", identityDocuments: p.docs, enabledMcpTools: ["kulo_memory"],
  });
  const blank = build(profile());
  expect(blank).toContain('你是独立成员 "Neon"');
  expect(blank).toContain("Nickname");
  expect(blank).not.toMatch(/大总管|私人助理|owner-|other-/);
  const direct = build(profile("own-memory", "own-role"));
  expect(direct).toContain("own-role");
  expect(direct).toContain("own-memory");
  expect(direct).not.toMatch(/other-|owner-|shared-note/);
  const group = build(profile("own-memory", "own-role", false));
  expect(group).toContain("own-role");
  expect(group).toContain("shared-note");
  expect(group).not.toMatch(/own-memory|other-|owner-/);

  const launch = (mb: MainBrainRunOptions) => prepareMainBrainAcpLaunchConfig({
    kind, homeDir, stateDir: mainBrainStateDir(root, kind, mb), posture: mb.posture,
    agentName: mb.agentName, hermesSoulMarkdown: mb.staticPrompt,
  });
  const a = launch(member("one", 12, direct));
  const b = launch(member("two", 12, "other-role"));
  const shared = launch(member("one", 21, group));
  const owner = launch({ ...member("one", 12, "owner-role"), memberId: undefined, agentName: "kulo-main" });
  const all = [a, b, shared, owner];
  expect(new Set(all.map(p => p.cwd)).size).toBe(4);
  expect(new Set(all.map(p => p.warmIsolationKey)).size).toBe(4);
  expect(launch(member("one", 12, direct)).warmIsolationKey).toBe(a.warmIsolationKey);
  if (kind === "antigravity") {
    expect(new Set(all.map(p => p.dirs.geminiDir)).size).toBe(4);
    for (const p of all) expect(fs.readFileSync(p.dirs.agentMdPath, "utf8")).not.toMatch(/大总管|personal assistant|own-role|own-memory/);
  }
  if (kind === "hermes") {
    const soul = (p: typeof a) => fs.readFileSync(path.join(p.warmEnv!.HERMES_HOME!, "SOUL.md"), "utf8").trim();
    expect([soul(a), soul(b), soul(shared), soul(owner)]).toEqual([direct, "other-role", group, "owner-role"]);
  }
  if (kind === "dsh") expect(new Set(all.map(p => p.warmEnv?.DSH_HOME)).size).toBe(4);
});

it("rotates private native sessions on role and note changes without using private notes as group input", () => {
  const before = profile("first", "role");
  expect(profile("first", "role").binding).toBe(before.binding);
  expect(profile("new", "role").binding).not.toBe(before.binding);
  expect(profile("first", "updated").binding).not.toBe(before.binding);
  expect(profile("first", "role", true, false).docs.map(d => d.text)).toEqual(["role"]);
  expect(profile("first", "role", false).binding).toBe(profile("new", "role", false).binding);
});

it("requires an isolated workspace and explicit member prompt at the Env boundary", () => {
  const mainBrain = member("one", 22, "You are Neon.");
  const request = { operation: "run", binding: { kind: "antigravity", envId: "local" }, cwd: useTempDir(),
    taskId: "fixture", requestId: "fixture", runEpoch: 1, timeoutMs: 5000, readOnly: true, allowSubagents: false, prompt: "hi", mainBrain };
  expect(isExternalAgentRequest(request)).toBe(true);
  for (const patch of [{ memberId: "../other" }, { staticPrompt: " " }, { posture: "federated_os" }]) {
    expect(isExternalAgentRequest({ ...request, mainBrain: { ...mainBrain, ...patch } })).toBe(false);
  }
  expect(isExternalAgentRequest({ ...request, readOnly: false })).toBe(false);
  expect(renderMainBrainAgentMarkdown("other")).not.toMatch(/Kulo|私人助理|大总管/);
});
