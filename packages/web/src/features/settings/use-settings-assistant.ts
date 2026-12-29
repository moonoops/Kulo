import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  redactSensitiveText, SETTINGS_OWNER_REVIEW_TIMEOUT_MS,
  type ChatDisplayItem, type ClientToHubMessage, type SettingsAssistantAction as Act,
  type SettingsAssistantAppearance as AppMode, type SettingsAssistantContext as Ctx,
  type SettingsAssistantDecision as Decision, type SettingsAssistantModule as Mod,
  type SettingsAssistantSnapshot as Snap, type SetupInputRequest,
} from "@kulo/protocol";
import { KuloWsDisconnectedError, type KuloWsAckResult } from "../../kulo-api";
import { KuloApiError } from "../../kulo-api-rest";
import { getAppearanceCustomization, setAppearanceCustomization, useKuloAppearance } from "../../kulo-appearance";
import { useTopicAttachments, type DraftAttachment } from "../../kulo-composer";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { deviceApi, waitForDeviceRole } from "./device-api";
import { advanceSettingsAssistantPageScope, canExecuteSettingsClientAction, resolveSettingsAppearanceUndo, type SettingsAssistantEntryIntent } from "./settings-assistant-actions";

type SendMsg = Extract<ClientToHubMessage, { type: "settings.assistant.send" }>;
type Navigate = (entry: SettingsAssistantEntryIntent) => Promise<void>;
type ConvChange = { type: "settings.assistant.new" } | { type: "settings.assistant.select" | "settings.assistant.delete"; topicId: string };
const DRAFT_KEY = "kulo:settings-assistant-draft";
const CLIENT_KEY = "kulo:settings-assistant-client";
const ATT_KEY = "settings-assistant";
const errText = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const eqJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isDisc = (e: unknown) => e instanceof KuloWsDisconnectedError;
const uploadedOf = (list: readonly DraftAttachment[]) => list.flatMap((i) => (i.attachment ? [i.attachment] : []));
const guard = (bad: boolean, zh: string, en: string) => { if (bad) throw new Error(t(zh, en)); };

export function readSettingsAssistantDraft(): string {
  try {
    const safe = redactSensitiveText(localStorage.getItem(DRAFT_KEY) ?? "");
    localStorage.removeItem(DRAFT_KEY);
    return safe;
  } catch { return ""; }
}
export const clearSettingsAssistantDraftStorage = (): void => localStorage.removeItem(DRAFT_KEY);
function readClientId(): string {
  const fresh = generateClientId("settings");
  try {
    const stored = sessionStorage.getItem(CLIENT_KEY);
    if (stored) return stored;
    sessionStorage.setItem(CLIENT_KEY, fresh);
  } catch { /* in-memory fallback */ }
  return fresh;
}

export interface SettingsAssistantControls {
  draft: string; setDraft: (value: string) => void; attachments: readonly DraftAttachment[];
  enqueueFiles: (files: FileList | File[]) => void; removeAttachment: (localId: string) => void;
  retryAttachment: (localId: string) => void; cancelAttachment: (localId: string) => void;
  restoreInput: (message: ChatDisplayItem) => void; clientId: string; appearance: AppMode;
  resolvedAppearance?: "light" | "dark";
  sending: boolean; switchingConversation: boolean; pendingActionId: string | null; unconfirmedSend: boolean;
  localAppearance: { appearance: AppMode; previous: AppMode } | null;
  send: (content?: string, target?: Ctx["target"] | null) => Promise<void>;
  target?: Ctx["target"]; focusRequest?: number; clearTarget?: () => void;
  sendSetupCompletion?: (request: SetupInputRequest) => Promise<"sent" | "busy" | "failed">;
  setupCompletion?: { request: SetupInputRequest; sending: boolean; error?: string } | null;
  retrySend: () => Promise<void>; subscribe: () => Promise<void>; abort: () => Promise<void>;
  createConversation: () => Promise<boolean>; selectConversation: (topicId: string) => Promise<boolean>;
  deleteConversation: (topicId: string) => Promise<boolean>;
  decide: (action: Act, decision: Decision) => Promise<boolean>; navigate: Navigate;
  changeAppearance: (mode: AppMode) => void; undoLocalAppearance: () => void;
}

export function useSettingsAssistant({
  enabled, module, target, focusRequest, onClearTarget, hasUnsavedChanges, connected,
  snapshot, sendWs, sendWsWithAck, setError, onNavigate,
}: {
  enabled: boolean; module: Mod; target?: Ctx["target"]; focusRequest?: number; onClearTarget?: () => void;
  hasUnsavedChanges: boolean; connected: boolean; snapshot: Snap;
  sendWs: (m: ClientToHubMessage) => boolean; sendWsWithAck: (m: ClientToHubMessage, ms?: number) => Promise<KuloWsAckResult>;
  setError: (error: string | null) => void; onNavigate: Navigate;
}): SettingsAssistantControls {
  useI18n();
  const [draft, setDraft] = useState(readSettingsAssistantDraft);
  const att = useTopicAttachments();
  const attachments = att.getAttachments(ATT_KEY);
  const [clientId] = useState(readClientId);
  const { mode: appearance, resolved: resolvedAppearance, setMode, customization: appearanceCustomization } = useKuloAppearance();
  const [op, setOp] = useState({ sending: false, switching: false, pendingActionId: null as string | null, unconfirmed: false });
  const patchOp = (p: Partial<typeof op>) => setOp((s) => ({ ...s, ...p }));
  const [localAppearance, setLocalAppearance] = useState<SettingsAssistantControls["localAppearance"]>(null);
  const [setupCompletion, setSetupCompletion] = useState<SettingsAssistantControls["setupCompletion"]>(null);
  const stateRef = useRef({
    pendingSend: null as SendMsg | null, clientActions: new Set<string>(), subscribed: false,
    pageScope: { active: enabled, module, generation: Date.now() }, pageReg: 0,
  });
  const sr = stateRef.current;
  sr.pageScope = advanceSettingsAssistantPageScope(sr.pageScope, enabled, module);
  const pageGeneration = sr.pageScope.generation;
  const context = useMemo<Ctx>(() => ({
    module, active: enabled, pageGeneration, hasUnsavedChanges, appearance,
    appearanceCustomization, clientId, ...(target ? { target } : {}),
  }), [module, enabled, pageGeneration, target, hasUnsavedChanges, appearance, appearanceCustomization, clientId]);
  const latest = useRef({ attachments, appearance, onNavigate, context, connected, sending: false, busy: false, sendWsWithAck });
  latest.current = { attachments, appearance, onNavigate, context, connected, sending: op.sending || op.switching, busy: snapshot.live.busy, sendWsWithAck };
  const fail = (err: unknown, fb: string) => setError(errText(err, fb));

  useEffect(() => {
    try { clearSettingsAssistantDraftStorage(); }
    catch { /* ignore */ }
  }, [draft]);
  useEffect(() => {
    setLocalAppearance(null);
    setSetupCompletion(null);
    stateRef.current.clientActions.clear();
  }, [snapshot.topicId]);
  const subscribe = useCallback(async () => {
    if (!connected) return;
    stateRef.current.subscribed = true;
    try {
      await sendWsWithAck({ type: "settings.assistant.subscribe", context: latest.current.context }, 8000);
      if (!stateRef.current.pendingSend) setError(null);
    } catch (err) { fail(err, t("加载设置对话失败", "Failed to load settings conversation")); }
  }, [connected, sendWsWithAck, setError]);
  useEffect(() => { if (enabled || stateRef.current.subscribed) void subscribe(); }, [enabled, subscribe]);
  useEffect(() => {
    if (connected && (stateRef.current.subscribed || !enabled)) sendWs({ type: "settings.assistant.context", context });
  }, [context, connected, enabled, sendWs]);
  useEffect(() => {
    const reg = ++stateRef.current.pageReg;
    return () => queueMicrotask(() => {
      if (reg === stateRef.current.pageReg && stateRef.current.subscribed) {
        sendWs({
          type: "settings.assistant.context",
          context: { ...latest.current.context, active: false, pageGeneration: stateRef.current.pageScope.generation + 1 },
        });
      }
    });
  }, [sendWs]);

  const dispatch = async (message: SendMsg) => {
    patchOp({ sending: true });
    setError(null);
    try {
      await sendWsWithAck(message);
      setDraft((cur) => (cur.trim() === message.content ? "" : cur));
      const sentIds = new Set(message.attachments?.map((i) => i.id));
      for (const item of latest.current.attachments) {
        if (item.attachment && sentIds.has(item.attachment.id)) att.removeAttachment(ATT_KEY, item.localId);
      }
      sr.pendingSend = null;
      patchOp({ unconfirmed: false });
      setSetupCompletion((cur) => (message.requestId === `settings-input-completed-${cur?.request.id}` ? null : cur));
      return true;
    } catch (err) {
      const unknown = isDisc(err);
      patchOp({ unconfirmed: unknown });
      if (!unknown) sr.pendingSend = null;
      setError(unknown ? t("消息接收状态待确认，草稿已保留。", "Message receipt is unconfirmed. Your draft is preserved.") : errText(err, t("发送失败", "Failed to send")));
      return false;
    } finally { patchOp({ sending: false }); }
  };
  const sendMsg = (msg: SendMsg) => {
    sr.pendingSend = msg;
    return dispatch(msg);
  };
  const send = async (content?: string, selectedTarget?: Ctx["target"] | null) => {
    const text = (content ?? draft).trim();
    const files = content === undefined ? latest.current.attachments : [];
    if (files.some((i) => i.status !== "ready" || !i.attachment)) return;
    const uploaded = uploadedOf(files);
    if ((!text && !uploaded.length) || op.sending || op.switching || snapshot.live.busy || sr.pendingSend) return;
    if (!connected) return setError(t("与中枢连接已断开，草稿已保留。", "Disconnected from the hub. Your draft is preserved."));
    if (content !== undefined && content !== draft) setDraft((cur) => (cur.trim() ? cur : text));
    await sendMsg({
      type: "settings.assistant.send", content: text, expectedTopicId: snapshot.topicId, ...(uploaded.length ? { attachments: uploaded } : {}),
      context: selectedTarget === undefined ? latest.current.context : { ...latest.current.context, target: selectedTarget ?? undefined },
      requestId: generateClientId("settings-send"),
    });
  };
  const restoreInput = (message: ChatDisplayItem) => {
    setDraft(message.text);
    const existing = new Set(uploadedOf(latest.current.attachments).map((a) => a.id));
    att.restoreAttachments(ATT_KEY, (message.attachments ?? []).filter((i) => !existing.has(i.id)).map((a) => ({
      localId: `settings-restore-${a.id}`, status: "ready", name: a.name, mimeType: a.mimeType, size: a.size, kind: a.kind, attachment: a,
    })));
  };
  const sendSetupCompletion = async (request: SetupInputRequest): Promise<"sent" | "busy" | "failed"> => {
    setSetupCompletion({ request, sending: false });
    const l = latest.current;
    if (l.sending || l.busy || sr.pendingSend) return "busy";
    if (!l.connected) return "failed";
    setSetupCompletion({ request, sending: true });
    const sent = await sendMsg({
      type: "settings.assistant.send", expectedTopicId: snapshot.topicId,
      content: "密钥已保存，请继续配置这项能力。",
      context: { ...l.context, module: "capabilities", target: { kind: "capability", id: request.capabilityId } },
      requestId: `settings-input-completed-${request.id}`,
    });
    if (!sent) {
      setSetupCompletion((cur) => (cur?.request.id === request.id
        ? { request, sending: false, error: t("继续配置未完成，请重试。", "Setup did not finish. Try again.") } : cur));
    }
    return sent ? "sent" : "failed";
  };
  const retrySend = async () => {
    const p = sr.pendingSend;
    if (!connected || op.sending || !p) return;
    const { hasUnsavedChanges: d, appearance: a, appearanceCustomization: c, active, pageGeneration: g } = latest.current.context;
    await dispatch({ ...p, context: { ...p.context, hasUnsavedChanges: d, appearance: a, appearanceCustomization: c, active, pageGeneration: g } });
  };
  const abort = async () => {
    setError(null);
    try { await sendWsWithAck({ type: "settings.assistant.abort", expectedTopicId: snapshot.topicId }); }
    catch (err) { fail(err, t("操作失败", "Operation failed")); }
  };
  const changeConv = async (change: ConvChange) => {
    if (!connected || op.switching || op.sending || snapshot.live.busy || op.pendingActionId || sr.pendingSend) return false;
    patchOp({ switching: true });
    setError(null);
    try {
      await sendWsWithAck({ ...change, expectedTopicId: snapshot.topicId });
      if (change.type !== "settings.assistant.delete" || change.topicId === snapshot.topicId) onClearTarget?.();
      return true;
    } catch (err) {
      fail(err, change.type === "settings.assistant.delete"
        ? t("删除设置对话失败", "Failed to delete settings conversation") : t("切换设置对话失败", "Failed to switch settings conversation"));
      return false;
    } finally { patchOp({ switching: false }); }
  };
  const ackAction = (actionId: string, decision: Decision, err?: string) => latest.current.sendWsWithAck({
    type: "settings.assistant.action", actionId, decision, clientId, expectedTopicId: snapshot.topicId, ...(err ? { error: err } : {}),
  }, decision === "confirm" || decision === "undo" ? SETTINGS_OWNER_REVIEW_TIMEOUT_MS + 15_000 : undefined);

  const decide = async (action: Act, decision: Decision): Promise<boolean> => {
    if (op.pendingActionId) return false;
    patchOp({ pendingActionId: action.id });
    setError(null);
    let appUndo: [AppMode, AppMode] | undefined;
    let customUndo: [Ctx["appearanceCustomization"], Ctx["appearanceCustomization"]] | undefined;
    try {
      if (action.kind === "appearance-customization") {
        guard(action.clientId !== clientId, "请在发起定制的窗口操作。", "Use the window where this customization was requested.");
        const cur = getAppearanceCustomization();
        const prevC = action.previousCustomization ?? null;
        if (decision === "undo") {
          guard(!eqJson(cur, action.customization) && !eqJson(cur, prevC), "外观已再次修改，请重新生成方案。", "Appearance changed again. Generate a new proposal.");
          customUndo = [cur, prevC];
          setAppearanceCustomization(prevC);
        } else {
          guard(decision === "client-applied" && !eqJson(cur, action.customization),
            "当前外观与待确认方案不同，请重新生成方案。", "The current appearance differs from this proposal. Generate a new proposal.");
        }
      }
      if (action.kind === "appearance" && decision === "undo") {
        const prev = resolveSettingsAppearanceUndo(action, appearance, clientId);
        if (appearance !== prev) {
          appUndo = [appearance, prev];
          latest.current.appearance = prev;
          setMode(prev);
        }
      }
      if (action.clientOperation && decision === "confirm") {
        guard(Boolean(action.clientId && action.clientId !== clientId),
          "请在发起请求的客户端窗口操作。", "Confirm this action in the client window where it was requested.");
        try { await ackAction(action.id, decision); }
        catch (ackErr) { if (action.clientOperation !== "join-device" || !isDisc(ackErr)) throw ackErr; }
        if (action.clientOperation === "join-device") await waitForDeviceRole(action.id, "joined");
        else await deviceApi.leave();
        return true;
      }
      await ackAction(action.id, decision);
      return true;
    } catch (err) {
      if (err instanceof KuloApiError && err.code === "settings_owner_cancelled") return true;
      if (customUndo && !isDisc(err) && eqJson(getAppearanceCustomization(), customUndo[1])) setAppearanceCustomization(customUndo[0] ?? null);
      if (appUndo && !isDisc(err) && latest.current.appearance === appUndo[1]) {
        latest.current.appearance = appUndo[0];
        setMode(appUndo[0]);
      }
      setError(action.kind === "appearance" && decision === "undo" && isDisc(err)
        ? t("当前窗口已撤销外观修改，结果同步待确认，请重连后再次点击撤销。",
            "Appearance changes were undone in this window. Reconnect and click Undo again to confirm synchronization.")
        : errText(err, t("执行设置操作失败", "Failed to apply settings action")));
      return false;
    } finally { patchOp({ pendingActionId: null }); }
  };

  useEffect(() => {
    if (!connected) return;
    for (const action of snapshot.actions) {
      if (!canExecuteSettingsClientAction(action, clientId) || stateRef.current.clientActions.has(action.id)) continue;
      if (action.kind === "navigate" && !enabled && !action.fromMainChat) continue;
      stateRef.current.clientActions.add(action.id);
      void (async () => {
        let failure: string | undefined;
        try {
          if (action.kind === "appearance") {
            guard(!action.appearance, "缺少外观模式。", "Appearance mode missing.");
            guard(appearance !== action.appearance && appearance !== action.previousAppearance,
              "外观已再次修改，请重新提出设置要求。", "Appearance changed again. Submit a new settings request.");
            setMode(action.appearance!);
          } else {
            guard(!action.module, "缺少目标设置页。", "Target settings page missing.");
            await latest.current.onNavigate({ id: action.id, module: action.module!, intent: action.intent });
          }
        } catch (err) { failure = errText(err, t("执行浏览器操作失败", "Browser action failed")); }
        try {
          await ackAction(action.id, failure ? "client-failed" : "client-applied", failure);
          if (failure) setError(failure);
        } catch (err) {
          stateRef.current.clientActions.delete(action.id);
          fail(err, t("操作结果同步失败，请重连后重试。", "Failed to synchronize the result. Reconnect and try again."));
        }
      })();
    }
  }, [snapshot.actions, snapshot.topicId, connected, enabled, clientId, appearance, setMode, setError]);

  return {
    draft, setDraft, attachments, restoreInput, clientId, appearance, resolvedAppearance, localAppearance, target, focusRequest,
    sending: op.sending, switchingConversation: op.switching, pendingActionId: op.pendingActionId, unconfirmedSend: op.unconfirmed,
    clearTarget: onClearTarget, send, retrySend, subscribe, abort, sendSetupCompletion, setupCompletion, decide, navigate: onNavigate,
    enqueueFiles: (files) => att.enqueueFiles(ATT_KEY, files), removeAttachment: (id) => att.removeAttachment(ATT_KEY, id),
    retryAttachment: (id) => att.retryAttachment(ATT_KEY, id), cancelAttachment: (id) => att.cancelAttachment(ATT_KEY, id),
    createConversation: () => changeConv({ type: "settings.assistant.new" }),
    selectConversation: (topicId) => changeConv({ type: "settings.assistant.select", topicId }),
    deleteConversation: (topicId) => changeConv({ type: "settings.assistant.delete", topicId }),
    changeAppearance: (next) => {
      setLocalAppearance({ appearance: next, previous: appearance });
      setMode(next);
    },
    undoLocalAppearance: () => {
      if (!localAppearance) return;
      if (appearance !== localAppearance.appearance) return setError(t("外观已再次修改，请直接选择需要的模式。", "Appearance changed again. Select the mode you want."));
      setMode(localAppearance.previous);
      setLocalAppearance(null);
    },
  };
}
