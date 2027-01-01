import "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { EMPTY_PREVIEW_STATE } from "./preview-client";
import { useComputerPreview } from "./use-computer-preview";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

const sockets: Socket[] = [];
class Socket {
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { sockets.push(this); }
}

const mount = (topicId: string, enabled = true, scope = "local", visible = true) =>
  renderWithHooks(() => useComputerPreview(topicId, enabled, visible, scope));

function setup() {
  vi.stubGlobal("window", { location: new URL("https://example.test/app") });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("WebSocket", Socket);
}

const sessions = {
  data: JSON.stringify({
    type: "preview.sessions",
    sessions: [
      {
        id: "session", topicId: "one", tool: "desktop", name: "desktop",
        envId: "env", deviceName: "Office", state: "ready", interactive: false,
        title: "Update", ownerTicketId: "ticket", ticketId: "ticket",
      },
    ],
  }),
};

afterEach(() => {
  resetReactHarness();
  vi.unstubAllGlobals();
  sockets.length = 0;
});

describe("conversation preview subscription", () => {
  it("binds the socket to a single topic and resets the display when changing topic or workspace", () => {
    setup();
    mount("one");
    const previous = sockets[0]!;
    expect(previous.url).toBe("wss://example.test/ws/computer-preview?topicId=one");
    const deliver = previous.onmessage!;
    deliver(sessions);
    expect(mount("one").state.sessions).toHaveLength(1);
    const next = mount("two");
    expect(next.state).toBe(EMPTY_PREVIEW_STATE);
    expect(previous.close).toHaveBeenCalledOnce();
    expect(sockets[1]!.url).toBe("wss://example.test/ws/computer-preview?topicId=two");
    deliver(sessions);
    expect(mount("two").state).toBe(EMPTY_PREVIEW_STATE);
    sockets[1]!.onmessage!(sessions);
    expect(mount("two").state.sessions).toHaveLength(1);
    expect(mount("two", true, "other").state).toBe(EMPTY_PREVIEW_STATE);
    expect(sockets[1]!.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(3);
  });

  it("never requests all topics and suppresses stale sessions as soon as the surface disables", () => {
    setup();
    mount("*");
    mount("");
    mount("topic", false);
    expect(sockets).toHaveLength(0);
    mount("topic", true, "local", false);
    const socket = sockets[0]!;
    socket.onopen!();
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "preview.visibility", visible: false }));
    socket.onmessage!(sessions);
    const active = mount("topic");
    expect(active.state.sessions).toHaveLength(1);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "preview.visibility", visible: true }));
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "preview.subscribe", id: "session", quality: "mini" }));
    active.client.openModal();
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "preview.quality", id: "session", quality: "interactive" }));
    expect(mount("topic", false).state).toBe(EMPTY_PREVIEW_STATE);
    expect(socket.close).toHaveBeenCalledOnce();
  });
});
