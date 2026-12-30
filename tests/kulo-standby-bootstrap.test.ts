import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { probeCandidate } from "../packages/cli/src/standby-candidate.js";
import * as H from "../packages/hub/src/device-helpers.js";
import { DeviceSshConnector } from "../packages/hub/src/device-ssh.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { START_STANDBY_REMOTE } from "../packages/hub/src/standby-launch.js";
import { newProbe, verifyStandbyProbe } from "../packages/hub/src/standby-probe.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { useTempDir, writeJson } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());
const local = "127.0.0.1";
const host = (port: number) => "http://" + local + ":" + port;
const info = { platform: "linux", arch: "x64", ips: ["100.99.0.2"], hostname: "fixture", cpu: "", memoryBytes: 0, release: "24" };

it("authenticates the isolated readiness listener in both directions and releases its port before registration", async () => {
  const task = { operationId: randomUUID(), hubId: randomUUID(), deviceId: "host", artifactSha256: "a".repeat(64) };
  const keys = E.generateClusterNodeKeyMaterial();
  const proofKeys = { identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey };
  const probe = newProbe(), checked = vi.fn(async () => {});
  const ticket = randomUUID();
  let port = 0;
  expect(H.buildUrlsFromIps(info.ips, 7788)).toEqual(["http://100.99.0.2:7788"]);
  vi.spyOn(H, "buildUrlsFromIps").mockImplementation((_ips, p) => [host(p)]);
  const cfg = await probeCandidate(task, proofKeys, async (action, data) => {
    if (action === "issue") return { decision: "pending", ...probe };
    if (action === "ready") {
      port = Number(data!.listenPort);
      for (const route of [E.STANDBY_READY, "/api/devices"]) {
        expect((await fetch(host(port) + route)).status).toBe(404);
      }
      const verified = await verifyStandbyProbe(probe, task, { info } as P.EnvNodeDescriptor, data, AbortSignal.timeout(5_000));
      expect(verified.listenPort).toBe(port);
      return { decision: "pending", ticket };
    }
    expect(action).toBe("redeem");
    expect(data?.ticket === ticket).toBe(true);
    expect(checked).toHaveBeenCalledOnce();
    return { decision: "granted", config: {
      deviceId: task.deviceId, localPort: port, hubId: task.hubId, cluster: { hubId: task.hubId },
      standby: { enabled: true, syncToken: randomUUID(), publicKey: proofKeys.standbyPublicKey, identityPublicKey: proofKeys.identityPublicKey },
    } as P.DevicePeerConfig };
  }, checked);
  const peer = http.createServer();
  await E.listenServer(peer, { host: local, port: cfg.localPort });
  await E.closeServer(peer);
});

it.skipIf(process.platform === "win32")("runs the SSH stdin launcher in a temporary home only after checking the bundle digest", async () => {
  const home = useTempDir("standby-launch-"), dir = path.join(home, ".kulo");
  fs.mkdirSync(dir, { mode: 0o700 });
  const hubId = randomUUID(), deviceId = randomUUID(), operationId = randomUUID(), clientToken = randomUUID();
  const downloadTicket = randomUUID(), control = randomUUID();
  fs.writeFileSync(path.join(dir, "connection.json"), JSON.stringify({ hubId, deviceId, clientToken }), { mode: 0o600 });
  const body = Buffer.from("process.once('message', m=>{process.send(m.control && !m.downloadTicket && !m.bootstrapSha256 ? 'accepted' : 'rejected');});");
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (req.method !== "POST" || req.url !== "/api/devices/standby-bootstrap.mjs" ||
        req.headers.authorization !== "Bearer " + clientToken || data.downloadTicket !== downloadTicket ||
        data.operationId !== operationId || data.control) { res.writeHead(403).end(); return; }
    res.end(body);
  });
  await E.listenServer(server, { host: local, port: 0 });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing address");
  const run = async (bootstrapSha256: string) => {
    const child = spawn(process.execPath, ["-e", START_STANDBY_REMOTE], {
      env: { HOME: home, PATH: process.env.PATH }, cwd: home, timeout: 10_000,
    });
    let output = "";
    child.stdout.on("data", b => { output += b; });
    child.stderr.on("data", b => { output += b; });
    child.stdin.end(JSON.stringify({ hubId, deviceId, operationId, control, downloadTicket, bootstrapSha256, tunnel: host(addr.port) }) + "\n");
    const [code] = await once(child, "close");
    expect([clientToken, control, downloadTicket].some(t => output.includes(t))).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(["connection.json"]);
    return { code, output: output.trim() };
  };
  try {
    expect(await run("0".repeat(64))).toEqual({ code: 1, output: "" });
    expect(await run(createHash("sha256").update(body).digest("hex"))).toEqual({ code: 0, output: "KULO-STANDBY-LAUNCHED" });
  } finally { await E.closeServer(server); }
});

it("offers upgrade to a paired desktop only and preserves the online SSH relay on unconfigured trust and cancellation", async () => {
  const stateDir = useTempDir("standby-http-"), id = "paired-linux", hubId = randomUUID();
  const ssh = { deviceId: id, remotePort: 23450, sshConfigHost: "fixture", remoteNodePath: "/usr/bin/node" };
  const access = { enabled: true, port: 18880, allowRelay: true };
  const linux = makePairedPeer(id, "ssh", { info, ssh, publicAccess: access });
  const desktop = makePairedPeer("paired-desktop", "desktop"), phone = makePairedPeer("phone", "ios");
  writeDevicesJson(stateDir, [linux, desktop, phone], [], hubId);
  vi.spyOn(DeviceSshConnector.prototype, "restore").mockResolvedValue();
  vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue({
    hubId, spkiSHA256: "c".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
  });
  const launch = vi.spyOn(DeviceSshConnector.prototype, "launchStandby").mockResolvedValue();
  const version = P.KULO_VERSION, sha256 = "f".repeat(64), feedUrl = "https://releases.example/latest.json";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const feed = JSON.stringify({
    formatVersion: 1, version, tag: "v" + version, publishedAt: "2026-12-30T01:00:00Z",
    artifacts: [{ name: `Kulo-Runtime-${version}-linux-x64.tar.gz`, target: "linux-x64-runtime", platform: "linux",
      arch: "x64", kind: "headless-runtime", size: 7, sha256 }],
  });
  const signature = sign(null, Buffer.from(feed), privateKey).toString("base64");
  const updateFetch: typeof fetch = async url => new Response(String(url) === feedUrl ? feed : signature);
  const f = await createHubFixture({ config: { stateDir }, enableLocalEnv: false, http: { updateTrustDir: stateDir, updateFetch } });
  const api = f.api!, socket = await connectWsClient(f.server!.envWsUrl);
  socket.send({ type: "env.register", envId: id, name: id, token: linux.envToken, platform: info.platform, arch: info.arch,
    capabilities: [P.PUBLIC_RELAY_CAPABILITY], rootDir: "/workspace", info, kuloVersion: P.KULO_VERSION, updateMode: "peer-bundle" });
  await socket.waitForJson(m => m.type === "hub.registered", 3_000);
  const owner = { token: desktop.clientToken }, route = "/api/devices/" + id + "/standby-upgrade";
  const read = async () => {
    const result = await api.get<P.DeviceInterconnectionView>("/api/devices", owner);
    expect(result.status).toBe(200);
    expect(/controlHash|downloadTicket|clientHash|probeKey/.test(result.text)).toBe(false);
    return result.data.devices.find(d => d.id === id)!;
  };
  const online = { kind: "ssh", standbyUpgradeCapable: true, publicAccess: access, status: "online" };
  expect(await read()).toMatchObject(online);
  for (const peer of [linux, phone]) expect((await api.post(route, {}, { token: peer.clientToken })).status).toBe(403);
  expect((await api.post(route, { force: true }, owner)).status).toBe(400);
  expect((await api.post(route, {}, owner)).status).toBe(200);
  await vi.waitFor(async () => expect((await read()).standbyUpgrade).toMatchObject({ phase: "failed", error: expect.stringContaining("签名") }));
  expect(await read()).toMatchObject(online);
  expect(launch).not.toHaveBeenCalled();
  writeJson(path.join(stateDir, "kulo-update-trust.json"), {
    formatVersion: 1, keys: { publisher: publicKey.export({ type: "spki", format: "pem" }) }, feedUrl,
  });
  expect((await api.post(route, {}, owner)).status).toBe(200);
  const operationId = (await read()).standbyUpgrade?.operationId;
  await vi.waitFor(() => expect(launch.mock.calls.length).toBe(1));
  const input = launch.mock.calls[0]![0];
  expect(input.artifactSha256).toBe(sha256);
  const bundle = "/api/devices/standby-bootstrap.mjs", payload = { operationId, downloadTicket: input.downloadTicket };
  const remote = { token: linux.clientToken };
  expect((await api.post(bundle, payload, owner)).status).toBe(403);
  const bytes = await api.post(bundle, payload, remote);
  expect(bytes.status).toBe(200);
  expect(createHash("sha256").update(bytes.text).digest("hex") === input.bootstrapSha256).toBe(true);
  expect((await api.post(bundle, payload, remote)).status).toBe(403);
  const send = (action: string) => E.standbyRequest({ ...input, tunnel: f.server!.url }, linux.clientToken, action);
  expect((await send("downloading")).decision).toBe("pending");
  await expect(send("issue")).rejects.toThrow("HTTP 403");
  expect((await api.post(route, {}, owner)).status).toBe(409);
  expect((await api.post(route, { operationId, cancel: true }, owner)).status).toBe(200);
  expect((await send("restored")).decision).toBe("rollback");
  expect(await read()).toMatchObject({ ...online, standbyUpgrade: { phase: "cancelled" } });
  expect(launch.mock.calls.length).toBe(1);
});
