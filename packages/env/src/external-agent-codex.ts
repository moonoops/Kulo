import { KULO_VERSION, type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult, type ExternalAgentServiceTierInfo } from "@kulo/protocol";
import { parseCodexRateLimitsSnapshot, quotaStatus, sanitizeQuotaError } from "./external-agent-quota.js";
import { asObj, asStr, cleanupPipe, errCode, errMsg, ExternalAgentRpc, resolveCancelOutcome, sha256, withRpcProbeSession, type ExternalAgentPipeFactory, type RpcValue } from "./external-agent-rpc.js";
import { approvedAgentEnv, attachDriverPipe, createExternalPipeFactory, externalRuntimePaths, headersMap, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { prependKuloInstructions, resolveDriverImages } from "./external-agent-validation.js";

const REASONING_EV = new Set(["item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/reasoning/summaryPartAdded"]);
const EXEC_EV = new Set(["item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/plan/delta", "turn/plan/updated", "turn/diff/updated"]);

async function initCodexRpc(rpc: ExternalAgentRpc, timeoutMs?: number): Promise<void> {
  await rpc.call("initialize", { clientInfo: { name: "kulo", version: KULO_VERSION }, capabilities: { experimentalApi: true } }, timeoutMs);
  rpc.notify("initialized", {});
}

function requestsWritePerms(permissions: unknown): boolean {
  const root = asObj(permissions), fsP = asObj(root.fileSystem ?? root.filesystem ?? root.fs);
  return (Array.isArray(fsP.write) && fsP.write.length > 0) || (Array.isArray(root.writableRoots) && root.writableRoots.length > 0) ||
    root.write === true || fsP.write === true || Object.keys(fsP).some((k) => /write|modify|delete|create/i.test(k));
}

function buildThreadConfig(servers: ExternalDriverContext["servers"], withGrace: boolean): Record<string, unknown> | undefined {
  if (!servers.length) return undefined;
  const cfg: Record<string, unknown> = Object.fromEntries(servers.map((s) => [
    `mcp_servers.${s.name.replace(/[^A-Za-z0-9_-]/g, "_") || "kulo-task"}`,
    { enabled: true, url: s.url, http_headers: headersMap(s) },
  ]));
  if (withGrace) cfg.mcp_optional_startup_grace_ms = 10_000;
  return cfg;
}

function parseServiceTiers(v: RpcValue): ExternalAgentServiceTierInfo[] {
  const seen = new Set<string>(), tiers: ExternalAgentServiceTierInfo[] = [];
  const push = (id: string, name?: string, description?: string) => {
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    tiers.push({ id: clean, ...(name?.trim() ? { name: name.trim() } : {}), ...(description?.trim() ? { description: description.trim() } : {}) });
  };
  for (const x of Array.isArray(v.serviceTiers) ? v.serviceTiers : []) { const r = asObj(x); if (typeof r.id === "string") push(r.id, asStr(r.name), asStr(r.description)); }
  for (const x of Array.isArray(v.additionalSpeedTiers) ? v.additionalSpeedTiers : []) if (typeof x === "string") push(x);
  return tiers;
}

function assertServiceTier(model: RpcValue | undefined, tier?: string): void {
  if (!tier || !model || tier === "default") return;
  const tiers = parseServiceTiers(model);
  if (tiers.length && !tiers.some((t) => t.id === tier)) throw new Error("Selected service tier is not advertised by Codex");
}

export async function connectCodex(
  ctx: ExternalDriverContext, probe = false,
): Promise<{ driver: ExternalDriver; models: ExternalAgentModelInfo[]; authenticated: boolean | null }> {
  const isResuming = Boolean(ctx.sessionId), readOnly = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  let sessionId = ctx.sessionId, turnId: string | undefined;
  let submitted = false, closed = false, sawDelta = false, cancelReq = false, pendingInt = false, permCancel = false, sawOut = false;

  const flushInt = () => {
    if (pendingInt && sessionId && turnId && !closed) {
      pendingInt = false;
      void rpc.call("turn/interrupt", { threadId: sessionId, turnId }).catch(() => {});
    }
  };
  const askPerm = (key: string, title: string, choices: Array<{ id: string; label: string }>) =>
    ctx.permission(`codex:${sha256(key)}`, title, choices);

  const rpc = new ExternalAgentRpc({
    request: async (method, params, id) => {
      if (params.threadId && params.threadId !== sessionId) throw new Error("Stale Codex thread");
      if (method === "item/fileChange/requestApproval" && readOnly) {
        ctx.event("state", "Denied file change in read-only mode");
        return { decision: "decline" };
      }
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
        const decs = Array.isArray(params.availableDecisions)
          ? params.availableDecisions : ["accept", "acceptForSession", "decline", "cancel"];
        const choices = decs.map((d, i) => ({ id: String(i), label: typeof d === "string" ? d : JSON.stringify(d) }));
        const choice = await askPerm(String(id), asStr(params.reason) || asStr(params.command) || "Codex approval", choices);
        const idx = choices.findIndex((c) => c.id === choice);
        if (idx < 0) { permCancel = true; throw new Error("Codex approval cancelled"); }
        if (decs[idx] === "decline" || decs[idx] === "cancel") permCancel = true;
        return { decision: decs[idx] };
      }
      if (method === "item/permissions/requestApproval") {
        if (readOnly && requestsWritePerms(params.permissions)) {
          ctx.event("state", "Denied write escalation in read-only mode");
          return { permissions: {}, scope: "turn" };
        }
        const choice = await askPerm(String(id), asStr(params.reason) || JSON.stringify(params.permissions), [
          { id: "turn", label: "Allow for this turn" },
          { id: "session", label: "Allow for this session" },
          { id: "deny", label: "Reject" },
        ]);
        const ok = choice === "turn" || choice === "session";
        if (!ok) permCancel = true;
        return { permissions: ok ? params.permissions : {}, scope: choice === "session" ? "session" : "turn" };
      }
      if (method === "item/tool/requestUserInput") {
        const answers: Record<string, { answers: string[] }> = {};
        for (const [qi, rawQ] of (Array.isArray(params.questions) ? params.questions : []).entries()) {
          const q = asObj(rawQ), qId = asStr(q.id) || `q${qi}`;
          const opts = (Array.isArray(q.options) ? q.options : []).map(asObj).filter((o) => typeof o.label === "string" && o.label.length > 0);
          const choices = opts.length
            ? opts.map((o, i) => ({ id: String(i), label: asStr(o.description) ? `${asStr(o.label)} — ${asStr(o.description)}` : asStr(o.label) }))
            : [{ id: "continue", label: "Proceed with best judgment" }, { id: "decline", label: "Cancel" }];
          const choice = await askPerm(
            `${String(id)}:${qId}`,
            [asStr(q.header), asStr(q.question)].filter(Boolean).join(": ") || "Codex input",
            choices,
          );
          const picked = opts.length
            ? (Number.isInteger(Number(choice)) ? asStr(opts[Number(choice)]?.label) : "")
            : (choice === "continue" ? "Proceed with best judgment" : "");
          if (!picked) permCancel = true;
          answers[qId] = { answers: picked ? [picked] : [] };
        }
        return { answers };
      }
      throw new Error("Unsupported Codex request");
    },
    notification: (method, params) => {
      if (params.threadId && params.threadId !== sessionId) return;
      if (method === "item/agentMessage/delta") {
        sawDelta = true;
        const d = asStr(params.delta);
        if (d) sawOut = true;
        ctx.event("message", d);
      } else if (REASONING_EV.has(method)) ctx.activity?.("Reasoning...");
      else if (EXEC_EV.has(method)) ctx.activity?.("Executing...");
      else if (method === "item/started" || method === "item/completed") {
        const item = asObj(params.item);
        if (item.type !== "agentMessage") { sawOut = true; ctx.event("tool", asStr(item.type) || "Tool update"); }
        else if (method === "item/completed" && !sawDelta) {
          const fb = asStr(item.text) || (Array.isArray(item.content) ? item.content.map((p) => {
            const r = asObj(p);
            return r.type === "text" || r.type === "output_text" ? asStr(r.text) : "";
          }).join("") : "");
          if (fb) { sawOut = true; ctx.event("message", fb); }
        }
      } else if (method === "turn/started") { sawDelta = false; turnId = asStr(asObj(params.turn).id) || turnId; flushInt(); }
      else if (method === "turn/completed") {
        const turn = asObj(params.turn), st = asStr(turn.status), err = asStr(asObj(turn.error).message) || undefined;
        if (st === "completed") ctx.complete("completed", err);
        else if (st === "interrupted") {
          const [status, msg] = resolveCancelOutcome(
            cancelReq, permCancel, sawOut, err,
            "Codex turn was interrupted mid-execution without a cancel request",
            "Codex turn was interrupted without a cancel request",
          );
          ctx.complete(status, msg);
        } else ctx.complete("failed", err);
        driver.close();
      } else if (method === "account/rateLimits/updated") {
        const p = parseCodexRateLimitsSnapshot(params, { source: "passive_run" });
        if (p) ctx.quota?.(p);
      } else if (method === "error" && params.willRetry !== true) {
        ctx.event("error", asStr(asObj(params.error).message) || "Codex error");
      }
    },
    failed: (err) => { if (!closed && submitted) ctx.complete("uncertain", err.message); },
  });

  const pipe = await attachDriverPipe(ctx, ["app-server"], readOnly, rpc);
  const driver: ExternalDriver = {
    cancel: async () => {
      cancelReq = true;
      if (!sessionId || !turnId) { pendingInt = true; return; }
      await rpc.call("turn/interrupt", { threadId: sessionId, turnId });
    },
    close: () => { closed = true; rpc.close(); },
    cleanup: () => cleanupPipe(pipe),
  };

  try {
    await initCodexRpc(rpc);
    const [modelRes, account] = probe
      ? await Promise.all([rpc.call("model/list", {}), rpc.call("account/read", { refreshToken: false }).catch(() => ({}))])
      : [ctx.modelId || ctx.thinkingLevel || ctx.serviceTier ? await rpc.call("model/list", {}) : {}, {}];
    const catalog = (Array.isArray(modelRes.data) ? modelRes.data : []).map(asObj);
    const models: ExternalAgentModelInfo[] = catalog.filter((v) => typeof v.id === "string").map((v) => {
      const efforts = (Array.isArray(v.supportedReasoningEfforts) ? v.supportedReasoningEfforts : []).map((i) => asStr(asObj(i).reasoningEffort)).filter(Boolean);
      const serviceTiers = parseServiceTiers(v), defaultServiceTier = asStr(v.defaultServiceTier).trim() || undefined;
      return {
        id: asStr(v.model) || asStr(v.id), name: asStr(v.displayName) || asStr(v.id),
        ...(efforts.length ? { efforts: [...new Set(efforts)] } : {}), ...(serviceTiers.length ? { serviceTiers } : {}),
        ...(defaultServiceTier ? { defaultServiceTier } : {}), ...(v.isDefault === true ? { isDefault: true } : {}),
      };
    });
    const authenticated = probe ? Boolean(approvedAgentEnv("codex").OPENAI_API_KEY || asObj(account).account) : null;
    if (ctx.modelId && models.length && !models.some((m) => m.id === ctx.modelId)) throw new Error("Selected model is not advertised by Codex");
    if (!probe) {
      const findModel = (id?: unknown) => catalog.find((v) => (v.model ?? v.id) === id) ?? (!ctx.modelId ? catalog.find((v) => v.isDefault) : undefined);
      assertServiceTier(findModel(ctx.modelId), ctx.serviceTier);
      const openThread = (grace: boolean) => {
        const config = buildThreadConfig(ctx.servers, grace);
        return rpc.call(sessionId ? "thread/resume" : "thread/start", {
          ...(sessionId ? { threadId: sessionId } : {}), cwd: ctx.cwd, ...(ctx.modelId ? { model: ctx.modelId } : {}),
          ...(ctx.serviceTier ? { serviceTier: ctx.serviceTier } : {}), ...(config ? { config } : {}),
        });
      };
      let thread: RpcValue;
      try { thread = await openThread(true); }
      catch (err) {
        const code = errCode(err), msg = errMsg(err, String(err));
        if (ctx.servers.length && (code === -32600 || code === -32602 || /failed to load configuration|mcp_optional_startup_grace_ms|invalid params/i.test(msg))) {
          thread = await openThread(false);
        } else throw err;
      }
      const sel = findModel(ctx.modelId ?? thread.model);
      const selEfforts = Array.isArray(sel?.supportedReasoningEfforts) ? sel.supportedReasoningEfforts : [];
      if (ctx.thinkingLevel && (!sel || !selEfforts.some((v) => asObj(v).reasoningEffort === ctx.thinkingLevel))) {
        throw new Error("Selected thinking level is not advertised by Codex");
      }
      assertServiceTier(sel, ctx.serviceTier);
      sessionId = asStr(asObj(thread.thread).id);
      if (!sessionId) throw new Error("Codex returned no thread ID");
      ctx.session(sessionId);
      const promptText = isResuming ? ctx.prompt : prependKuloInstructions(ctx.developerInstructions, ctx.prompt);
      const images = resolveDriverImages(ctx, 10 * 1024 * 1024, 40 * 1024 * 1024, false);
      submitted = true; ctx.submitted();
      const turn = await rpc.call("turn/start", {
        threadId: sessionId, cwd: ctx.cwd,
        input: [{ type: "text", text: promptText, text_elements: [] }, ...images.map((i) => ({ type: "localImage", path: i.path }))],
        ...(ctx.modelId ? { model: ctx.modelId } : {}), ...(ctx.thinkingLevel ? { effort: ctx.thinkingLevel } : {}),
        ...(ctx.serviceTier ? { serviceTier: ctx.serviceTier } : {}), ...(readOnly ? { sandboxPolicy: { type: "readOnly" } } : {}),
      });
      turnId = asStr(asObj(turn.turn).id) || turnId;
      flushInt();
    }
    return { driver, models, authenticated };
  } catch (err) { driver.close(); throw err; }
}

export async function probeCodexQuota(o: {
  executable: string; cwd: string; controlRoot: string; pipeFactory?: ExternalAgentPipeFactory;
  signal?: AbortSignal; timeoutMs?: number; redact?: (v: string) => string;
}): Promise<ExternalAgentQuotaProbeResult> {
  if (o.signal?.aborted) return quotaStatus("codex", "unavailable", "Quota check aborted");
  const pipeFactory = o.pipeFactory ?? createExternalPipeFactory({ controlRoot: o.controlRoot, kind: "codex" });
  try {
    return await withRpcProbeSession(
      {
        executable: o.executable, args: ["app-server", "-c", "mcp_servers={}"], cwd: o.cwd,
        runtimePaths: externalRuntimePaths(o.executable), pipeFactory, timeoutMs: o.timeoutMs ?? 8_000, signal: o.signal,
      },
      async (rpc, rem) => {
        await initCodexRpc(rpc, rem());
        const account = asObj((await rpc.call("account/read", { refreshToken: false }, rem()).catch(() => ({} as RpcValue))).account);
        const type = asStr(account.type);
        if (!type) return quotaStatus("codex", approvedAgentEnv("codex").OPENAI_API_KEY ? "api_key_billing" : "unauthenticated");
        if (type !== "chatgpt") return quotaStatus("codex", "api_key_billing");
        let resp: RpcValue;
        try { resp = await rpc.call("account/rateLimits/read", { excludeResetCreditDetails: true }, rem()); }
        catch (err) {
          if (errCode(err) === -32602 || /-32602|invalid params/i.test(errMsg(err, String(err)))) {
            resp = await rpc.call("account/rateLimits/read", {}, rem());
          } else throw err;
        }
        return parseCodexRateLimitsSnapshot(resp, { source: "live", fetchedAt: Date.now(), accountPlanType: account.planType })
          ?? quotaStatus("codex", "unavailable", "Codex returned no quota buckets");
      },
    );
  } catch (err) {
    return quotaStatus("codex", "unavailable", sanitizeQuotaError(errMsg(err, "Codex quota failed"), o.redact));
  }
}
