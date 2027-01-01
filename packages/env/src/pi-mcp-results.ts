import fs from "node:fs";
import path from "node:path";
import { MCP_TEXT_MAX_BYTES } from "@kulo/protocol";
import type { ExternalDriverContext } from "./external-agent-drivers.js";
import { sha256, tryOr } from "./external-agent-rpc.js";

const PI_INLINE_BYTES = 20 * 1024;

// This module runs inside the Pi process. It only restores the text block the
// loopback server emitted. Never read a path from a tool or expose extra data
// that the server intended for scripts rather than the model.
function extensionSource(server: string, tools: readonly string[], prefix: string) {
  return String.raw`
import fs from "node:fs";
import { createHash } from "node:crypto";

const server = ${JSON.stringify(server)};
const allowed = new Set(${JSON.stringify(tools)});
const prefix = ${JSON.stringify(prefix)};
const ready = prefix + "ready";
const single = blocks => Array.isArray(blocks) && blocks.length === 1 &&
  blocks[0]?.type === "text" && typeof blocks[0].text === "string" ? blocks[0].text : undefined;

// Verify the preview too. A different call on this run may have an equally
// valid receipt, and a trailing warning must never be discarded.
function matchesPreview(preview, text, file) {
  const body = Buffer.from(text);
  let left = ${PI_INLINE_BYTES / 2}, right = body.length - left;
  while ((body[left] & 0xc0) === 0x80) left--;
  while ((body[right] & 0xc0) === 0x80) right++;
  const removed = Array.from(body.toString("utf8", left, right)).length;
  const header = "Warning: truncated output (original token count: " + Math.ceil(body.length / 4) +
    ")\nTotal output lines: " + (text.split("\n").length - Number(text.endsWith("\n"))) + "\n\n";
  const excerpt = body.toString("utf8", 0, left) + "…" + removed + " chars truncated…" + body.toString("utf8", right);
  const note = file ? "\n\n[Full output: " + file + " (read it with offset/limit)]" : "";
  return preview === header + excerpt + note;
}

export default function kuloPiMcpResults(pi) {
  pi.on("tool_result", event => {
    const tool = event.details?.tool;
    if (event.isError || event.parentToolCallId || event.details?.server !== server ||
        !allowed.has(tool) || event.toolName !== "mcp__" + server.replaceAll("-", "_") + "__" + tool) return;
    const preview = single(event.content);
    if (!preview?.startsWith("Warning: truncated output (original token count: ") ||
        !/…\d+ chars truncated…/.test(preview)) return;
    const original = event.structuredContent;
    const text = single(original?.content);
    if (original?.isError || text === preview) return;
    const size = text ? Buffer.byteLength(text) : 0;
    if (size > ${PI_INLINE_BYTES} && size <= ${MCP_TEXT_MAX_BYTES} &&
        matchesPreview(preview, text, event.details.fullOutputPath) &&
        fs.lstatSync(ready, { throwIfNoEntry: false })?.isFile()) {
      const digest = createHash("sha256").update(tool + "\0" + text).digest("hex");
      if (fs.lstatSync(prefix + digest, { throwIfNoEntry: false })?.isFile()) {
        return { content: [{ type: "text", text }] };
      }
    }
    // A changed result shape or missing receipt must not silently enable
    // further oversized pages. Leave Pi's own preview in place.
    fs.rmSync(ready, { force: true });
  });
  fs.writeFileSync(ready, "", { flag: "wx", mode: 0o600 });
}
`;
}

/** All files live in preparePiRunDir's private per-run directory. Receipts
 * contain no plaintext. Identical results can share a receipt within one run. */
export function preparePiMcpResults(ctx: ExternalDriverContext, agentDir: string) {
  const managed = ctx.managedMcp;
  const delivery = managed?.delivery;
  if (!managed || !delivery?.enhanced || delivery.client !== "pi") return;
  const { server, enabledTools } = managed;
  const downgrade = () => {
    delivery.downgrade();
    ctx.event("state", "Pi MCP 内联恢复不可用，已切换为小页读取。");
  };
  if (ctx.binding.kind !== "pi" || ctx.connectionCheck || ctx.servers.length !== 1 || ctx.servers[0] !== server ||
      !["kulo-brain", "kulo-task"].includes(server.name) || !enabledTools.length ||
      server.url !== `http://127.0.0.1:${managed.port}/mcp`) {
    downgrade();
    return;
  }
  const prefix = path.join(agentDir, "kulo-pi-mcp-");
  const extensionPath = path.join(agentDir, "kulo-mcp-results.mjs");
  const tmp = path.join(agentDir, "tmp");
  const ready = () => tryOr(() => fs.lstatSync(prefix + "ready").isFile(), false);
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    fs.writeFileSync(extensionPath, extensionSource(server.name, enabledTools, prefix), { flag: "wx", mode: 0o600 });
  } catch {
    downgrade();
    return;
  }
  return {
    extensionPath,
    downgrade,
    // Pi itself saves truncated replies before tool_result. Keep those files
    // within the run's cleanup boundary without trusting a returned path.
    env: { TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    // Pi finishes loading explicit extensions before replying to get_state.
    activate() {
      if (!ready()) return downgrade();
      delivery.piReady = ready;
      delivery.onPiText = (tool, text) => {
        if (!ready() || !enabledTools.includes(tool)) throw new Error("Pi MCP result extension unavailable");
        const file = prefix + sha256(tool + "\0" + text);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
        }
      };
    },
  };
}
