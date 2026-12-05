import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES,
  redactSensitiveText,
  type MainBrainMcpToolName,
} from "@kulo/protocol";

export const MAIN_BRAIN_MCP_SERVER_NAME = "kulo-brain" as const;

export interface MainBrainMcpScope {
  runId: string;
  taskId: string;
  runEpoch: number;
  cwd: string;
  conversationId: number;
  turnToken: string;
}

export interface MainBrainMcpInvocation extends MainBrainMcpScope {
  scopeKind: "main";
  allowSubagents: false;
  name: MainBrainMcpToolName;
  args: Record<string, unknown>;
}

export interface MainBrainMcpOptions extends MainBrainMcpScope {
  handler: (invocation: MainBrainMcpInvocation) => Promise<unknown>;
  redact?: (text: string) => string;
}

export interface MainBrainMcpServer {
  server: { name: typeof MAIN_BRAIN_MCP_SERVER_NAME; url: string; headers: Array<{ name: string; value: string }> };
  port: number;
  close(): Promise<void>;
}

const BODY_LIMIT = 256 * 1024;
const RESULT_LIMIT = 128 * 1024;

const textField = (description: string, maxLength: number) => ({
  type: "string",
  description,
  minLength: 1,
  maxLength,
});

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const MAIN_BRAIN_MCP_TOOLS = [
  {
    name: "kulo_memory",
    description: "Read or write the user's long-term personal memory, or search prior Kulo conversation history.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["recall", "retain", "history_search"] },
        query: textField("Search query for recall or history_search", 3000),
        content: textField("Concise factual memory to retain (no secrets)", 16_000),
        budget: { type: "string", enum: ["low", "mid", "high"], description: "Optional recall budget" },
      },
      ["action"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "kulo_dispatch",
    description: "Dispatch code edits, local file inspection, terminal commands, or device work to a target device and agent.",
    inputSchema: objectSchema(
      {
        goal: textField("Clear, self-contained task objective", 16_000),
        target_device: textField("Optional target device ID or name", 120),
        project_id: textField("Optional Kulo project ID", 120),
        agent: textField("Optional preferred agent ID or kind", 120),
        read_only: { type: "boolean", description: "Whether the task must stay strictly read-only" },
        scope: textField("Optional directory or scope boundary", 4000),
        acceptance: textField("Optional verification criteria", 4000),
        attachments: {
          type: "array",
          description: "Optional authorized conversation attachment IDs to forward",
          maxItems: 16,
          items: textField("Attachment ID", 200),
        },
      },
      ["goal"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "kulo_tasks",
    description: "Inspect running/recent background task status or stop an active background task.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["status", "stop"] },
        task_id: textField("Optional task ID (required when action='stop')", 120),
      },
      ["action"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
] as const satisfies readonly {
  name: MainBrainMcpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}[];

export const MAIN_BRAIN_MCP_DEFINED_TOOL_NAMES: readonly MainBrainMcpToolName[] = MAIN_BRAIN_MCP_TOOLS.map(
  (tool) => tool.name,
);
const _verifyAllMainBrainToolsDefined: ReadonlyArray<MainBrainMcpToolName> = MAIN_BRAIN_MCP_TOOL_NAMES;
void _verifyAllMainBrainToolsDefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface SchemaProperty {
  type: string;
  maxLength?: number;
  minLength?: number;
  maxItems?: number;
  enum?: readonly string[];
  items?: SchemaProperty;
}

function validValueByField(content: unknown, field: SchemaProperty): boolean {
  if (field.type === "string") {
    return (
      typeof content === "string" &&
      !content.includes("\0") &&
      content.length >= (field.minLength ?? 0) &&
      content.length <= (field.maxLength ?? 65_536) &&
      (!field.enum || field.enum.includes(content))
    );
  }
  if (field.type === "boolean") return typeof content === "boolean";
  if (field.type === "array" && field.items) {
    return (
      Array.isArray(content) &&
      content.length <= (field.maxItems ?? 16) &&
      content.every((item) => validValueByField(item, field.items!))
    );
  }
  return false;
}

export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const tool = MAIN_BRAIN_MCP_TOOLS.find((item) => item.name === name);
  if (!tool || !isRecord(value)) return false;
  const schema = tool.inputSchema as unknown as {
    properties: Record<string, SchemaProperty>;
    required: readonly string[];
  };
  if (!schema.required.every((key) => Object.hasOwn(value, key))) return false;
  for (const [key, content] of Object.entries(value)) {
    if (!Object.hasOwn(schema.properties, key)) return false;
    if (!validValueByField(content, schema.properties[key]!)) return false;
  }
  if (name === "kulo_memory") {
    if (value.action === "retain" && (typeof value.content !== "string" || !value.content.trim())) return false;
    if (
      (value.action === "recall" || value.action === "history_search") &&
      (typeof value.query !== "string" || !value.query.trim())
    ) {
      return false;
    }
  } else if (name === "kulo_dispatch") {
    if (typeof value.goal !== "string" || !value.goal.trim()) return false;
  } else if (name === "kulo_tasks") {
    if (value.action === "stop" && (typeof value.task_id !== "string" || !value.task_id.trim())) return false;
  }
  return true;
}

/** Per-turn loopback HTTP Streamable MCP Server scoped strictly to a single main-brain turn. */
export async function startMainBrainMcp(options: MainBrainMcpOptions): Promise<MainBrainMcpServer> {
  if (
    !options.runId ||
    !options.taskId ||
    !Number.isSafeInteger(options.runEpoch) ||
    options.runEpoch < 1 ||
    !options.cwd ||
    !Number.isSafeInteger(options.conversationId) ||
    options.conversationId < 0 ||
    !options.turnToken
  ) {
    throw new Error("Invalid main-brain MCP scope");
  }
  const bearer = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
  const allowedNames = new Set<string>(MAIN_BRAIN_MCP_DEFINED_TOOL_NAMES);
  let closed = false;
  let port = 0;
  const redact = (value: string) => redactSensitiveText(options.redact?.(value) ?? value);

  const send = (response: http.ServerResponse, status: number, body?: unknown) => {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(status >= 400 ? { Connection: "close" } : {}),
    });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };

  const server = http.createServer(async (request, response) => {
    if (closed) { send(response, 503); return; }
    const expectedHost = `127.0.0.1:${port}`;
    if (request.headers.host !== expectedHost || request.url !== "/mcp") { send(response, 403); return; }
    if (request.headers.origin !== undefined && request.headers.origin !== `http://${expectedHost}`) {
      send(response, 403);
      return;
    }
    const supplied = Buffer.from(typeof request.headers.authorization === "string" ? request.headers.authorization : "");
    if (supplied.length !== bearer.length || !timingSafeEqual(supplied, bearer)) { send(response, 401); return; }
    if (request.method === "DELETE") { send(response, 204); return; }
    if (request.method !== "POST") { response.setHeader("Allow", "POST, DELETE"); send(response, 405); return; }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) { send(response, 415); return; }
    if (Number(request.headers["content-length"] ?? 0) > BODY_LIMIT) { send(response, 413); return; }

    let bytes = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += data.length;
        if (bytes > BODY_LIMIT) { send(response, 413); request.resume(); return; }
        chunks.push(data);
      }
    } catch { send(response, 400); return; }
    if (closed) { send(response, 503); return; }

    let message: unknown;
    try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); return; }
    if (
      !isRecord(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      (message.id !== undefined &&
        typeof message.id !== "string" &&
        typeof message.id !== "number" &&
        message.id !== null)
    ) {
      send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    if (message.id === undefined) { send(response, 202); return; }
    const id = message.id;
    const replyResult = (value: unknown) => send(response, 200, { jsonrpc: "2.0", id, result: value });
    const replyError = (code: number, description: string) =>
      send(response, 200, { jsonrpc: "2.0", id, error: { code, message: description } });

    if (message.method === "initialize") {
      const requestedVersion = isRecord(message.params) ? message.params.protocolVersion : undefined;
      replyResult({
        protocolVersion: requestedVersion === "2025-06-18" ? "2025-06-18" : "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MAIN_BRAIN_MCP_SERVER_NAME, version: "1.0.0" },
        instructions: "Kulo main-brain remote controls: kulo_memory, kulo_dispatch, and kulo_tasks.",
      });
      return;
    }
    if (message.method === "ping") { replyResult({}); return; }
    if (message.method === "tools/list") { replyResult({ tools: MAIN_BRAIN_MCP_TOOLS }); return; }
    if (message.method !== "tools/call") { replyError(-32601, "Method not found"); return; }

    const params = message.params;
    const args = isRecord(params) ? (params.arguments ?? {}) : undefined;
    if (
      !isRecord(params) ||
      typeof params.name !== "string" ||
      !allowedNames.has(params.name) ||
      !validateMainBrainToolArguments(params.name, args)
    ) {
      replyError(-32602, "Unsupported main-brain tool or invalid arguments");
      return;
    }

    try {
      const value = await options.handler({
        scopeKind: "main",
        runId: options.runId,
        taskId: options.taskId,
        runEpoch: options.runEpoch,
        cwd: options.cwd,
        allowSubagents: false,
        conversationId: options.conversationId,
        turnToken: options.turnToken,
        name: params.name as MainBrainMcpToolName,
        args,
      });
      const serialized = JSON.stringify(value);
      if (serialized === undefined || Buffer.byteLength(serialized) > RESULT_LIMIT) {
        throw new Error("Main-brain tool returned no bounded result");
      }
      replyResult({ content: [{ type: "text", text: redact(serialized) }] });
    } catch (cause) {
      replyResult({
        isError: true,
        content: [{ type: "text", text: redact(cause instanceof Error ? cause.message : "Main-brain tool failed").slice(0, 2000) }],
      });
    }
  });

  server.requestTimeout = 45_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unable to bind main-brain MCP endpoint");
  }
  port = address.port;

  let closing: Promise<void> | undefined;
  return {
    server: {
      name: MAIN_BRAIN_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp`,
      headers: [{ name: "Authorization", value: bearer.toString() }],
    },
    port,
    close() {
      if (closing) return closing;
      closed = true;
      closing = new Promise<void>((resolve, reject) => {
        server.close((cause) => (cause ? reject(cause) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
