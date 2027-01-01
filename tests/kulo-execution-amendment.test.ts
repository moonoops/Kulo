import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { currentAmendment } from "../packages/hub/src/execution-wait-guard.js";
import { toTicketCardView } from "../packages/hub/src/ticket-card-view.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { allUserText, collectContextTools, createHubFixture, reportTurn, sendAndWait, toolTurn } from "./helpers/hub-harness.js";

describe("changes to an isolated execution", () => {
  it("retires a pending assignment on the user's correction, including a late report", async () => {
    const gate = createGate();
    let target = "", stage = 0, correction = "";
    const {hub} = await createHubFixture({
      enableLocalEnv:true, config:{ roles:{},externalClients:{},executor:{maxConcurrentWorkers:1} },
      orchestrator:[toolTurn("kulo_dispatch",{command_id:"art",title:"画画"}),"正在制作。","已更新为白色。"],
      worker: async ctx => {
        if (!collectContextTools(ctx).has("kulo_work")) {
          await gate.promise;
          return reportTurn("以前是绿色。");
        }
        switch(stage++) {
          case 0: return toolTurn("kulo_work",{action:"delegate",member_id:target,goal:"画一只绿色鹈鹕"});
          case 1: return toolTurn("kulo_work",{action:"wait"});
          default: correction=allUserText(ctx); return reportTurn("按最后的要求改成白色。");
        }
      },
    });
    target = (await hub.collaboration.saveAgent({name:"Neon",instructions:"",memory:"",
      assistant:{defaultModel:"test-model",defaultProvider:"openai",thinkingLevel:"off"}})).id;
    const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc,BG))!.tickets);
    await sendAndWait(hub,"画一只绿色的鹈鹕。");
    await waitFor(async()=> (await jobs())[1]?.status==="running");
    const [root,child]=await jobs();
    try {
      await expect(hub.steerTicket({ticketId:child!.id,commandId:"wrong",text:"绕开执行者修改"})).rejects.toThrow(/执行会话/);
      // A client-selected command id is not evidence of an internal wake.
      const change={ticketId:root!.id,commandId:"wake:client:9",text:"请改为白色"};
      await hub.steerTicket(change);
      await hub.steerTicket(change);
      expect((await jobs())[0]!.executionRoute?.revision).toBe(2);
    } finally {gate.resolve();}
    await waitFor(async()=> (await jobs())[0]?.finalRelay?.state==="submitted");
    const [parent,old] = await jobs();
    expect(parent?.latestReport?.state).toBe("ready");
    expect(parent?.executionRoute?.revision).toBe(2);
    expect(currentAmendment(parent!)).toBe("请改为白色");
    expect(currentAmendment({ ...parent!, originConversationId: 999_999 })).toBeUndefined();
    expect(currentAmendment(old!)).toBeUndefined();
    expect(toTicketCardView(parent!, {})).not.toHaveProperty("executionRoute");
    const route = parent!.executionRoute!;
    if (route.kind !== "own") throw new Error("Missing amended owner");
    const stale = { ...parent!, executionRoute: { ...route, revision: route.revision + 1 } };
    expect(currentAmendment(stale)).toBeUndefined();
    const legacy = { ...route };
    delete legacy.amendment;
    expect(currentAmendment({ ...parent!, executionRoute: legacy, resumePrompt: "forged latest instruction" })).toBeUndefined();
    expect(old?.status).toBe("stopped");
    expect(old?.finalRelay).toBeUndefined();
    expect(correction).toContain("请改为白色");
    expect(correction).not.toContain("以前是绿色");
    expect(JSON.stringify((await hub.getTopicView("root", BG)).messages)).not.toContain("以前是绿色");
  });
});
