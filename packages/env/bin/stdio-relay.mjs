#!/usr/bin/env node
import net from "node:net";

const [, , portArg, envId, secret, ...rest] = process.argv;
const scopeArg = rest[0] === "serve" ? undefined : rest.shift();
const [subcmd, tokenFlag, daemonToken] = rest;
const port = Number(portArg);
let scope = {};
try { if (scopeArg) scope = JSON.parse(scopeArg); }
catch { process.stderr.write("Invalid Worker scope\n"); process.exit(2); }
if (!port || !envId || !secret || subcmd !== "serve" || tokenFlag !== "--token" || !daemonToken) {
  process.stderr.write("Invalid stdio-relay arguments\n");
  process.exit(2);
}

const socket = net.createConnection({ host: "127.0.0.1", port });
let handshakeDone = false, lineBuf = Buffer.alloc(0);
socket.once("connect", () => socket.write(`${JSON.stringify({ ...scope, envId, secret, daemonToken })}\n`));
socket.on("data", (chunk) => {
  if (handshakeDone) { process.stdout.write(chunk); return; }
  lineBuf = Buffer.concat([lineBuf, chunk]);
  const nl = lineBuf.indexOf(0x0a);
  if (nl === -1) return;
  const statusLine = lineBuf.subarray(0, nl).toString("utf8").trim(), remainder = lineBuf.subarray(nl + 1);
  lineBuf = Buffer.alloc(0);
  if (statusLine !== "OK") { process.stderr.write(`${statusLine}\n`); socket.destroy(); process.exit(1); }
  handshakeDone = true;
  if (remainder.byteLength > 0) process.stdout.write(remainder);
  process.stdin.pipe(socket);
});
const done = () => process.exit(handshakeDone ? 0 : 1);
socket.on("end", done); socket.on("close", done);
socket.on("error", (err) => { process.stderr.write(`Bridge socket error: ${err.message}\n`); process.exit(1); });
process.stdout.on("error", () => { socket.destroy(); process.exit(0); });
