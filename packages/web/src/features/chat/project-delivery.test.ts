import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectView } from "@kulo/protocol";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { kuloRest } from "../../kulo-api";
import { resetMediaSession } from "../../kulo-api-rest";
import { useVoiceCall } from "../voice/use-voice-call";
import { voiceApi } from "../voice/voice-api";
import { chatProjectBinding, checkChatTarget, checkQueuedProjectBinding, type ChatRoutes } from "./project-delivery";
import { transcribeVoiceRecording } from "./voice-recorder";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

afterEach(() => {
  resetMediaSession();
  resetReactHarness();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const project: ProjectView = {
  id: "project", deviceId: "mac", directoryId: "d", grantRevision: 1, availability: "ready",
  workspaceDir: "/private/path", name: "A", deviceName: "Mac", revision: 1, notes: "", createdAt: 1, updatedAt: 1,
};
const topic = makeTopic({ id: "a", projectId: project.id });
const routes: ChatRoutes = { topics: [topic], projects: [project], tickets: [], deliveryScope: "A" };
const target = { topicId: topic.id };
const message = { type: "chat.send", topicId: topic.id, content: "draft" } as const;

it("explains legacy directory failures without asking the user to manage a project", () => {
  for (const [patch, code] of [
    [{ availability: "offline" }, "project_device_offline"],
    [{ requiresAuthorization: true }, "project_directory_unavailable"],
  ] as const) {
    expect(() => chatProjectBinding({ ...routes, projects: [{ ...project, ...patch }] }, target))
      .toThrow(expect.objectContaining({ code, message: expect.stringMatching(/目录/) }));
  }
});

it("rejects stale migrated grants even when queued messages match the newly authorized folder", () => {
  const item = makeTopic({ ...topic, collaboration: {
    kind: "item", parentId: "group", revision: 1, members: ["kulo"],
    directories: [{ projectId: "another", grantRevision: 8 }, { projectId: project.id, grantRevision: 1 }],
  } });
  const ticket = makeTicket({ id: "t", projectId: project.id, originTopicId: topic.id, envId: project.deviceId });
  const original = { ...routes, topics: [item], tickets: [ticket] };
  const next = { ...original, projects: [{ ...project, grantRevision: 2 }] };
  const mismatch = expect.objectContaining({ code: "project_binding_changed" });
  expect(chatProjectBinding(original, target)).toBe(chatProjectBinding(routes, target));
  expect(() => chatProjectBinding(next, target)).toThrow(mismatch);
  expect(() => chatProjectBinding(next, { ticketId: ticket.id })).toThrow(mismatch);
  const latest = chatProjectBinding({ ...next, topics: [topic] }, target);
  expect(() => checkQueuedProjectBinding(next, message, latest)).toThrow(mismatch);
  expect(() => checkQueuedProjectBinding(next, { type: "chat.retry", ...target }, latest)).toThrow(mismatch);
  expect(() => checkQueuedProjectBinding(next, { type: "ticket.stop", ticketId: ticket.id })).not.toThrow();
  const unlinked = { ...original, topics: [{ ...item, collaboration: { ...item.collaboration!, legacyGrantRevision: 1, directories: [] } }] };
  expect(() => chatProjectBinding(unlinked, target)).toThrow(mismatch);
  expect(() => checkQueuedProjectBinding(unlinked, message, chatProjectBinding(original, target))).toThrow(mismatch);
  const ordinary = { ...next, topics: [{ ...item, projectId: null }] };
  expect(chatProjectBinding(ordinary, target)).toBeNull();
  expect(chatProjectBinding(ordinary, { ticketId: ticket.id })).toBe(latest);
});

it("checks the latest project before the upload request, sending only project and topic identifiers", async () => {
  let current = routes;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async () => Response.json({ expiresAt: Date.now() + 300_000 }));
  vi.stubGlobal("XMLHttpRequest", class {
    upload = {};
    status = 201;
    responseText = JSON.stringify({ attachment: { id: "test" } });
    onload?: () => void;
    setRequestHeader() {}
    open(_method: string, url: string) { sent.push(url); }
    send() { this.onload?.(); }
  });
  const file = new File(["sample"], "sample.txt");
  const upload = () => kuloRest.uploadFile(file, undefined, { checkTarget: () => {
    checkChatTarget(routes, current, topic.id);
    return { projectId: project.id, topicId: topic.id };
  } });
  const pending = upload();
  current = { ...routes, projects: [{ ...project, dataPolicy: "device_only" }] };
  await expect(pending).rejects.toMatchObject({ code: "project_data_policy_unsupported" });
  expect(sent).toEqual([]);
  current = routes;
  await upload();
  await kuloRest.uploadFile(file);
  expect(sent).toEqual(["/api/uploads?name=sample.txt&projectId=project&topicId=a", "/api/uploads?name=sample.txt"]);
});

it("stops device-only text, audio, pending retries and ticket updates before transmission while allowing stops", async () => {
  const ticket = makeTicket({ id: "ticket", projectId: project.id, originTopicId: "root", envId: "mac" });
  const paused: ChatRoutes = { ...routes, projects: [{ ...project, dataPolicy: "device_only" }], tickets: [ticket] };
  const binding = chatProjectBinding(routes, target);
  const error = { code: "project_data_policy_unsupported" };
  expect(() => checkChatTarget(routes, paused, topic.id)).toThrow(expect.objectContaining(error));
  expect(() => checkQueuedProjectBinding(paused, message, binding)).toThrow(expect.objectContaining(error));
  expect(() => checkQueuedProjectBinding(paused, { type: "chat.retry", ...target }, binding)).toThrow(expect.objectContaining(error));
  expect(() => checkQueuedProjectBinding(paused, { type: "ticket.steer", ticketId: ticket.id, text: "private" }, binding)).toThrow(expect.objectContaining(error));
  expect(() => checkQueuedProjectBinding(paused, { type: "ticket.stop", ticketId: ticket.id })).not.toThrow();
  const upload = vi.spyOn(kuloRest, "uploadFile");
  const tx = vi.spyOn(voiceApi, "transcribe");
  const clip = { id: "rec", duration: 1, file: new File(["test"], "voice.webm") };
  await expect(transcribeVoiceRecording(clip, { ...target, projectId: project.id, clientId: "user" },
    { signal: new AbortController().signal, onProgress: vi.fn() }, () => checkChatTarget(routes, paused, topic.id))).rejects.toMatchObject(error);
  expect(upload).not.toHaveBeenCalled();
  expect(tx).not.toHaveBeenCalled();
});

it("pins only authorized project metadata, rejects ambiguous old records and keeps stop controls usable", () => {
  const binding = chatProjectBinding(routes, target);
  expect(binding).not.toContain(project.workspaceDir);
  expect(() => checkQueuedProjectBinding(routes, message, binding)).not.toThrow();
  expect(() => checkQueuedProjectBinding(routes, message)).toThrow("变更");
  expect(() => checkQueuedProjectBinding(routes, { type: "chat.send", topicId: "root", content: "ok" })).not.toThrow();
  const blocked = { ...routes, projects: [] };
  expect(() => checkQueuedProjectBinding(blocked, { type: "chat.abort", topicId: topic.id })).not.toThrow();
  expect(() => checkQueuedProjectBinding(blocked, { type: "ticket.stop", ticketId: "ticket" })).not.toThrow();
  expect(() => checkQueuedProjectBinding(blocked, { type: "ticket.steer", ticketId: "ticket", text: "private" })).toThrow();
  const ticket = makeTicket({ id: "ticket", projectId: project.id, originTopicId: "root", envId: "mac" });
  expect(chatProjectBinding({ ...routes, tickets: [ticket] }, { ticketId: ticket.id })).toBe(binding);
  expect(() => chatProjectBinding({ ...routes, tickets: [{ ...ticket, envId: "another" }] }, { ticketId: ticket.id })).toThrow("设备");
});

it("rechecks device, directory, topic, ownership and permission changes without discarding a paused request", () => {
  const stamp = chatProjectBinding(routes, target);
  for (const next of [
    { ...routes, topics: [] },
    { ...routes, topics: [{ ...topic, projectId: null }] },
    { ...routes, topics: [{ ...topic, archived: true }] },
    { ...routes, topics: [{ ...topic, targetDeviceId: "other" }] },
    { ...routes, deliveryScope: "B" },
    ...([{ deviceId: "other" }, { directoryId: "new" }, { grantRevision: 2 }, { grantRevision: 0 },
      { availability: "offline" }, { deletedAt: 1 }, { error: "revoked" }] as Partial<ProjectView>[])
      .map((p) => ({ ...routes, projects: [{ ...project, ...p }] })),
  ]) {
    expect(() => checkChatTarget(routes, next, topic.id)).toThrow();
    if (routes.deliveryScope === next.deliveryScope) expect(() => checkQueuedProjectBinding(next, message, stamp)).toThrow();
  }
});

it("does not send an uploaded audio clip to transcription after the project grant changes", async () => {
  let current = routes;
  const clip = { id: "rec", duration: 1, file: new File(["test"], "voice.webm") };
  const tx = vi.spyOn(voiceApi, "transcribe").mockResolvedValue({ transcript: { status: "ready", text: "ok" } });
  vi.spyOn(kuloRest, "uploadFile").mockImplementation(async () => {
    current = { ...routes, projects: [{ ...project, grantRevision: 2 }] };
    return { id: "rec", name: "voice.webm", kind: "audio", size: 4, mimeType: "audio/webm", url: "/clip" };
  });
  await expect(transcribeVoiceRecording(clip, { ...target, clientId: "user" }, { signal: new AbortController().signal, onProgress: vi.fn() },
    () => checkChatTarget(routes, current, topic.id))).rejects.toThrow("变更");
  expect(tx).not.toHaveBeenCalled();
});

it("ends a live call before the next audio frame leaves a revoked project", async () => {
  let current = routes;
  const sent: string[] = [];
  const port = { onmessage: undefined as undefined | ((e: { data: Float32Array }) => void), close: vi.fn() };
  let socket: { onmessage?: (e: { data: string }) => void } | undefined;
  const mic = { stop: vi.fn() };
  const stream = { getTracks: () => [mic], getAudioTracks: () => [mic] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("window", { isSecureContext: true, location: new URL("http://localhost/") });
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16000;
    audioWorklet = { addModule: async () => undefined };
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect: () => ({ connect: vi.fn() }), disconnect: vi.fn() }; }
  });
  vi.stubGlobal("AudioWorkletNode", class { port = port; disconnect = vi.fn(); });
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    close = vi.fn();
    onmessage?: (e: { data: string }) => void;
    constructor() { socket = this; }
    send(data: string) { sent.push(JSON.parse(data).type); }
  });
  vi.spyOn(voiceApi, "createCall").mockResolvedValue({ id: "call", wsPath: "/ws", inputSampleRate: 16000, outputSampleRate: 16000 });
  vi.spyOn(voiceApi, "closeCall").mockResolvedValue(undefined);
  const render = () => renderWithHooks(() => useVoiceCall("user", () => {}));
  await render().start({ ...target, title: "Call", checkTarget: () => checkChatTarget(routes, current, topic.id) });
  expect(render().call?.error).toBeUndefined();
  socket?.onmessage?.({ data: JSON.stringify({ type: "state", state: "listening" }) });
  const frame = { data: new Float32Array(320) };
  port.onmessage?.(frame);
  expect(sent).toEqual(["mute", "audio"]);
  current = { ...routes, projects: [] };
  port.onmessage?.(frame);
  expect(sent).toEqual(["mute", "audio", "close"]);
  expect(mic.stop).toHaveBeenCalledTimes(1);
  expect(render().call).toMatchObject({ state: "ended", error: expect.stringContaining("授权") });
});
