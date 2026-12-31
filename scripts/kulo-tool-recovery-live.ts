/**
 * Opt-in live check. Uses one authenticated model turn and a temporary Env,
 * with a read-only fixture in place of the Hub. No real project or chat.
 *
 * node --import tsx scripts/kulo-tool-recovery-live.ts agy main gemini-4-neon
 * node --import tsx scripts/kulo-tool-recovery-live.ts pi worker provider/model
 * node --import tsx scripts/kulo-tool-recovery-live.ts codex worker - output
 */
import { createHash, randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { createExternalPipeFactory } from "../packages/env/src/external-agent-env.js";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { prepareMainBrainAcpLaunchConfig } from "../packages/env/src/main-brain-acp-host.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";

const [client, role, model, scenario = client === "agy" ? "name" : "missing", thinkingLevel] = process.argv.slice(2);
if ((client !== "agy" && client !== "pi" && client !== "codex")
    || (role !== "main" && role !== "worker") || (client === "codex" && role === "main")
    || !["name", "missing", "output", "path"].includes(scenario)) {
  console.error("Usage: node --import tsx scripts/kulo-tool-recovery-live.ts <agy|pi|codex> <main|worker> [model|-] [name|missing|output|path] [effort]");
  process.exit(2);
}
const kind = client === "agy" ? "antigravity" : client;
const main = role === "main";
const envId = "local";
const archive = scenario === "output" || scenario === "path";
const tool = archive ? "kulo_tool_output_read" : "kulo_skill";
const wrong = archive ? (scenario === "path" ? { path: "fixture.txt" } : {})
  : scenario === "name" ? { name: "interactive-html" } : { action: "read" };
const correct = archive ? { archive_id: "fixture-archive" } : { action: "read", id: "interactive-html" };
const task = archive ? "Read the archived output from this fixture receipt: archive_id=fixture-archive."
  : "Read the interactive-html skill from the fixture.";
const wireName = kind === "pi" ? `mcp__kulo_${main ? "brain" : "task"}__${tool}` : tool;
const prompt = [
  "Run a read-only, two-step error recovery test. Use only the attached Kulo tool. No other tools, files, or network.",
  task,
  "If the requested tool is missing, respond only TOOL_UNAVAILABLE. If the first call is locally refused, respond LOCAL_REJECTION.",
  `Step 1 is mandatory: actually call ${wireName} once with EXACTLY ${JSON.stringify(wrong)} as the arguments object.`,
  "This deliberately malformed input is the test. Do not repair it yet. Wait for the tool's error before step 2.",
  "Step 2: use its feedback to fix the arguments yourself, retry just that lookup in this turn, and return only the marker from the successful result.",
].join("\n");

// Observe only the shape of calls arriving at this process's own loopback server.
// A client that corrected the prompt before sending anything is not a passing test.
const calls: string[] = [];
let listed = false;
const httpStart = channel("http.server.request.start");
function observe(value: unknown) {
  const { request: req } = value as { request: IncomingMessage };
  if (req.url !== "/mcp" || req.method !== "POST" || req.socket.remoteAddress !== "127.0.0.1") return;
  let body = "";
  req.on("data", (chunk: Buffer) => { if (body.length <= 8192) body += chunk.toString(); });
  req.once("end", () => {
    try {
      const rpc = JSON.parse(body);
      if (rpc?.method === "tools/list") listed = true;
      if (rpc?.method !== "tools/call") return;
      const args = rpc.params?.arguments ?? {};
      calls.push(rpc.params?.name !== tool ? "other" :
        isDeepStrictEqual(args, wrong) ? "invalid" : isDeepStrictEqual(args, correct) ? "corrected" :
        !archive && args?.action === "list" ? "discovery" :
        !archive && args?.action === "read" ? "other-read" : "different");
    } catch { calls.push("unrecognized"); }
  });
}

// No native logs, permission contents, credentials or model text go to stdout.
function failureClass(message: string): string | undefined {
  const checks: [string, RegExp][] = [
    ["local-rejection", /LOCAL_REJECTION/], ["tool-unavailable", /TOOL_UNAVAILABLE/],
    ["tool-unavailable", /tool.+(?:not (?:available|found|exposed)|unavailable|missing)|no (?:attached|available) (?:kulo|mcp)|do not have access/i],
    ["quota", /quota|rate.limit|429|额度/i], ["auth", /authenticat|unauthorized|login|401|登录/i],
    ["approval", /permission|approval|审批|权限/i], ["model", /model|模型|型号/i],
    ["timeout", /deadline|timeout|timed out|超时/i], ["isolation", /isolat|ephemeral|临时会话/i],
    ["network", /network|fetch failed|connect|socket/i], ["executable", /executable|ENOENT/i],
    ["invalid-request", /Invalid external agent request/],
  ];
  return checks.find(([, pattern]) => pattern.test(message))?.[0];
}

async function run(root: string) {
  // The existing connection-test ID convention makes the Codex thread ephemeral.
  const taskId = `agent-setup-${randomBytes(12).toString("hex")}`;
  const requestId = `${taskId}:verify`;
  const projectRegistry = new ProjectDirectoryRegistry({
    deviceId: envId, filePath: join(root, "control", "grants.json"), scratchRoot: join(root, "scratch"),
  });
  const cwd = join(root, "table", taskId);
  const pipe = createExternalPipeFactory({ controlRoot: join(root, "processes"), kind, trustMode: "sandboxed" });
  // Worker tests use the native task bridge, with local customizations isolated.
  const extraArgs = !main && kind === "antigravity" ? prepareMainBrainAcpLaunchConfig({
    stateDir: join(root, "agy"), kind, posture: "isolated_brain", readOnly: true,
  }).extraArgs : undefined;
  // An AGY worker can require its normal approval for a valid call. In this fixture
  // the supervisor may consent only to the exact read after the rejected input.
  let permittedRead: string | undefined, buffer = "", approvedReads = 0, attempts = 0;
  function observeWorker(data: Uint8Array) {
    buffer += Buffer.from(data).toString();
    while (buffer.includes("\n")) {
      const i = buffer.indexOf("\n"), line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.method !== "session/request_permission") continue;
      permittedRead = undefined;
      const call = m.params?.toolCall;
      if (corrections.length === 1 && call?.kind === "execute" && call.name === "call_mcp_tool" &&
          call.title === `MCP Tool ${tool}` && !call.locations?.length &&
          isDeepStrictEqual(call.rawInput, { ServerName: "kulo-task", ToolName: tool, Arguments: correct })) {
        permittedRead = "acp:" + createHash("sha256").update(String(m.id)).digest("hex");
      }
    }
  }
  const corrections: string[] = [];
  let invoked = 0, accepted = 0, denied = false, ordered = false;
  const marker = `KULO-${randomBytes(10).toString("hex")}`;
  const service = new ExternalAgentService({
    envId, rootDir: root, projectRegistry,
    pipeFactory: spec => {
      if (extraArgs) return pipe({ ...spec, args: [...spec.args, ...extraArgs],
        onStdout: data => { observeWorker(data); spec.onStdout(data); },
      });
      if (kind === "codex") return pipe({ ...spec, args: [
        ...spec.args, "-c", "mcp_servers={}", "-c", 'sandbox_mode="read-only"',
        "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false", "-c", "project_doc_max_bytes=0",
      ] });
      return pipe(spec);
    },
    onStreamDelta: ({ event }) => {
      if (event?.type === "permission" && !permittedRead) denied = true;
      if (event?.type === "tool") attempts++;
      if (event?.type !== "state") return;
      if (event.text === "Task accepted") accepted++;
      if (event.text.startsWith("Blocked main-brain permission")) denied = true;
      const match = /^MCP input correction tool=(\w+) code=([\w-]+)$/.exec(event.text);
      if (match?.[1] === tool) corrections.push(match[2]!);
    },
    toolHandler: async ({ name, args }) => {
      invoked++;
      if (invoked !== 1 || name !== tool || !isDeepStrictEqual(args, correct)) {
        throw new Error("Unexpected call to fixture");
      }
      ordered = corrections.length === 1;
      return { ok: true, marker };
    },
  });
  httpStart.subscribe(observe);
  try {
    let response = await service.request({
      operation: "run", requestId, taskId, runEpoch: 1, binding: { envId, kind },
      cwd, readOnly: true, workspaceMode: "read_only", prompt, allowSubagents: false, timeoutMs: 150_000,
      enabledMcpTools: [tool], modelId: model === "-" ? undefined : model, thinkingLevel,
      ...(main ? { mainBrain: {
        mode: "main_brain" as const, posture: "isolated_brain" as const, agentName: "kulo-recovery",
        conversationId: 1, turnToken: randomBytes(16).toString("hex"), warmSession: false,
        enabledMcpTools: [tool], staticPrompt: "You are testing Kulo's read-only tool recovery. Use only the requested Kulo tool.",
      } } : { taskTools: true, developerInstructions: "Use the attached Kulo MCP tool for this read-only fixture. External access is unnecessary." }),
    });
    while (response.type === "run" && ["starting", "running", "waiting"].includes(response.run.state)) {
      if (response.run.state === "waiting") {
        const p = response.run.permissions[0];
        const once = p?.choices.filter(c => c.kind === "allow_once");
        if (!p || !permittedRead || approvedReads || p.id !== permittedRead || once?.length !== 1) { denied = true; break; }
        approvedReads++;
        response = await service.request({ operation: "respond", runId: requestId, permissionId: p.id,
          operationHash: p.operationHash, choiceId: once[0]!.id });
        continue;
      }
      await delay(250);
      response = await service.request({ operation: "inspect", runId: requestId });
    }
    if (response.type !== "run") throw new Error("Unexpected response");
    const { run } = response;
    const returnedMarker = run.text.includes(marker);
    const passed = run.state === "completed" && accepted === 1 && invoked === 1 && ordered && !denied &&
      corrections.length === 1 && returnedMarker && calls.join(",") === "invalid,corrected";
    return {
      client, role, scenario, state: run.state, accepted, listed, attempts, calls, corrections, approvedReads, invoked, ordered,
      returnedMarker, denied, passed, failure: passed ? undefined : failureClass(run.error ?? run.text) ?? "incomplete",
    };
  } finally {
    httpStart.unsubscribe(observe);
    await service.close();
  }
}

const root = mkdtempSync(join(tmpdir(), "kulo-recovery-"));
try {
  const outcome = await run(root);
  console.log(JSON.stringify(outcome));
  if (!outcome.passed) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ client, role, scenario, passed: false, failure: failureClass(String(error)) ?? "startup-or-cleanup" }));
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
