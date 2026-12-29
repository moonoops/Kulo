import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import tls from "node:tls";
import { describe, expect, it, vi } from "vitest";
import { INSTALL_STAGE_MARKER, renderPeerInstaller } from "@kulo/env";
import type { DeviceInterconnectionView, DevicePeerConfig, DeviceSshOnboardingJob, LocalSshConfigHost } from "@kulo/protocol";
import { INSTALL_REMOTE, POSIX_PREPARE_COMMAND, PREPARE_MARKER } from "../packages/hub/src/device-ssh.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createHubApiClient, createHubFixture } from "./helpers/hub-harness.js";
import { listenServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial, stubMockMobileConnector } from "./helpers/push-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

// Both nodes run in the same test process. Only the Hub gets a separate HOME.
const testEnv = vi.hoisted(() => ({ hubHome: "", ssh: undefined as TestSsh | undefined }));
vi.mock("../packages/hub/src/http/device-ssh-routes.js", async load => {
  const routes = await load<typeof import("../packages/hub/src/http/device-ssh-routes.js")>();
  return {
    ...routes,
    createDeviceSshRuntime: (deps: Parameters<typeof routes.createDeviceSshRuntime>[0]) =>
      routes.createDeviceSshRuntime({ ...deps, discoveryOpts: { homeDir: testEnv.hubHome } }),
  };
});
vi.mock("node:child_process", async load => {
  const cp = await load<typeof import("node:child_process")>();
  return {
    ...cp,
    spawn: (bin: string, args: string[], opts: import("node:child_process").SpawnOptions) => {
      if (!["ssh", "ssh-keyscan"].includes(path.basename(bin))) return cp.spawn(bin, args, opts);
      if (!testEnv.ssh) throw new Error("Missing isolated SSH fixture");
      return testEnv.ssh.spawn(bin, args, opts.env?.HOME);
    },
  };
});

const HOSTS = "/api/devices/ssh/local-hosts", JOBS = "/api/devices/ssh/jobs";
const alias = "studio", bookIp = "192.0.2.12", hubIp = "192.0.2.34";
type Listing = { sshSourceDeviceId?: string; sshSupported: boolean; hosts: LocalSshConfigHost[] };
type JobResponse = { job: DeviceSshOnboardingJob };
const hostLine = `${bookIp} ssh-ed25519 ${Buffer.from("synthetic-public-key").toString("base64")}`;

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  kill() { this.killed = true; this.exit(1); return true; }
  exit(code: number, out = "", err = "") {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end(out);
    this.stderr.end(err);
    this.emit("exit", code);
    this.emit("close", code);
  }
}

function forward(socket: net.Socket, port: number) {
  const upstream = net.connect(port, "127.0.0.1");
  socket.on("error", () => socket.destroy()).once("close", () => upstream.destroy());
  upstream.on("error", () => upstream.destroy()).once("close", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
}

// Simulate SSH and the remote installer. HTTP, authenticated Env RPC, device trust
// storage, the reverse path to the Hub and pairing run against local test services.
class TestSsh {
  port = 0;
  private forwardedPort = 0;
  private readonly sockets = new Set<net.Socket>();
  readonly steps: string[] = [];
  readonly failures: string[] = [];
  target?: DevicePeerConfig;
  holdInstaller = false;
  install?: FakeChild;
  tunnel?: FakeChild;

  constructor(readonly home: string, private readonly getConnectorToken: () => string) {}

  async listen() {
    this.port = await listenServer(net.createServer(socket => {
      if (!this.forwardedPort) return socket.destroy();
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      forward(socket, this.forwardedPort);
    }));
  }

  spawn(bin: string, args: string[], home?: string) {
    const child = new FakeChild();
    const fail = (detail: string) => { this.failures.push(detail); child.exit(1, "", detail); };
    queueMicrotask(() => {
      if (args[0] === "-G") {
        if (home !== this.home && home !== testEnv.hubHome) return fail("unexpected SSH config directory");
        return child.exit(0, `hostname ${home === this.home ? bookIp : hubIp}\nuser ops\nport 22\n`);
      }
      if (home !== this.home) return fail("unexpected SSH execution on Hub");
      if (path.basename(bin) === "ssh-keyscan") {
        if (args.at(-1) !== bookIp) return fail("wrong fingerprint target");
        this.steps.push("scan");
        return child.exit(0, hostLine + "\n");
      }
      if (args.at(-2) !== alias || !args.includes("StrictHostKeyChecking=yes") || !args.includes("ForwardAgent=no"))
        return fail("wrong SSH target or trust policy");
      const file = args.find(a => a.startsWith("UserKnownHostsFile="))?.match(/="([^"]+)"/)?.[1];
      if (!file) {
        this.steps.push("untrusted");
        return child.exit(255, "", "Host key verification failed.");
      }
      if (!file.startsWith(path.join(this.home, "runtime") + path.sep) || !fs.existsSync(file) || fs.readFileSync(file, "utf8").trim() !== hostLine)
        return fail("unexpected host pin");
      const cmd = args.at(-1)!;
      if (cmd === POSIX_PREPARE_COMMAND) {
        this.steps.push("prepare");
        const result = { port: this.port, nodePath: "/usr/bin/node", platform: "linux" };
        return child.exit(0, PREPARE_MARKER + JSON.stringify(result) + "\n");
      }
      if (args.includes("-R")) {
        const rule = args[args.indexOf("-R") + 1]!;
        const forward = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(rule);
        if (!forward || Number(forward[1]) !== this.port || !cmd.includes("KULO-TUNNEL-READY"))
          return fail("wrong reverse forwarding");
        this.steps.push("tunnel");
        this.tunnel = child;
        this.forwardedPort = Number(forward[2]);
        child.once("close", () => {
          if (this.tunnel !== child) return;
          this.forwardedPort = 0;
          for (const socket of this.sockets) socket.destroy();
        });
        return child.stdout.write("KULO-TUNNEL-READY\n");
      }
      if (!cmd.includes(Buffer.from(INSTALL_REMOTE).toString("base64"))) return fail("unexpected install command");
      this.install = child;
      this.steps.push("install");
      if (this.holdInstaller) {
        child.stdin.once("end", () => child.exit(1));
        return child.stdin.resume();
      }
      child.stdin.once("data", (input: Buffer) => {
        void this.pair(input, child).catch(() => fail("pairing through reverse path failed"));
      });
    });
    return child;
  }

  private async pair(input: Buffer, child: FakeChild) {
    const { hubUrl, inviteToken, apiPrefix, watchStdin } = JSON.parse(input.toString());
    if (hubUrl !== `http://127.0.0.1:${this.port}` || !inviteToken || apiPrefix !== true || watchStdin !== true)
      throw new Error("missing pairing input");
    // The paired connector admits only /api/ and /ws/, and the Hub serves installation
    // assets on this transport only while there is a pending computer invitation.
    const headers = { "x-kulo-connector": this.getConnectorToken(), "x-forwarded-proto": "https" };
    const options = { headers, signal: AbortSignal.timeout(5_000), redirect: "error" as const };
    const installUrl = hubUrl + "/api/connect/install.sh";
    const script = await fetch(installUrl, options);
    const expected = renderPeerInstaller("posix").replaceAll("/connect/peer.mjs", "/api/connect/peer.mjs");
    if (!script.ok || await script.text() !== expected) throw new Error("unexpected installer");
    child.stdout.write(`${INSTALL_STAGE_MARKER}pairing\n`);
    const result = await fetch(hubUrl + "/api/devices/pair", {
      ...options, method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ inviteToken, info: makePairedPeer("studio", "ssh").info }),
    });
    if (!result.ok) throw new Error("test pair failed");
    this.target = await result.json() as DevicePeerConfig;
    if (this.target.hubUrl !== hubUrl) throw new Error("unexpected paired Hub URL");
    if ((await fetch(installUrl, options)).status !== 404) throw new Error("installer remained available");
    this.steps.push("paired");
    child.exit(0);
  }
}

async function setup() {
  const dir = useTempDir("kulo-ssh-flow-");
  const home = path.join(dir, "book"), stateDir = path.join(dir, "state");
  testEnv.hubHome = path.join(dir, "hub");
  stubEnv({ HOME: home, SSH_AUTH_SOCK: undefined });
  for (const [root, host] of [[testEnv.hubHome, hubIp], [home, bookIp]] as const) {
    writeFile(path.join(root, ".ssh", "config"), `Host ${alias}\n  HostName ${host}\n  User ops\n`);
  }
  const peer = makePairedPeer("book", "desktop");
  writeDevicesJson(stateDir, [peer], [], "fixture-hub");
  const { key, cert, spkiSHA256 } = createSelfSignedTlsMaterial();
  const mobile = stubMockMobileConnector({
    hubId: "fixture-hub", spkiSHA256, candidates: [],
    tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
  });
  registerCleanup(() => { for (const spy of mobile.spies) spy.mockRestore(); });
  const ssh = testEnv.ssh = new TestSsh(home, mobile.getToken);
  registerCleanup(() => { testEnv.ssh = undefined; });
  await ssh.listen();
  const fx = await createHubFixture({ config: { stateDir } });
  const { server } = await fx.startHttpServer();
  const hubPort = Number(new URL(server.url).port);
  const port = await listenServer(tls.createServer({ key, cert }, socket => forward(socket, hubPort)));
  const api = createHubApiClient(server.url, peer.clientToken);
  const startBook = () => startEnvAgent({
    envId: peer.id, authToken: peer.envToken, name: "MacBook", rootDir: path.join(home, "runtime"),
    hubUrl: `wss://127.0.0.1:${port}/ws/env`, spkiSHA256, reconnect: false, pairedDevice: true,
  });
  const agent = await startBook();
  const view = async () => (await api.get<DeviceInterconnectionView>("/api/devices")).data;
  await waitFor(async () => (await view()).devices.find(d => d.id === peer.id)?.status === "online");
  expect((await view()).currentDeviceId).toBe(peer.id);
  const listBook = async () => (await api.get<Listing>(`${HOSTS}?sshSourceDeviceId=${peer.id}`)).data;
  const listHub = async () => (await api.get<Listing>(HOSTS)).data;
  const startJob = async () => {
    const result = await api.post<JobResponse>(JOBS, { sshConfigHost: alias, sshSourceDeviceId: peer.id });
    expect(result.status).toBe(202);
    expect(result.data.job).toMatchObject({ sshConfigHost: alias, sshSourceDeviceId: peer.id });
    return result.data.job.jobId;
  };
  const finish = async (id: string) => waitFor(async () => {
    const { job } = (await api.get<JobResponse>(`${JOBS}/${id}`)).data;
    return job && !["running", "cancelling"].includes(job.status) && job;
  }, { diagnose: () => ({ steps: ssh.steps, failures: ssh.failures }) });
  const scan = async () => {
    const source = { alias, sshSourceDeviceId: peer.id };
    const { data } = await api.post<{ fingerprint: string }>(HOSTS + "/scan", source);
    expect(data).toMatchObject({ alias, hostname: bookIp, port: 22, fingerprint: expect.stringContaining("SHA256:") });
    return { ...source, fingerprint: data.fingerprint };
  };
  const trust = async () => {
    const trusted = await api.post(HOSTS + "/trust", await scan());
    expect(trusted.ok).toBe(true);
  };
  return { api, view, agent, listBook, listHub, sshSourceDeviceId: peer.id, ssh, dir, startBook, startJob, finish, scan, trust };
}

describe.skipIf(process.platform === "win32")("device onboarding from a paired computer's SSH configuration", () => {
  it("rejects ambiguous, malformed, and unavailable sources before any SSH operation", async () => {
    const { api, sshSourceDeviceId, ssh, view } = await setup();
    const reject = { status: 400, data: { code: "device_ssh_invalid_source" } };
    expect(await api.get(`${HOSTS}?sshSourceDeviceId=${sshSourceDeviceId}&sshSourceDeviceId=another`)).toMatchObject(reject);
    for (const raw of ["", "local", " book ", "bad/id", null, 1]) {
      expect(await api.post(JOBS, { sshConfigHost: alias, sshSourceDeviceId: raw })).toMatchObject(reject);
      expect(await api.post(HOSTS + "/scan", { alias, sshSourceDeviceId: raw })).toMatchObject(reject);
    }
    expect(await api.post(JOBS, { connectionId: "connection-0123456789abcdef", sshSourceDeviceId })).toMatchObject(reject);
    expect(await api.post(JOBS, { sshConfigHost: alias, connectionId: "connection-0123456789abcdef", sshSourceDeviceId })).toMatchObject(reject);
    expect(await api.post(JOBS, { sshConfigHost: alias, sshSourceDeviceId: "unpaired" })).toMatchObject({
      status: 409, data: { code: "connection_device_offline" },
    });
    expect((await view()).devices.some(d => d.kind === "ssh")).toBe(false);
    expect(ssh.steps).toEqual([]);
    expect(ssh.failures).toEqual([]);
  });

  it("discovers, trusts, pairs and reconnects on the selected computer despite an identical Hub alias", async () => {
    const { dir, api, listHub, listBook, view, sshSourceDeviceId, ssh, agent, startBook, startJob, finish, trust } = await setup();
    expect((await listHub()).hosts).toMatchObject([{ alias, hostname: hubIp }]);
    expect(await listBook()).toMatchObject({ sshSourceDeviceId, sshSupported: true, hosts: [{ alias, hostname: bookIp }] });
    expect(await finish(await startJob())).toMatchObject({ status: "failed", errorCode: "connection_host_untrusted" });
    await trust();
    const added = await finish(await startJob());
    expect(ssh.failures).toEqual([]);
    expect(added).toMatchObject({ status: "succeeded", device: { sshConfigHost: alias, sshSourceDeviceId } });
    expect(ssh.steps).toEqual(["untrusted", "scan", "prepare", "tunnel", "install", "paired"]);
    const paired = ssh.target!;
    expect(added.deviceId).toBe(paired.deviceId);
    const target = await startEnvAgent({
      envId: paired.deviceId, authToken: paired.envToken, rootDir: path.join(dir, "target"),
      hubUrl: paired.hubUrl.replace(/^http:/, "ws:") + "/ws/env", pairedDevice: true,
    });
    const targetOnline = async () => (await view()).devices.some(d => d.id === paired.deviceId && d.status === "online");
    await waitFor(targetOnline);
    expect((await listBook()).hosts[0]?.alreadyDeviceId).toBe(paired.deviceId);
    expect((await listHub()).hosts[0]?.alreadyDeviceId).toBeUndefined();
    const previous = ssh.tunnel;
    await agent.stop();
    await waitFor(() => previous?.killed && !target.registered);
    expect(await listBook()).toMatchObject({ sshSourceDeviceId, sshSupported: false, unsupportedReason: "offline", hosts: [] });
    await startBook();
    await waitFor(() => ssh.tunnel !== previous && target.registered, { timeoutMs: 12_000, diagnose: () => ssh.steps });
    await waitFor(targetOnline);
    expect(ssh.failures).toEqual([]);
    expect(ssh.steps.filter(s => s === "install")).toHaveLength(1);
    expect((await api.del(`/api/devices/${paired.deviceId}`)).ok).toBe(true);
    await waitFor(() => ssh.tunnel?.killed);
  });

  it("requires a fresh fingerprint check if the source reconnects before confirmation", async () => {
    const { api, scan, trust, agent, startBook, listBook, ssh } = await setup();
    const pending = await scan();
    await agent.stop();
    await waitFor(async () => !(await listBook()).sshSupported);
    await startBook();
    await waitFor(async () => (await listBook()).sshSupported);
    const rejected = await api.post<{ code: string }>(HOSTS + "/trust", pending);
    expect(rejected.status).toBe(409);
    expect(rejected.data.code).toBe("device_ssh_trust_expired");
    await trust();
    expect(ssh.steps).toEqual(["scan", "scan"]);
    expect(ssh.failures).toEqual([]);
  });

  it("reports progress during installation and promptly stops the installer if its tunnel drops", async () => {
    const { api, view, startJob, trust, finish, ssh } = await setup();
    await trust();
    ssh.holdInstaller = true;
    const id = await startJob();
    await waitFor(() => ssh.install);
    ssh.install!.stdout.write("downloading\n" + INSTALL_STAGE_MARKER.slice(0, 7));
    ssh.install!.stdout.write(INSTALL_STAGE_MARKER.slice(7) + "installing-deps\n");
    await waitFor(async () => (await api.get<JobResponse>(`${JOBS}/${id}`)).data.job.stage === "installing-deps",
      { timeoutMs: 2_000, diagnose: () => ssh.steps });
    ssh.tunnel!.exit(255);
    expect(await finish(id)).toMatchObject({ status: "failed", errorCode: "device_ssh_tunnel_closed" });
    await waitFor(() => ssh.install?.stdin.writableEnded && ssh.install.exitCode === 1);
    expect((await view()).devices.some(d => d.kind === "ssh")).toBe(false);
    expect(ssh.failures).toEqual([]);
  });

  it("cancels an in-flight installer and removes the pending device and its tunnel", async () => {
    const { api, view, startJob, trust, finish, ssh } = await setup();
    await trust();
    ssh.holdInstaller = true;
    const id = await startJob();
    await waitFor(() => ssh.install, { diagnose: () => ({ steps: ssh.steps, failures: ssh.failures }) });
    expect((await api.post(`${JOBS}/${id}/cancel`, {})).ok).toBe(true);
    expect(await finish(id)).toMatchObject({ status: "cancelled" });
    await waitFor(() => ssh.install?.stdin.writableEnded && ssh.install.exitCode === 1 && ssh.tunnel?.killed);
    expect((await view()).devices.some(d => d.kind === "ssh")).toBe(false);
    expect(ssh.failures).toEqual([]);
  });
});
