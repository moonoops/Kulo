import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as P from "@kulo/protocol";
import { parseCodexRateLimitsSnapshot, quotaStatus, runQuotaProbe } from "./external-agent-quota.js";
import * as R from "./external-agent-rpc.js";
import { CodexTurnUsage } from "./external-agent-usage.js";
import { approvedAgentEnv, attachDriverPipe, augmentedNativePath, createExternalPipeFactory, externalRuntimePaths, headersMap, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { prependKuloInstructions, resolveDriverImages } from "./external-agent-validation.js";
import { buildThreePlaneTurnPrompt } from "./main-brain-turn-context.js";
import { MAIN_BRAIN_MCP_SERVER_NAME, type MainBrainMcpServer } from "./loopback-mcp-server.js";
import { checkCodexToolMode, codexMcpApprovals, codexServerName, managedCodexServer } from "./codex-mcp.js";
import { supportsLargeMcpReply } from "./mcp-delivery.js";
import { writeFileExclusive } from "./host-layout.js";
import { hasForbiddenPosixPermissions, isOwnerMismatch } from "./platform-fs.js";

const { arr, asObj, asStr, defined, trim } = R;
const REASONING_EV = new Set(["item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/reasoning/summaryPartAdded"]);
const EXEC_EV = new Set(["item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/plan/delta", "turn/plan/updated", "turn/diff/updated"]);
const UNSUPPORTED_MCP_FIELD = /\b(?:unknown|unsupported) (?:field|key|option)\s*[:=]?\s*[`'"]?(?:[\w.-]+\.)?(?:omit_tools_from|output_token_limit|enabled_tools)\b/i;

// Only account/read's canonical identity is suitable. Never infer it from an email, plan or API key.
const isNativeAccountId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_:-]{1,256}$/.test(v);
function accountReference(ctx: ExternalDriverContext, snapshot: R.RpcValue): string | undefined {
  const { userId, workspaceRouting } = snapshot;
  if (!ctx.accountRefDir || asObj(snapshot.account).type !== "chatgpt" || !isNativeAccountId(userId)) return;
  const workspace = asObj(workspaceRouting).chatgptAccountId;
  if (workspaceRouting != null && !isNativeAccountId(workspace)) return;
  try {
    const dir = fs.lstatSync(ctx.accountRefDir);
    if (!dir.isDirectory() || isOwnerMismatch(dir) || hasForbiddenPosixPermissions(dir)) return;
    const name = path.join(ctx.accountRefDir, ".codex-account-key");
    // Publish complete bytes once, then read the winning key even when two Env instances initialize concurrently.
    if (!fs.lstatSync(name, { throwIfNoEntry: false })) writeFileExclusive(name, randomBytes(32).toString("hex"));
    const file = fs.lstatSync(name);
    if (!file.isFile()) return;
    const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || file.dev !== st.dev || file.ino !== st.ino || st.size !== 64 || isOwnerMismatch(st) || hasForbiddenPosixPermissions(st)) return;
      const key = fs.readFileSync(fd, "utf8");
      if (!/^[0-9a-f]{64}$/.test(key)) return;
      return createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(["codex", ctx.binding.envId, userId, workspace])).digest("hex");
    } finally { fs.closeSync(fd); }
  } catch { return undefined; } // An unreadable keystore disables exact selection without blocking a normal probe.
}

class ModelVerificationError extends Error {}
class MissingCodexThread extends Error {}

async function askCodexQuestions(ctx: ExternalDriverContext, params: R.RpcValue, requestId: string | number) {
  const raw = arr(params.questions);
  if (!ctx.clarification || !raw.length || raw.length > 8 ||
    !(R.V.clean(256)(requestId) || Number.isSafeInteger(requestId))) throw new Error("Codex clarification unavailable");
  const seen = new Set<string>();
  const questions = raw.map((item) => {
    const q = asObj(item);
    const id = asStr(q.id), header = asStr(q.header), question = asStr(q.question);
    if (!R.V.clean(160)(id) || R.FORBIDDEN.has(id) || seen.has(id) || q.isSecret === true ||
      !question.trim() || question.length > 4000 || header.length > 240 ||
      (q.options != null && !Array.isArray(q.options)) || arr(q.options).length > 40) throw new Error("Unsupported Codex question");
    seen.add(id);
    const options = arr(q.options).map((item) => {
      const opt = asObj(item), label = asStr(opt.label), description = asStr(opt.description);
      if (!label.trim() || label.length > 240 || description.length > 600) throw new Error("Invalid Codex question option");
      return { label, description };
    });
    return { id, header, question, isOther: q.isOther === true, options };
  });
  const request = { id: "input:" + randomUUID(), requestId, questions };
  const reply = await ctx.clarification(request);
  if (!reply || !P.validClarificationAnswers(request, reply)) throw new Error("Codex question cancelled or expired");
  ctx.assertWorkspace?.();
  return { answers: Object.fromEntries(questions.map((q) => {
    const a = reply.find((a) => a.questionId === q.id)!;
    const answers = a.optionIndex === undefined ? [] : [q.options[a.optionIndex]!.label];
    if (a.text !== undefined) answers.push(a.text);
    return [q.id, { answers }];
  })) };
}

async function initCodexRpc(rpc: R.ExternalAgentRpc, ms?: number): Promise<void> {
  await rpc.call("initialize", { clientInfo: { name: "kulo", version: P.KULO_VERSION }, capabilities: { experimentalApi: true } }, ms);
  rpc.notify("initialized", {});
}
function requestsWritePerms(perms: unknown): boolean {
  const root = asObj(perms);
  const fsP = asObj(root.fileSystem ?? root.filesystem ?? root.fs);
  return (Array.isArray(fsP.write) && fsP.write.length > 0) || (Array.isArray(root.writableRoots) && root.writableRoots.length > 0) ||
    root.write === true || fsP.write === true || Object.keys(fsP).some((k) => /write|modify|delete|create/i.test(k));
}
type LoopbackTools = { server: MainBrainMcpServer["server"]; enabled: readonly string[] };
function buildThreadConfig(
  servers: ExternalDriverContext["servers"], withGrace: boolean, loopback?: LoopbackTools, managed?: ExternalDriverContext["managedMcp"],
): Record<string, unknown> | undefined {
  if (!servers.length) return;
  return {
    ...Object.fromEntries(servers.map(s => {
      const direct = s === managed?.server && managed.delivery?.enhanced ? managed.enabledTools : undefined;
      const large = direct?.filter(supportsLargeMcpReply) ?? [];
      // Only the pre-existing, verified isolated-chat scope can set approval_mode.
      const approved = s === loopback?.server
        ? ["kulo_dispatch", "kulo_watch"].filter(name => loopback.enabled.includes(name) && (!managed || managed.enabledTools.includes(name)))
        : [];
      const names = [...new Set([...approved, ...large])];
      return [`mcp_servers.${codexServerName(s.name)}`, {
        enabled: true, url: s.url, http_headers: headersMap(s),
        ...(direct && { omit_tools_from: ["code_mode", "deferred"], enabled_tools: direct }),
        ...(names.length && { tools: Object.fromEntries(names.map(name => [name, {
          ...(approved.includes(name) && { approval_mode: "approve" }),
          ...(large.includes(name) && { output_token_limit: 32_768 }),
        }])) }),
      }];
    })),
    ...(withGrace ? { mcp_optional_startup_grace_ms: 10_000 } : {}),
  };
}
function parseServiceTiers(v: R.RpcValue): P.ExternalAgentServiceTierInfo[] {
  const byId = new Map<string, P.ExternalAgentServiceTierInfo>();
  for (const x of arr(v.serviceTiers)) {
    const r = asObj(x);
    const id = trim(r.id);
    if (id && !byId.has(id)) byId.set(id, defined({ id, name: trim(r.name), description: trim(r.description) }));
  }
  for (const x of arr(v.additionalSpeedTiers)) {
    const id = trim(x);
    if (id && !byId.has(id)) byId.set(id, { id });
  }
  return [...byId.values()];
}
function assertServiceTier(model: R.RpcValue | undefined, tier?: string): void {
  if (!tier || !model || tier === "default") return;
  const tiers = parseServiceTiers(model);
  if (tiers.length && !tiers.some((t) => t.id === tier)) throw new Error("Selected service tier is not advertised by Codex");
}

export async function connectCodex(
  ctx: ExternalDriverContext & { loopback?: LoopbackTools }, probe = false,
): Promise<{ driver: ExternalDriver; models: P.ExternalAgentModelInfo[]; authenticated: boolean | null; accountRef?: string }> {
  const { cwd, modelId, modelRequirement: required, thinkingLevel, serviceTier, servers, event, activity, complete } = ctx;
  if (required && (probe || required.modelId !== modelId || !P.isExactModelId(modelId) || !P.isExternalAccountRef(required.accountRef))) {
    throw new ModelVerificationError("Invalid exact Codex model requirement");
  }
  const isResuming = Boolean(ctx.sessionId);
  const ro = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  const managed = managedCodexServer(ctx, probe);
  const loopback = required && ro && ctx.noLocalClient && ctx.warmPosture === "isolated_brain" &&
    servers.length === 1 && ctx.loopback?.server.name === MAIN_BRAIN_MCP_SERVER_NAME &&
    ctx.loopback.server === servers[0] && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(ctx.loopback.server.url)
      ? ctx.loopback : undefined;
  const dispatch = loopback?.enabled.includes("kulo_dispatch") && loopback.server;
  if (ctx.connectionCheck && isResuming) throw new Error("连接测试不能续接已有会话。");
  const usage = new CodexTurnUsage();
  // One Codex turn can include a progress message before each tool call.
  // Only a delta for the same item supersedes its completed text.
  const commentary = new Set<string>(), streamed = new Set<string>();
  let currentMessage = "";
  const st = {
    sid: ctx.sessionId, turnId: undefined as string | undefined, confirmedTurnId: undefined as string | undefined,
    dispatchDenied: false, dispatchSucceeded: false,
    submitted: false, closed: false, cancelReq: false, pendingInt: false, permCancel: false, sawOut: false,
  };
  const approvals = managed && codexMcpApprovals(ctx, managed, st);
  let startingTurn: Promise<R.RpcValue> | undefined;
  const flushInt = () => {
    if (!st.pendingInt || !st.sid || !st.turnId || st.closed) return;
    st.pendingInt = false;
    void rpc.call("turn/interrupt", { threadId: st.sid, turnId: st.turnId }).catch(() => {});
  };
  const rpc = new R.ExternalAgentRpc({
    request: async (method, p, id) => {
      if (method === "mcpServer/elicitation/request") {
        // A response and the first tool events can be decoded in one pipe read.
        if (startingTurn && !st.confirmedTurnId) await startingTurn;
        const allow = approvals && await approvals.approve(p, id);
        return { action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null };
      }
      const askPerm = (key: string, title: string, choices: Array<{ id: string; label: string }>) =>
        ctx.permission(`codex:${R.sha256(key)}`, title, choices, undefined, { requestHash: R.sha256(JSON.stringify([method, p])) });
      if (required && !st.submitted) throw new ModelVerificationError("Codex model verification is pending");
      if (p.threadId && p.threadId !== st.sid) throw new Error("Stale Codex thread");
      if (method === "item/fileChange/requestApproval" && ro) {
        event("state", "Denied file change in read-only mode");
        return { decision: "decline" };
      }
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
        const decs = Array.isArray(p.availableDecisions) ? p.availableDecisions : ["accept", "acceptForSession", "decline", "cancel"];
        const ch = decs.map((d, i) => ({ id: String(i), label: typeof d === "string" ? d : JSON.stringify(d) }));
        const c = await askPerm(String(id), asStr(p.reason) || asStr(p.command) || "Codex approval", ch);
        const idx = ch.findIndex((x) => x.id === c);
        if (idx < 0) {
          st.permCancel = true;
          throw new Error("Codex approval cancelled");
        }
        if (decs[idx] === "decline" || decs[idx] === "cancel") st.permCancel = true;
        return { decision: decs[idx] };
      }
      if (method === "item/permissions/requestApproval") {
        if (ro && requestsWritePerms(p.permissions)) {
          event("state", "Denied write escalation in read-only mode");
          return { permissions: {}, scope: "turn" };
        }
        const c = await askPerm(String(id), asStr(p.reason) || JSON.stringify(p.permissions), [
          { id: "turn", label: "Allow for this turn" }, { id: "session", label: "Allow for this session" }, { id: "deny", label: "Reject" },
        ]);
        const ok = c === "turn" || c === "session";
        if (!ok) st.permCancel = true;
        return { permissions: ok ? p.permissions : {}, scope: c === "session" ? "session" : "turn" };
      }
      if (method === "item/tool/requestUserInput") {
        if (!st.submitted || !st.sid || p.threadId !== st.sid || (p.turnId && st.turnId && p.turnId !== st.turnId)) throw new Error("Stale Codex question");
        return askCodexQuestions(ctx, p, id);
      }
      throw new Error("Unsupported Codex request");
    },
    notification: (method, p) => {
      if (required && !st.submitted) return;
      if (p.threadId && p.threadId !== st.sid) return;
      approvals?.observe(method, p);
      if (method === "thread/tokenUsage/updated") {
        if (st.submitted && st.sid && p.threadId === st.sid && (!st.turnId || st.turnId === p.turnId)) {
          usage.observe(asStr(p.turnId), p.tokenUsage);
        }
      } else if (method === "item/agentMessage/delta") {
        const id = asStr(p.itemId) || currentMessage;
        const d = asStr(p.delta);
        if (!d) return;
        st.sawOut = true;
        streamed.add(id);
        if (commentary.has(id)) { activity?.("Working..."); return; }
        event("message", d);
      } else if (REASONING_EV.has(method)) activity?.("Reasoning...");
      else if (EXEC_EV.has(method)) activity?.("Executing...");
      else if (method === "item/started" || method === "item/completed") {
        const item = asObj(p.item);
        if (dispatch && method === "item/completed" && item.type === "mcpToolCall" &&
          item.server === dispatch.name && item.tool === "kulo_dispatch" && (!st.turnId || !p.turnId || p.turnId === st.turnId)) {
          if (item.status === "completed") st.dispatchSucceeded = true;
          if (item.status === "failed" && /MCP tool call requires approval/i.test(asStr(asObj(item.error).message))) {
            st.dispatchDenied = true;
          }
        }
        if (item.type !== "agentMessage") {
          st.sawOut = true;
          event("tool", asStr(item.type) || "Tool update");
        } else if (method === "item/started") {
          currentMessage = asStr(item.id);
          if (item.phase === "commentary") commentary.add(currentMessage);
        } else {
          const id = asStr(item.id) || currentMessage;
          if (id === currentMessage) currentMessage = "";
          const progress = commentary.delete(id);
          if (streamed.delete(id) || progress || item.phase === "commentary") return;
          const fb = asStr(item.text) || arr(item.content).map((x) => {
            const r = asObj(x);
            return r.type === "text" || r.type === "output_text" ? asStr(r.text) : "";
          }).join("");
          if (fb) {
            st.sawOut = true;
            event("message", fb);
          }
        }
      } else if (method === "turn/started") {
        if (st.confirmedTurnId && asObj(p.turn).id !== st.confirmedTurnId) return;
        commentary.clear();
        streamed.clear();
        currentMessage = "";
        st.turnId = asStr(asObj(p.turn).id) || st.turnId;
        flushInt();
      } else if (method === "turn/completed") {
        const turn = asObj(p.turn);
        if (st.confirmedTurnId && turn.id && turn.id !== st.confirmedTurnId) return;
        const turnId = asStr(turn.id) || st.turnId;
        const reported = turnId && (!st.turnId || st.turnId === turnId) && usage.get(turnId);
        if (reported && st.sid && !st.closed) ctx.tokenUsage?.(reported, st.sid);
        const status = asStr(turn.status);
        const err = asStr(asObj(turn.error).message) || undefined;
        if (status === "completed" && st.dispatchDenied && !st.dispatchSucceeded) {
          complete("failed", "codex_dispatch_approval_required");
        } else if (status === "completed") complete("completed", err);
        else if (status === "interrupted") {
          const [outcome, msg] = R.resolveCancelOutcome(
            st.cancelReq, st.permCancel, st.sawOut, err,
            "Codex turn was interrupted mid-execution without a cancel request",
            "Codex turn was interrupted without a cancel request",
          );
          complete(outcome, msg);
        } else complete("failed", err);
        driver.close();
      } else if (method === "account/rateLimits/updated") {
        const snap = parseCodexRateLimitsSnapshot(p, { source: "passive_run" });
        if (snap) ctx.quota?.(snap);
      } else if (method === "error" && p.willRetry !== true) event("error", asStr(asObj(p.error).message) || "Codex error");
    },
    failed: (err) => { if (!st.closed && st.submitted) complete("uncertain", err.message); },
  });
  if (required) {
    const version = await R.readExternalVersion(ctx.executable, augmentedNativePath(process.env.PATH ?? ""));
    if (!version || version !== required.version) throw new ModelVerificationError("Codex version changed or unavailable");
  }
  // These overrides apply only to this isolated process. Never let a chat
  // read from or contribute to the signed-in coding client's memory store.
  const launchArgs = ctx.noLocalClient ? [
    "app-server", "-c", "mcp_servers={}", "-c", 'sandbox_mode="read-only"',
    "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false",
    "-c", 'personality="none"', "-c", "project_doc_max_bytes=0",
  ] : ["app-server"];
  const pipe = await attachDriverPipe(ctx, launchArgs, ro, rpc, required ? (log) => {
    if (st.submitted) event("error", log);
  } : undefined);
  const driver: ExternalDriver = {
    cancel: async () => {
      st.cancelReq = true;
      if (st.sid && st.turnId) await rpc.call("turn/interrupt", { threadId: st.sid, turnId: st.turnId });
      else st.pendingInt = true;
    },
    close: () => {
      st.closed = true;
      rpc.close();
    },
    cleanup: () => R.cleanupPipe(pipe),
  };
  try {
    await initCodexRpc(rpc);
    const readAccount = () => rpc.call("account/read", { refreshToken: false }).catch(() => ({} as R.RpcValue));
    const [modelRes, account] = probe || required
      ? await Promise.all([rpc.call("model/list", {}), readAccount()])
      : [modelId || thinkingLevel || serviceTier ? await rpc.call("model/list", {}) : {}, {}];
    const accountRef = accountReference(ctx, account);
    if (required && accountRef !== required.accountRef) throw new ModelVerificationError("Codex account changed or unavailable");
    const catalog = arr(modelRes.data).map(asObj);
    if (required) {
      const matches = catalog.filter((v) => v.id === required.modelId || v.model === required.modelId);
      const record = matches[0];
      if (matches.length !== 1 || record?.id !== required.modelId || (record.model !== undefined && record.model !== required.modelId)) {
        throw new ModelVerificationError("Exact model is missing or ambiguous in the Codex catalog");
      }
    }
    const models: P.ExternalAgentModelInfo[] = catalog.filter((v) => typeof v.id === "string").map((v) => {
      const efforts = [...new Set(arr(v.supportedReasoningEfforts).map((i) => asStr(asObj(i).reasoningEffort)).filter(Boolean))];
      const tiers = parseServiceTiers(v);
      return defined({
        id: asStr(v.model) || asStr(v.id), name: asStr(v.displayName) || asStr(v.id),
        efforts: efforts.length ? efforts : undefined, serviceTiers: tiers.length ? tiers : undefined,
        defaultServiceTier: trim(v.defaultServiceTier), isDefault: v.isDefault === true || undefined,
      });
    });
    const authenticated = probe ? Boolean(asObj(account).account || approvedAgentEnv("codex").OPENAI_API_KEY) : null;
    if (modelId && models.length && !models.some((m) => m.id === modelId)) throw new Error("Selected model is not advertised by Codex");
    if (!probe) {
      const findModel = (id?: unknown) => catalog.find((v) => (v.model ?? v.id) === id) ?? (!modelId ? catalog.find((v) => v.isDefault) : undefined);
      assertServiceTier(findModel(modelId), serviceTier);
      const openThread = async (grace: boolean) => {
        ctx.assertWorkspace?.();
        return rpc.call(st.sid ? "thread/resume" : "thread/start", defined({
          threadId: st.sid || undefined, cwd, model: modelId || undefined, serviceTier: serviceTier || undefined,
          baseInstructions: ctx.noLocalClient && ctx.threePlaneTurn
            ? "Use the current name and profile supplied by the chat host. Leave unspecified traits and duties unset. Respect tool permissions and keep private context confidential."
            : undefined,
          ephemeral: ctx.connectionCheck || undefined, config: buildThreadConfig(servers, grace, loopback, managed),
        })).catch((err: unknown) => {
          // Only an explicit missing thread on resume can use the Hub's
          // pre-submission recovery. Never relay the provider's raw error.
          if (isResuming && /\b(?:no rollout found for thread|thread not found|thread [\w-]+ (?:not found|does not exist))\b/i.test(R.errMsg(err, ""))) {
            throw new MissingCodexThread("session_not_found");
          }
          throw err;
        });
      };
      let thread: R.RpcValue;
      let grace = true;
      for (;;) {
        try {
          thread = await openThread(grace);
          break;
        } catch (err) {
          const code = R.errCode(err);
          const msg = R.errMsg(err, String(err));
          if (managed?.delivery?.enhanced && UNSUPPORTED_MCP_FIELD.test(msg)) {
            managed.delivery.downgrade();
          } else if (grace && servers.length && (code === -32600 || code === -32602 || /failed to load configuration|mcp_optional_startup_grace_ms|invalid params/i.test(msg))) {
            grace = false;
          } else throw err;
        }
      }
      if (ctx.connectionCheck && (asObj(thread.thread).ephemeral !== true || asObj(thread.thread).path != null)) {
        throw new ModelVerificationError("Codex 未确认临时会话，已停止连接测试。");
      }
      const confirmed = required ? asStr(thread.model) : undefined;
      if (required && confirmed !== required.modelId) throw new ModelVerificationError("Codex did not confirm the exact model");
      const sel = findModel(confirmed ?? modelId ?? thread.model);
      if (thinkingLevel && (!sel || !arr(sel.supportedReasoningEfforts).some((v) => asObj(v).reasoningEffort === thinkingLevel))) {
        throw new Error("Selected thinking level is not advertised by Codex");
      }
      assertServiceTier(sel, serviceTier);
      st.sid = asStr(asObj(thread.thread).id);
      if ((required || managed) && ctx.sessionId && st.sid !== ctx.sessionId) throw new ModelVerificationError("Codex resumed a different thread");
      if (!st.sid) throw new Error("Codex returned no thread ID");
      await checkCodexToolMode(rpc, st.sid, managed);
      if (required && accountReference(ctx, await readAccount()) !== required.accountRef) {
        throw new ModelVerificationError("Codex account changed while opening the thread");
      }
      ctx.assertWorkspace?.();
      if (!ctx.connectionCheck) ctx.session(st.sid);
      const text = ctx.threePlaneTurn ? buildThreePlaneTurnPrompt(ctx.threePlaneTurn)
        : isResuming ? ctx.prompt : prependKuloInstructions(ctx.developerInstructions, ctx.prompt);
      const imgs = resolveDriverImages(ctx, 10 * 1024 * 1024, 40 * 1024 * 1024, false);
      ctx.observe?.({ version: required?.version, modelId: thread.model, accountRef: required?.accountRef, sentImages: !!imgs.length });
      ctx.submitted(confirmed);
      st.submitted = true;
      startingTurn = rpc.call("turn/start", defined({
        threadId: st.sid, cwd,
        input: [{ type: "text", text, text_elements: [] }, ...imgs.map((i) => ({ type: "localImage", path: i.path }))],
        model: modelId || undefined, effort: thinkingLevel || undefined, serviceTier: serviceTier || undefined,
        sandboxPolicy: ro ? { type: "readOnly" } : undefined,
      }));
      const turn = await startingTurn;
      st.confirmedTurnId = asStr(asObj(turn.turn).id) || undefined;
      st.turnId = st.confirmedTurnId || st.turnId;
      flushInt();
    }
    return defined({ driver, models, authenticated, accountRef: probe ? accountRef : undefined });
  } catch (err) {
    driver.close();
    if (required && !st.submitted && !(err instanceof ModelVerificationError || err instanceof MissingCodexThread)) throw new ModelVerificationError("Codex exact model verification failed before submission");
    throw err;
  }
}

export function probeCodexQuota(o: {
  executable: string; cwd: string; controlRoot: string; pipeFactory?: R.ExternalAgentPipeFactory;
  signal?: AbortSignal; timeoutMs?: number; redact?: (v: string) => string;
}): Promise<P.ExternalAgentQuotaProbeResult> {
  return runQuotaProbe("codex", o.signal, o.redact, "Codex quota failed", () => {
    const pipeFactory = o.pipeFactory ?? createExternalPipeFactory({ controlRoot: o.controlRoot, kind: "codex" });
    return R.withRpcProbeSession(
      { executable: o.executable, args: ["app-server", "-c", "mcp_servers={}"], cwd: o.cwd, runtimePaths: externalRuntimePaths(o.executable), pipeFactory, timeoutMs: o.timeoutMs ?? 8_000, signal: o.signal },
      async (rpc, rem) => {
        await initCodexRpc(rpc, rem());
        const acct = asObj((await rpc.call("account/read", { refreshToken: false }, rem()).catch(() => ({} as R.RpcValue))).account);
        const type = asStr(acct.type);
        if (!type) return quotaStatus("codex", approvedAgentEnv("codex").OPENAI_API_KEY ? "api_key_billing" : "unauthenticated");
        if (type !== "chatgpt") return quotaStatus("codex", "api_key_billing");
        let resp: R.RpcValue;
        try {
          resp = await rpc.call("account/rateLimits/read", { excludeResetCreditDetails: true }, rem());
        } catch (err) {
          if (R.errCode(err) === -32602 || /-32602|invalid params/i.test(R.errMsg(err, String(err)))) resp = await rpc.call("account/rateLimits/read", {}, rem());
          else throw err;
        }
        return parseCodexRateLimitsSnapshot(resp, { source: "live", fetchedAt: Date.now(), accountPlanType: acct.planType }) ?? quotaStatus("codex", "unavailable", "Codex returned no quota buckets");
      },
    );
  });
}
