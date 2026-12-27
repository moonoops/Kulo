import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComputerPreviewSessionView } from "@kulo/protocol";
import { ComputerPreviewClient, type PreviewSocket } from "./preview-client";

export const previewSessions: ComputerPreviewSessionView[] = [
  { id: "browser-1", ticketId: "ticket-1", tool: "browser", envId: "local", deviceName: "Mac", title: "检查页面" },
  { id: "desktop-2", ticketId: "ticket-2", tool: "desktop", envId: "remote", deviceName: "Office PC", title: "编辑文档", app: "TextEdit" },
];

class Socket implements PreviewSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: unknown[] = [];
  close = vi.fn(() => { this.readyState = 3; });
  send(value: string) { this.sent.push(JSON.parse(value)); }
  open() { this.readyState = 1;
    this.onopen?.(); }
  emit(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); } }

function setup() {
  const sockets: Socket[] = [];
  let nextImage = 0;
  const revoke = vi.fn();
  const client = new ComputerPreviewClient({
    connect: () => { const s = new Socket();
      sockets.push(s);
      return s; }, createImageUrl: () => `blob:image-${++nextImage}`, revokeImageUrl: revoke,
  });
  client.start();
  const socket = sockets[0]!;
  socket.open();
  socket.emit({ type: "preview.sessions", sessions: previewSessions });
  return { client, sockets, socket, revoke };
}

const frame = (socket: Socket, id = "browser-1", capturedAt = 1) =>
  socket.emit({ type: "preview.update", id, update: { state: "live", frame: { mimeType: "image/png", data: "aGVsbG8=", capturedAt } } });

afterEach(() => {
  vi.useRealTimers(); });

describe("computer preview lifecycle", () => {
  it("tracks collapse, expand, and page visibility subscriptions", () => {
    const { client, socket } = setup();
    client.setCollapsed(true);
    expect(client.getSnapshot()).toMatchObject({ collapsed: true });
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: false });
    client.setExpanded(true);
    expect(client.getSnapshot()).toMatchObject({ collapsed: false, expanded: true });
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: true });
    client.setPageVisible(false);
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: false });
    client.close();
  });

  it("stops tickets across reconnects, prevents duplicates, and surfaces retries on failure", async () => {
    vi.useFakeTimers();
    const { client, socket, sockets } = setup();
    client.select("desktop-2");
    let resolve!: () => void;
    const stop = vi.fn(() => new Promise<void>((done) => {
      resolve = done; }));
    const pending = client.stopTask(stop);
    expect(stop).toHaveBeenCalledWith("ticket-2");
    expect(client.getSnapshot().stops["ticket-2"]?.pending).toBe(true);
    socket.onclose?.();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]!.open();
    sockets[1]!.emit({ type: "preview.sessions", sessions: previewSessions });
    client.select("browser-1");
    resolve();
    await pending;
    expect(client.getSnapshot().stops["ticket-2"]).toEqual({ pending: false, accepted: true });
    client.select("desktop-2");
    await client.stopTask(stop);
    expect(stop).toHaveBeenCalledTimes(1);

    const retryStop = vi.fn().mockRejectedValueOnce(new Error("设备断开")).mockResolvedValueOnce(undefined);
    await client.stopTask(retryStop, "ticket-1");
    expect(client.getSnapshot().stops["ticket-1"]).toEqual({ pending: false, error: "设备断开" });
    await client.stopTask(retryStop, "ticket-1");
    expect(client.getSnapshot().stops["ticket-1"]?.accepted).toBe(true);
    client.close();
  });

  it("keeps latest frame, isolates sessions, revokes replaced/closed frames, and rejects invalid/corrupt frames", () => {
    const { client, socket, revoke } = setup();
    frame(socket, "unknown", 1);
    expect(client.getSnapshot().displays.unknown).toBeUndefined();
    socket.emit({ type: "preview.update", id: "browser-1",
      update: { state: "live", frame: { mimeType: "image/svg+xml", data: "aGVsbG8=", capturedAt: 1 } } });
    expect(client.getSnapshot().error).toBe("invalid_preview");

    frame(socket);
    frame(socket, "browser-1", 2);
    expect(revoke).toHaveBeenCalledWith("blob:image-1");
    frame(socket, "browser-1", 1);
    expect(client.getSnapshot().displays["browser-1"]?.imageUrl).toBe("blob:image-2");
    client.frameFailed("browser-1", "blob:image-1");
    expect(client.getSnapshot().displays["browser-1"]?.imageUrl).toBe("blob:image-2");
    client.frameFailed("browser-1", "blob:image-2");
    expect(revoke).toHaveBeenCalledWith("blob:image-2");
    expect(client.getSnapshot().displays["browser-1"]).toEqual({ state: "unavailable", message: "invalid_frame" });

    frame(socket, "browser-1", 3);
    socket.emit({ type: "preview.update", id: "browser-1", update: { state: "unavailable", message: "需要录屏权限" } });
    expect(revoke).toHaveBeenCalledWith("blob:image-3");
    expect(client.getSnapshot().displays["browser-1"]).toEqual({ state: "unavailable", message: "需要录屏权限" });

    frame(socket, "desktop-2", 4);
    client.select("desktop-2");
    socket.emit({ type: "preview.sessions", sessions: [{ ...previewSessions[1]!, app: "Preview" }] });
    expect(revoke).toHaveBeenCalledWith("blob:image-4");
    expect(client.getSnapshot().displays["desktop-2"]?.imageUrl).toBeUndefined();
    frame(socket, "desktop-2", 5);
    const stale = socket.onmessage!;
    client.close();
    expect(revoke).toHaveBeenCalledWith("blob:image-5");
    stale({ data: JSON.stringify({ type: "preview.sessions", sessions: previewSessions }) });
    expect(client.getSnapshot().sessions).toEqual([]);
  });

  it("enforces mutual-exclusion expansion, rail/modal visibility gating, and auto-follow vs modal pin", async () => {
    const { client, socket } = setup();
    client.expandTicket("ticket-2");
    expect(client.getSnapshot()).toMatchObject({ activeTicketId: "ticket-2", selectedId: "desktop-2", collapsed: false });
    await client.stopTask(vi.fn().mockResolvedValue(undefined), "ticket-1");
    expect(client.getSnapshot().activeTicketId).toBe("ticket-2");
    client.collapseTicket("ticket-1");
    expect(client.getSnapshot().collapsed).toBe(false);
    client.collapseTicket("ticket-2");
    expect(client.getSnapshot().collapsed).toBe(true);
    client.expandTicket("ticket-2");
    client.setSurfaceVisible(false);
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: false });
    client.openModal("browser-1");
    expect(client.getSnapshot()).toMatchObject({ expanded: true, selectedId: "browser-1", activeTicketId: "ticket-1" });
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: true });
    client.closeModal();
    expect(socket.sent.at(-1)).toEqual({ type: "preview.visibility", visible: false });
    client.setSurfaceVisible(true);

    const desktopOnT1: ComputerPreviewSessionView = { id: "desktop-1b", ticketId: "ticket-1", tool: "desktop",
      envId: "local", deviceName: "Mac", title: "检查页面", app: "Calculator" };
    frame(socket, "browser-1", 10);
    socket.emit({ type: "preview.sessions", sessions: [previewSessions[0]!, desktopOnT1, previewSessions[1]!] });
    expect(client.getSnapshot()).toMatchObject({ selectedId: "desktop-1b" });
    frame(socket, "browser-1", 20);
    expect(client.getSnapshot().selectedId).toBe("browser-1");
    client.openModal("desktop-1b");
    frame(socket, "browser-1", 30);
    expect(client.getSnapshot().selectedId).toBe("desktop-1b");
    client.closeModal();
    frame(socket, "browser-1", 40);
    expect(client.getSnapshot().selectedId).toBe("browser-1");

    client.openModal("browser-1");
    socket.emit({ type: "preview.sessions", sessions: [previewSessions[1]!] });
    expect(client.getSnapshot()).toMatchObject({ expanded: false, activeTicketId: "ticket-2", selectedId: "desktop-2" });
    socket.emit({ type: "preview.sessions", sessions: [] });
    expect(client.getSnapshot()).toMatchObject({ collapsed: false, expanded: false, activeTicketId: undefined, selectedId: undefined });
    for (const badId of ["__proto__", "prototype", "constructor", "toString", "valueOf", "hasOwnProperty"]) {
      socket.emit({
        type: "preview.sessions",
        sessions: [{ id: badId, ticketId: "ticket-1", tool: "browser", envId: "local", deviceName: "Mac", title: "App" }],
      });
      expect(client.getSnapshot()).toMatchObject({ sessions: [], error: "invalid_preview" });
      socket.emit({
        type: "preview.sessions",
        sessions: [{ id: "browser-1", ticketId: badId, tool: "browser", envId: "local", deviceName: "Mac", title: "App" }],
      });
      expect(client.getSnapshot()).toMatchObject({ sessions: [], error: "invalid_preview" });
    }
    const stopSpy = vi.fn().mockResolvedValue(undefined);
    await client.stopTask(stopSpy, "valueOf");
    expect(stopSpy).not.toHaveBeenCalled();
    client.frameFailed("toString", "blob:x");
    client.close();
  });
});
