import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  KuloStateDoc,
  resolveHubConfig,
} from "../packages/hub/src/index.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts.js";
import { ensureDefaultRootTopic } from "../packages/hub/src/state.js";

const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});

describe("personality prompt context", () => {
  it("keeps the full previous transcript prefix and only appends changed relationship sections", async () => {
    const requests: TranscriptContext[] = [];
    const provider = fauxProvider({ provider: "openai", models: [{ id: "cache-model" }] });
    provider.setResponses(Array.from({ length: 5 }, () => (context: TranscriptContext) => {
      requests.push(JSON.parse(JSON.stringify(context)) as TranscriptContext);
      return fauxAssistantMessage([fauxText("已收到。")]);
    }));
    const models = createModels(); models.setProvider(provider.provider);
    let relationship = "用户偏好简短交流。";
    const extension = defineExtension({ name: "test-personality-prompt", sections: createOrchestratorSections({
      getIdentityDir: () => "/nonexistent-personality-test",
      getRoles: () => ({}), getEnvs: () => [], getMemoryConfig: () => resolveHubConfig({}).memory,
      getPersonalityContext: async () => ({ identityAgreement: "身份：Kulo；诚实、简洁。", relationship, recentWorkEnabled: false }),
    }) });
    const registry = createRegistry(); registry.install(extension);
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    close.push(() => harness.close(BACKGROUND_CONTEXT));
    const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: {
      model: { provider: "openai", modelId: "cache-model" }, extensions: [extension], thinkingLevel: "off",
    } });
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    }, BACKGROUND_CONTEXT);
    const send = async (content: string) => {
      await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT);
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    };
    await send("第一轮");
    await send("第二轮");
    relationship = "用户平时偏好简短交流，方案评审需要具体例子。";
    await send("第三轮");

    expect(requests).toHaveLength(3);
    for (let index = 1; index < requests.length; index++) {
      const previous = requests[index - 1]!.messages;
      expect(requests[index]!.messages.slice(0, previous.length)).toEqual(previous);
    }
    const systemSections = (request: TranscriptContext) => request.messages
      .filter((message) => message.role === "system").map((message) => message.sections ?? {});
    expect(systemSections(requests[0]!)).toHaveLength(1);
    expect(systemSections(requests[1]!)).toHaveLength(1);
    expect(systemSections(requests[2]!)).toHaveLength(2);
    expect(Object.keys(systemSections(requests[2]!)[1]!)).toEqual(["kulo_relationship"]);
    const rendered = JSON.stringify(requests[0]);
    expect(rendered).toContain("kulo_identity");
    expect(rendered).toContain("kulo_relationship");
    expect(rendered).not.toContain("kulo_recent_work");
  });

  it("keeps factory identity available without initialized files and guards private sections from Workers", async () => {
    const sections = createOrchestratorSections({
      getIdentityDir: () => "/nonexistent-personality-test", getRoles: () => ({}), getEnvs: () => [],
      getMemoryConfig: () => resolveHubConfig({}).memory,
    });
    const identity = sections.find((candidate) => candidate.key === "kulo_identity")!;
    const state = { conversationToTicket: { "99": "t1" }, conversationToSubagent: {}, conversationToTopic: {} };
    type RenderInput = Parameters<typeof identity.render>[0];
    const input = (conversationId: number) => ({
      conversationId, read: { snapshot: async () => state },
    }) as unknown as RenderInput;
    expect(await identity.render(input(78), BACKGROUND_CONTEXT)).toBeUndefined();
    for (const key of ["kulo_identity", "kulo_relationship"]) {
      expect(await sections.find((candidate) => candidate.key === key)!.render(input(99), BACKGROUND_CONTEXT)).toBeUndefined();
    }
    const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
    expect(await identity.render(input(Number(ROOT_CONVERSATION_ID)), BACKGROUND_CONTEXT)).toContain("persistent personal assistant");
  });

  it("injects only identity-agreement.md and relationship.md while ignoring unrelated files in the directory", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-prompt-identity-"));
    try {
      fs.writeFileSync(path.join(directory, "identity-agreement.md"), "用户认可的身份约定正文");
      fs.writeFileSync(path.join(directory, "relationship.md"), "用户的称呼偏好");
      fs.writeFileSync(path.join(directory, "extra.md"), "无关文档 SECRET_EXTRA");
      const sections = createOrchestratorSections({
        getIdentityDir: () => directory, getRoles: () => ({}), getEnvs: () => [],
        getMemoryConfig: () => resolveHubConfig({}).memory,
      });
      const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
      const input = { conversationId: ROOT_CONVERSATION_ID,
        read: { snapshot: async () => undefined },
      } as unknown as Parameters<(typeof sections)[number]["render"]>[0];
      const identity = await sections.find((item) => item.key === "kulo_identity")!.render(input, BACKGROUND_CONTEXT);
      const relationship = await sections.find((item) => item.key === "kulo_relationship")!.render(input, BACKGROUND_CONTEXT);
      expect(identity).toContain("用户认可的身份约定正文");
      expect(relationship).toContain("用户的称呼偏好");
      expect(`${identity}\n${relationship}`).not.toContain("SECRET_EXTRA");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
