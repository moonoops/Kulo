import { describe, expect, it, vi } from "vitest";
import type { MainBrainMcpInvocation } from "@kulo/env";
import type { TicketCardView } from "@kulo/protocol";
import {
  MAIN_BRAIN_MCP_RESULT_MAX_BYTES,
  MainBrainMcpDispatchError,
  createMainBrainMcpDispatcher,
  type MainBrainAuthorizedTurn,
  type MainBrainMcpDispatchDeps,
} from "../packages/hub/src/main-brain-mcp-dispatch.js";
import {
  isModelDispatch,
  isTrustedManualDispatch,
  type DispatchTicketInput,
} from "../packages/hub/src/ticket-dispatch-service.js";
import type { StopTicketOrigin } from "../packages/hub/src/ticket-control-service.js";

function fakeTicket(id = "T-0001", status: TicketCardView["status"] = "queued"): TicketCardView {
  return {
    id,
    title: "Test task",
    role: "coder",
    roleLabel: "Coder",
    status,
    envId: "local",
    executionDomain: "computer",
    workspaceDir: "/tmp/work",
    createdAt: 1,
    updatedAt: 1,
    accumulatedRunningMs: 0,
  } as unknown as TicketCardView;
}

function makeInvocation(
  overrides: Partial<MainBrainMcpInvocation & { envId: string }> = {},
): MainBrainMcpInvocation & { envId: string } {
  return {
    scopeKind: "main",
    envId: "local",
    runId: "run-1",
    taskId: "main-brain-conv-5",
    runEpoch: 1,
    cwd: "/tmp/main-brain-workspace",
    allowSubagents: false,
    conversationId: 5,
    turnToken: "turn-tok-valid",
    name: "kulo_tasks",
    args: { action: "status" },
    ...overrides,
  };
}

function createHarness(overrides: Partial<MainBrainMcpDispatchDeps> = {}) {
  const activeTurn: MainBrainAuthorizedTurn = {
    conversationId: 5,
    topicId: "topic-5",
    envId: "local",
    inputEntryIds: [41, 42],
    markPrivateHealth: vi.fn(),
  };

  const dispatchSpy = vi.fn<MainBrainMcpDispatchDeps["dispatchTicketForModel"]>(async () => ({
    ticket: fakeTicket("T-0042", "queued"),
  }));
  const stopSpy = vi.fn<MainBrainMcpDispatchDeps["stopTicket"]>(async (ticketId) =>
    fakeTicket(ticketId, "stopped"),
  );
  const listSpy = vi.fn<MainBrainMcpDispatchDeps["listTickets"]>(async () => ({
    tickets: [fakeTicket("T-0042", "running")],
  }));
  const recallSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRecall"]>(async () => ({
    items: [{ text: "Prefers dark mode" }],
  }));
  const retainSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRetain"]>(async () => ({
    ok: true,
  }));
  const historySpy = vi.fn<MainBrainMcpDispatchDeps["historySearch"]>(async () => ({
    hits: [{ entryId: 12, text: "Earlier note" }],
  }));

  const deps: MainBrainMcpDispatchDeps = {
    authorizeToolCall: vi.fn(({ envId, conversationId, turnToken }) =>
      envId === activeTurn.envId &&
      conversationId === activeTurn.conversationId &&
      turnToken === "turn-tok-valid"
        ? activeTurn
        : undefined,
    ),
    dispatchTicketForModel: dispatchSpy,
    stopTicket: stopSpy,
    listTickets: listSpy,
    memoryRecall: recallSpy,
    memoryRetain: retainSpy,
    historySearch: historySpy,
    redact: (text) => text.replaceAll("TOP_SECRET_CONN_VALUE", "[已隐藏]"),
    ...overrides,
  };

  return {
    activeTurn,
    deps,
    dispatchSpy,
    stopSpy,
    listSpy,
    recallSpy,
    retainSpy,
    historySpy,
    handle: createMainBrainMcpDispatcher(deps),
  };
}

describe("MainBrain MCP Dispatcher (main-brain-mcp-dispatch)", () => {
  it("rejects invalid/expired turnToken, mismatched envId/conversationId, non-main scope, and unknown tools", async () => {
    const { handle, listSpy } = createHarness();

    await expect(
      handle(makeInvocation({ turnToken: "expired-token" })),
    ).rejects.toMatchObject({ code: "main_brain_scope_invalid" });

    await expect(
      handle(makeInvocation({ envId: "macbook" })),
    ).rejects.toMatchObject({ code: "main_brain_scope_invalid" });

    await expect(
      handle(makeInvocation({ conversationId: 999 })),
    ).rejects.toMatchObject({ code: "main_brain_scope_invalid" });

    await expect(
      handle(makeInvocation({ scopeKind: "ticket" as unknown as "main" })),
    ).rejects.toMatchObject({ code: "main_brain_scope_invalid" });

    // Even if authorizeToolCall returns a mismatched or empty-input turn, dispatcher fails closed
    const badTurnDispatcher = createMainBrainMcpDispatcher({
      ...createHarness().deps,
      authorizeToolCall: () => ({
        conversationId: 5,
        topicId: "topic-5",
        envId: "other-env",
        inputEntryIds: [41],
        markPrivateHealth: () => {},
      }),
    });
    await expect(badTurnDispatcher(makeInvocation())).rejects.toMatchObject({
      code: "main_brain_scope_invalid",
    });

    const emptyInputsDispatcher = createMainBrainMcpDispatcher({
      ...createHarness().deps,
      authorizeToolCall: () => ({
        conversationId: 5,
        topicId: "topic-5",
        envId: "local",
        inputEntryIds: [],
        markPrivateHealth: () => {},
      }),
    });
    await expect(emptyInputsDispatcher(makeInvocation())).rejects.toMatchObject({
      code: "main_brain_scope_invalid",
    });

    await expect(
      handle(makeInvocation({ name: "kulo_apply_staged" as unknown as MainBrainMcpInvocation["name"] })),
    ).rejects.toMatchObject({ code: "main_brain_tool_unknown" });

    expect(listSpy).not.toHaveBeenCalled();
  });

  it("maps kulo_dispatch with authenticated originTurn provenance (never trustedManual, never synthetic originToolTaskId)", async () => {
    const { handle, dispatchSpy } = createHarness();

    const result = await handle(
      makeInvocation({
        name: "kulo_dispatch",
        args: {
          goal: "Run unit tests on packages/hub\nVerify no regressions",
          target_device: "macbook",
          project_id: "proj-1",
          agent: "codex-main",
          read_only: true,
          scope: "packages/hub/src",
          acceptance: "pnpm test passes",
          attachments: ["att_1", "att_2"],
        },
      }),
    );

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const passed: DispatchTicketInput = dispatchSpy.mock.calls[0]![0];
    expect(passed.originToolTaskId).toBeUndefined();
    expect(passed.originConversationId).toBe(5);
    expect(passed.originTurn).toEqual({
      conversationId: 5,
      inputEntryIds: [41, 42],
    });
    expect(isTrustedManualDispatch(passed)).toBe(false);
    expect(isModelDispatch(passed)).toBe(true);
    expect(passed).toMatchObject({
      title: "Run unit tests on packages/hub",
      envId: "macbook",
      projectId: "proj-1",
      role: "codex-main",
      workspaceMode: "read_only",
      scope: "packages/hub/src",
      acceptance: "pnpm test passes",
      attachmentIds: ["att_1", "att_2"],
    });
    expect(result).toMatchObject({ ticket: { id: "T-0042" } });

    // Unknown or privileged dispatch arguments (e.g. originToolTaskId / workspaceMode: direct) are rejected
    await expect(
      handle(
        makeInvocation({
          name: "kulo_dispatch",
          args: {
            goal: "Sneak direct mode",
            workspaceMode: "direct",
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
  });

  it("supports kulo_memory recall/retain/history_search and blocks plaintext secrets on retain", async () => {
    const { handle, recallSpy, retainSpy, historySpy } = createHarness();

    const recalled = await handle(
      makeInvocation({
        name: "kulo_memory",
        args: { action: "recall", query: "editor theme", budget: "low" },
      }),
    );
    expect(recallSpy).toHaveBeenCalledWith("editor theme", "low");
    expect(recalled).toEqual({ items: [{ text: "Prefers dark mode" }] });

    const searched = await handle(
      makeInvocation({
        name: "kulo_memory",
        args: { action: "history_search", query: "deploy note" },
      }),
    );
    expect(historySpy).toHaveBeenCalledWith(5, "deploy note");
    expect(searched).toEqual({ hits: [{ entryId: 12, text: "Earlier note" }] });

    // Safe factual retention succeeds
    const retained = await handle(
      makeInvocation({
        name: "kulo_memory",
        args: { action: "retain", content: "User prefers concise Chinese summaries." },
      }),
    );
    expect(retainSpy).toHaveBeenCalledWith("User prefers concise Chinese summaries.");
    expect(retained).toEqual({ ok: true });

    // Retention with a vault-known secret (caught by deps.redact) is blocked
    await expect(
      handle(
        makeInvocation({
          name: "kulo_memory",
          args: { action: "retain", content: "Server token is TOP_SECRET_CONN_VALUE" },
        }),
      ),
    ).rejects.toMatchObject({ code: "main_brain_memory_secret" });

    // Retention with a generic API key / token pattern (caught by redactSensitiveText / isSafeMemoryText) is blocked
    await expect(
      handle(
        makeInvocation({
          name: "kulo_memory",
          args: { action: "retain", content: "OpenAI key: sk-proj-abcdefghijklmnopqrstuvwxyz1234567890" },
        }),
      ),
    ).rejects.toMatchObject({ code: "main_brain_memory_secret" });

    expect(retainSpy).toHaveBeenCalledTimes(1);
  });

  it("supports kulo_tasks status and stop (with originTurn) while rejecting destructive/unsupported actions", async () => {
    const { handle, listSpy, stopSpy } = createHarness();

    const statusAll = await handle(
      makeInvocation({
        name: "kulo_tasks",
        args: { action: "status" },
      }),
    );
    expect(listSpy).toHaveBeenCalledWith(5, undefined);
    expect(statusAll).toMatchObject({ tickets: [{ id: "T-0042" }] });

    const statusOne = await handle(
      makeInvocation({
        name: "kulo_tasks",
        args: { action: "status", task_id: "T-0042" },
      }),
    );
    expect(listSpy).toHaveBeenCalledWith(5, "T-0042");
    expect(statusOne).toBeDefined();

    // Stop requires task_id
    await expect(
      handle(
        makeInvocation({
          name: "kulo_tasks",
          args: { action: "stop" },
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });

    // Stop forwards authenticated originTurn provenance
    const stopped = await handle(
      makeInvocation({
        name: "kulo_tasks",
        args: { action: "stop", task_id: "T-0042" },
      }),
    );
    expect(stopSpy).toHaveBeenCalledTimes(1);
    const [stoppedId, _reason, _ctx, origin] = stopSpy.mock.calls[0]!;
    expect(stoppedId).toBe("T-0042");
    expect(origin as StopTicketOrigin).toEqual({
      conversationId: 5,
      originTurn: { conversationId: 5, inputEntryIds: [41, 42] },
    });
    expect(stopped).toMatchObject({ ticket: { id: "T-0042", status: "stopped" } });

    // Destructive / deferred Phase 2 actions MUST be rejected
    for (const badAction of ["apply_staged", "approve", "close", "steer", "delete"]) {
      await expect(
        handle(
          makeInvocation({
            name: "kulo_tasks",
            args: { action: badAction, task_id: "T-0042" },
          }),
        ),
      ).rejects.toMatchObject({ code: "main_brain_task_action_denied" });
    }
  });

  it("redacts secrets in tool responses and enforces the 128 KiB UTF-8 response cap", async () => {
    const { handle } = createHarness({
      memoryRecall: async () => ({
        note: "leaked TOP_SECRET_CONN_VALUE here",
      }),
      historySearch: async () => ({
        blob: "中".repeat(MAIN_BRAIN_MCP_RESULT_MAX_BYTES),
      }),
    });

    const redacted = await handle(
      makeInvocation({
        name: "kulo_memory",
        args: { action: "recall", query: "test" },
      }),
    );
    expect(redacted).toEqual({ note: "leaked [已隐藏] here" });

    await expect(
      handle(
        makeInvocation({
          name: "kulo_memory",
          args: { action: "history_search", query: "huge" },
        }),
      ),
    ).rejects.toBeInstanceOf(MainBrainMcpDispatchError);
    await expect(
      handle(
        makeInvocation({
          name: "kulo_memory",
          args: { action: "history_search", query: "huge" },
        }),
      ),
    ).rejects.toMatchObject({ code: "main_brain_result_too_large" });
  });
});
