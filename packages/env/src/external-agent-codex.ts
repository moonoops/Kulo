import * as P from "@kulo/protocol";
import { parseCodexRateLimitsSnapshot, quotaStatus, runQuotaProbe } from "./external-agent-quota.js";
import * as R from "./external-agent-rpc.js";
import { approvedAgentEnv, createExternalPipeFactory, externalRuntimePaths, headersMap, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { prependKuloInstructions, resolveDriverImages } from "./external-agent-validation.js";

const { arr, asObj, asStr, defined, trim } = R;
const REASONING_EV = new Set(["item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/reasoning/summaryPartAdded"]);
const EXEC_EV = new Set(["item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/plan/delta", "turn/plan/updated", "turn/diff/updated"]);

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
const buildThreadConfig = (servers: ExternalDriverContext["servers"], withGrace: boolean): Record<string, unknown> | undefined =>
  servers.length ? {
    ...Object.fromEntries(servers.map((s) => [`mcp_servers.${s.name.replace(/[^A-Za-z0-9_-]/g, "_") || "kulo-task"}`, { enabled: true, url: s.url, http_headers: headersMap(s) }])),
    ...(withGrace ? { mcp_optional_startup_grace_ms: 10_000 } : {}),
  } : undefined;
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
  ctx: ExternalDriverContext, probe = false,
): Promise<{ driver: ExternalDriver; models: P.ExternalAgentModelInfo[]; authenticated: boolean | null }> {
  const { cwd, modelId, thinkingLevel, serviceTier, servers, event, activity, complete } = ctx;
  const isResuming = Boolean(ctx.sessionId);
  const ro = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  const st = {
    sid: ctx.sessionId, turnId: undefined as string | undefined,
    submitted: false, closed: false, sawDelta: false, cancelReq: false, pendingInt: false, permCancel: false, sawOut: false,
  };
  const flushInt = () => {
    if (!st.pendingInt || !st.sid || !st.turnId || st.closed) return;
    st.pendingInt = false;
    void rpc.call("turn/interrupt", { threadId: st.sid, turnId: st.turnId }).catch(() => {});
  };
  const askPerm = (key: string, title: string, choices: Array<{ id: string; label: string }>) =>
    ctx.permission(`codex:${R.sha256(key)}`, title, choices);
  const rpc = new R.ExternalAgentRpc({
    request: async (method, p, id) => {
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
        const answers: Record<string, { answers: string[] }> = {};
        for (const [qi, rawQ] of arr(p.questions).entries()) {
          const q = asObj(rawQ);
          const qId = asStr(q.id) || `q${qi}`;
          const opts = arr(q.options).map(asObj).filter((o) => typeof o.label === "string" && o.label.length > 0);
          const ch = opts.length
            ? opts.map((o, i) => ({ id: String(i), label: asStr(o.description) ? `${asStr(o.label)} — ${asStr(o.description)}` : asStr(o.label) }))
            : [{ id: "continue", label: "Proceed with best judgment" }, { id: "decline", label: "Cancel" }];
          const c = await askPerm(`${String(id)}:${qId}`, [asStr(q.header), asStr(q.question)].filter(Boolean).join(": ") || "Codex input", ch);
          const picked = opts.length ? (Number.isInteger(Number(c)) ? asStr(opts[Number(c)]?.label) : "") : (c === "continue" ? "Proceed with best judgment" : "");
          if (!picked) st.permCancel = true;
          answers[qId] = { answers: picked ? [picked] : [] };
        }
        return { answers };
      }
      throw new Error("Unsupported Codex request");
    },
    notification: (method, p) => {
      if (p.threadId && p.threadId !== st.sid) return;
      if (method === "item/agentMessage/delta") {
        st.sawDelta = true;
        const d = asStr(p.delta);
        if (d) st.sawOut = true;
        event("message", d);
      } else if (REASONING_EV.has(method)) activity?.("Reasoning...");
      else if (EXEC_EV.has(method)) activity?.("Executing...");
      else if (method === "item/started" || method === "item/completed") {
        const item = asObj(p.item);
        if (item.type !== "agentMessage") {
          st.sawOut = true;
          event("tool", asStr(item.type) || "Tool update");
        } else if (method === "item/completed" && !st.sawDelta) {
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
        st.sawDelta = false;
        st.turnId = asStr(asObj(p.turn).id) || st.turnId;
        flushInt();
      } else if (method === "turn/completed") {
        const turn = asObj(p.turn);
        const status = asStr(turn.status);
        const err = asStr(asObj(turn.error).message) || undefined;
        if (status === "completed") complete("completed", err);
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
  const pipe = await ctx.pipe({
    executable: ctx.executable, args: ["app-server"], cwd, env: {}, isolated: false, readOnly: ro,
    runtimePaths: externalRuntimePaths(ctx.executable), onStdout: (d) => rpc.accept(d), onStderr: (d) => event("error", Buffer.from(d).toString("utf8")),
  });
  rpc.attach(pipe);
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
    const [modelRes, account] = probe
      ? await Promise.all([rpc.call("model/list", {}), rpc.call("account/read", { refreshToken: false }).catch(() => ({}))])
      : [modelId || thinkingLevel || serviceTier ? await rpc.call("model/list", {}) : {}, {}];
    const catalog = arr(modelRes.data).map(asObj);
    const models: P.ExternalAgentModelInfo[] = catalog.filter((v) => typeof v.id === "string").map((v) => {
      const efforts = [...new Set(arr(v.supportedReasoningEfforts).map((i) => asStr(asObj(i).reasoningEffort)).filter(Boolean))];
      const tiers = parseServiceTiers(v);
      return defined({
        id: asStr(v.model) || asStr(v.id), name: asStr(v.displayName) || asStr(v.id),
        efforts: efforts.length ? efforts : undefined, serviceTiers: tiers.length ? tiers : undefined,
        defaultServiceTier: trim(v.defaultServiceTier), isDefault: v.isDefault === true || undefined,
      });
    });
    const authenticated = probe ? Boolean(approvedAgentEnv("codex").OPENAI_API_KEY || asObj(account).account) : null;
    if (modelId && models.length && !models.some((m) => m.id === modelId)) throw new Error("Selected model is not advertised by Codex");
    if (!probe) {
      const findModel = (id?: unknown) => catalog.find((v) => (v.model ?? v.id) === id) ?? (!modelId ? catalog.find((v) => v.isDefault) : undefined);
      assertServiceTier(findModel(modelId), serviceTier);
      const openThread = (grace: boolean) => rpc.call(st.sid ? "thread/resume" : "thread/start", defined({
        threadId: st.sid || undefined, cwd, model: modelId || undefined, serviceTier: serviceTier || undefined, config: buildThreadConfig(servers, grace),
      }));
      let thread: R.RpcValue;
      try {
        thread = await openThread(true);
      } catch (err) {
        const code = R.errCode(err);
        const msg = R.errMsg(err, String(err));
        if (servers.length && (code === -32600 || code === -32602 || /failed to load configuration|mcp_optional_startup_grace_ms|invalid params/i.test(msg))) thread = await openThread(false);
        else throw err;
      }
      const sel = findModel(modelId ?? thread.model);
      if (thinkingLevel && (!sel || !arr(sel.supportedReasoningEfforts).some((v) => asObj(v).reasoningEffort === thinkingLevel))) {
        throw new Error("Selected thinking level is not advertised by Codex");
      }
      assertServiceTier(sel, serviceTier);
      st.sid = asStr(asObj(thread.thread).id);
      if (!st.sid) throw new Error("Codex returned no thread ID");
      ctx.session(st.sid);
      const text = isResuming ? ctx.prompt : prependKuloInstructions(ctx.developerInstructions, ctx.prompt);
      const imgs = resolveDriverImages(ctx, 10 * 1024 * 1024, 40 * 1024 * 1024, false);
      st.submitted = true;
      ctx.submitted();
      const turn = await rpc.call("turn/start", defined({
        threadId: st.sid, cwd,
        input: [{ type: "text", text, text_elements: [] }, ...imgs.map((i) => ({ type: "localImage", path: i.path }))],
        model: modelId || undefined, effort: thinkingLevel || undefined, serviceTier: serviceTier || undefined,
        sandboxPolicy: ro ? { type: "readOnly" } : undefined,
      }));
      st.turnId = asStr(asObj(turn.turn).id) || st.turnId;
      flushInt();
    }
    return { driver, models, authenticated };
  } catch (err) {
    driver.close();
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
