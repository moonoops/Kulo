import { createCipheriv, createDecipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tryHandlePeerMuseBleRoute } from "../packages/env/src/peer-muse-ble.js";
import { createPeerMuseBlePairingBridge } from "../packages/hub/src/muse-ble.js";
import {
  b64urlDecode,
  b64urlEncode,
  buildMusePairingTranscript,
  deriveMusePairingSessionKeys,
  encodeMuseBleChunks,
  generateMuseDeviceIdentity,
  MuseBleChunkAssembler,
  museRecordAad,
  museRecordNonce,
} from "../packages/hub/src/remote-agents/muse-ble-pairing.js";
import {
  MuseBlePairingManager,
  type MuseBleRunningTransport,
  type MuseBleTransportCallbacks,
} from "../packages/hub/src/remote-agents/muse-ble-manager.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const VALID_SDK_TOKEN = `mgst_${"A".repeat(42)}A`;

function createMockPhoneAndTransport() {
  let callbacks!: MuseBleTransportCallbacks;
  let stopped = false;
  const rxAssembler = new MuseBleChunkAssembler();
  const receivedFromDevice: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];

  const pushMsg = (msg: Record<string, unknown>) => {
    const w = waiters.shift();
    if (w) w(msg);
    else receivedFromDevice.push(msg);
  };

  const nextDeviceMsg = (timeoutMs = 3_000): Promise<Record<string, unknown>> => {
    const queued = receivedFromDevice.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for BLE notification")), timeoutMs);
      waiters.push((m) => { clearTimeout(timer); resolve(m); });
    });
  };

  const transportFactory = async (
    _input: { bleName: string; advertisementMode: "name-only" | "name-and-service" },
    cbs: MuseBleTransportCallbacks,
  ): Promise<MuseBleRunningTransport> => {
    callbacks = cbs;
    queueMicrotask(() => {
      cbs.onBluetoothState("powered_on");
      cbs.onAdvertising();
    });
    return {
      mtu: () => 163,
      sendPackets: async (packets) => {
        for (const pkt of packets) {
          const msg = rxAssembler.feed(pkt);
          if (msg) pushMsg(JSON.parse(msg.toString("utf8")) as Record<string, unknown>);
        }
      },
      disconnect: () => { stopped = true; },
      stopAdvertising: () => {},
      stop: () => { stopped = true; },
    };
  };

  const writeToDevice = (obj: Record<string, unknown>) => {
    const chunks = encodeMuseBleChunks(Buffer.from(JSON.stringify(obj), "utf8"), 163);
    for (const pkt of chunks) callbacks.onWrite(pkt);
  };

  return {
    transportFactory,
    callbacks: () => callbacks,
    isStopped: () => stopped,
    writeToDevice,
    nextDeviceMsg,
  };
}

describe("Meta Muse macOS CoreBluetooth Community Pairing v5", () => {
  it("matches official RFC 5869 HKDF / HKDFExpand key schedule byte-for-byte", () => {
    const ecdhSecret = Buffer.from("0123456789abcdef".repeat(4), "hex");
    const mobileNonce = Buffer.from("11223344556677889900aabbccddeeff", "hex");
    const deviceNonce = Buffer.from("ffeeddccbbaa00998877665544332211", "hex");
    const transcriptHash = createHash("sha256").update("test-transcript-v5").digest();
    const keys = deriveMusePairingSessionKeys(ecdhSecret, mobileNonce, deviceNonce, transcriptHash);

    expect(keys.mobileTxKey.toString("hex")).toBe("eef8d63746d55eb06fc89d8d9947754837aa21c687627b97d6f39190bae1475d");
    expect(keys.mobileRxKey.toString("hex")).toBe("c294ac322a7df8f298f315d7a5d6365721863c0235e264b217a6241df5137b4e");
    expect(keys.sessionId.toString("hex")).toBe("c66db1c123019f522438125cd0a4ade1");
  });

  it("fragments and reassembles chunked BLE packets and rejects out-of-order frames", () => {
    const payload = Buffer.from("x".repeat(410), "utf8");
    const chunks = encodeMuseBleChunks(payload, 23);
    expect(chunks.length).toBeGreaterThan(10);
    const assembler = new MuseBleChunkAssembler();
    let out: Buffer | null = null;
    for (const c of chunks) out = assembler.feed(c);
    expect(out?.toString("utf8")).toBe(payload.toString("utf8"));

    // Out-of-order packet resets safely
    expect(assembler.feed(chunks[0]!)).toBeNull();
    expect(assembler.feed(chunks[2]!)).toBeNull();
    // Unchunked packet passes through verbatim
    const plain = Buffer.from('{"action":"get_device_info"}');
    expect(assembler.feed(plain)?.toString("utf8")).toBe(plain.toString("utf8"));
  });

  it("generates locally administered MAC, gadget-<suffix> nodeId, and <=8-byte MG-<HEX> BLE name", () => {
    const ident = generateMuseDeviceIdentity(() => Buffer.from([0xab, 0xcd, 0xef, 0x12, 0x34, 0x56]));
    expect(ident.mac).toBe("aa:cd:ef:12:34:56");
    expect(ident.suffix).toBe("123456");
    expect(ident.nodeId).toBe("gadget-123456");
    expect(ident.deviceId).toBe("hatch-link:aa:cd:ef:12:34:56");
    expect(ident.bleName).toBe("MG-3456");
    // 3 (Flags) + 18 (128-bit Service UUID) + 2 (AD header) + bleName bytes must fit in 31-byte legacy ADV
    expect(3 + 18 + 2 + Buffer.byteLength(ident.bleName, "utf8")).toBeLessThanOrEqual(31);
  });

  it("persists a stable BLE identity across retries and manager restarts until cleared", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-muse-ble-id-"));
    try {
      const seenModes: string[] = [];
      const makeManager = () => new MuseBlePairingManager({
        stateDir,
        hostName: "TestMac.local",
        redact: (s) => s,
        createTransport: async (input, cbs) => {
          seenModes.push(input.advertisementMode);
          queueMicrotask(() => { cbs.onBluetoothState("powered_on"); cbs.onAdvertising(); });
          return { mtu: () => 163, sendPackets: async () => {}, disconnect: () => {}, stopAdvertising: () => {}, stop: () => {} };
        },
        getAccount: async (id) => ({ accountId: id, agentKind: "muse", enabled: true }),
        getExistingCredentials: async () => undefined,
        commitPairing: async () => {},
      });

      const m1 = makeManager();
      const s1 = await m1.startPairing("muse");
      expect(s1.advertisementMode).toBe("name-and-service");
      expect(seenModes).toEqual(["name-and-service"]);
      expect(s1.hostName).toBe("TestMac");
      expect(s1.pairingSource).toBe("hub");
      expect(s1.bleName).toMatch(/^MG-[0-9A-F]{4}$/);
      m1.stopPairing("muse");
      const s2 = await m1.startPairing("muse");
      expect(s2.bleName).toBe(s1.bleName);
      expect(s2.nodeId).toBe(s1.nodeId);
      m1.close();

      // Reloaded manager instance reuses the same persisted identity
      const m2 = makeManager();
      const s3 = await m2.startPairing("muse");
      expect(s3.bleName).toBe(s1.bleName);
      expect(s3.nodeId).toBe(s1.nodeId);
      m2.stopPairing("muse");

      // Clearing identity forces a fresh identity on next start
      m2.clearIdentity("muse");
      const s4 = await m2.startPairing("muse");
      expect(s4.nodeId).not.toBe(s1.nodeId);
      m2.close();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("completes full Community Pairing v5 handshake, verifies tokens against fetch_vms, and commits credentials", async () => {
    const mock = createMockPhoneAndTransport();
    const committed: Array<{ accountId: string; pairingJson: string; sdkToken?: string }> = [];
    const fetchCalls: string[] = [];

    const manager = new MuseBlePairingManager({
      allowPrivateNetwork: true,
      chunkStaggerMs: 0,
      shutdownDelayMs: 20,
      redact: (s) => s,
      createTransport: mock.transportFactory,
      baseFetch: (async (url: string | URL) => {
        fetchCalls.push(String(url));
        return Response.json({
          vm_list: [{ vm_id: "vm-muse-1", vm_auth_token: "vm_tok_123", default: true }],
        });
      }) as typeof fetch,
      getAccount: async (id) => ({ accountId: id, agentKind: "muse", enabled: true }),
      getExistingCredentials: async () => undefined,
      commitPairing: async (accountId, data) => { committed.push({ accountId, ...data }); },
    });

    const started = await manager.startPairing("muse", { sdkToken: VALID_SDK_TOKEN });
    expect(started.supported).toBe(true);
    expect(started.advertisementMode).toBe("name-and-service");
    expect(started.bleName).toMatch(/^MG-[0-9A-F]{4}$/);
    expect(started.nodeId).toMatch(/^gadget-[0-9a-f]{6}$/);

    // Wait microtask for advertising
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getStatus("muse").state).toBe("advertising");

    // Phone subscribes and queries device_info
    mock.callbacks().onSubscribed(163);
    expect(manager.getStatus("muse").state).toBe("connected");
    mock.writeToDevice({ action: "get_device_info" });
    const devInfo = await mock.nextDeviceMsg();
    expect(devInfo.type).toBe("device_info");
    expect(devInfo.node_id).toBe(started.nodeId);
    expect(devInfo.pairing_protocol).toBe(5);
    expect(devInfo.pairing_auth).toBe("none");
    expect(devInfo.pairing_policy).toBe("confirm_app");
    expect(devInfo.network_ready).toBe(true);

    // Phone sends pairing_client_hello
    const phoneEcdh = createECDH("prime256v1");
    phoneEcdh.generateKeys();
    const mobilePub = phoneEcdh.getPublicKey(undefined, "uncompressed");
    const mobileNonce = randomBytes(16);
    mock.writeToDevice({
      action: "pairing_client_hello",
      version: 5,
      pairing_auth: "none",
      pairing_policy: "confirm_app",
      mobile_pub: b64urlEncode(mobilePub),
      mobile_nonce: b64urlEncode(mobileNonce),
    });

    const ready = await mock.nextDeviceMsg();
    expect(ready.type).toBe("pairing_ready");
    expect(ready.node_id).toBe(started.nodeId);

    // Phone derives identical session keys and verifies transcript_hash
    const devicePub = b64urlDecode(ready.device_pub);
    const deviceNonce = b64urlDecode(ready.device_nonce);
    const transcript = buildMusePairingTranscript({
      deviceId: String(ready.device_id),
      nodeId: String(ready.node_id),
      mac: String(ready.mac),
      firmwareVersion: String(ready.firmware_version),
      mobilePub: b64urlEncode(mobilePub),
      devicePub: String(ready.device_pub),
      mobileNonce: b64urlEncode(mobileNonce),
      deviceNonce: String(ready.device_nonce),
    });
    const transcriptHash = createHash("sha256").update(transcript, "utf8").digest();
    expect(b64urlEncode(transcriptHash)).toBe(ready.transcript_hash);

    const shared = phoneEcdh.computeSecret(devicePub);
    const { mobileTxKey, mobileRxKey, sessionId } = deriveMusePairingSessionKeys(shared, mobileNonce, deviceNonce, transcriptHash);
    const sessionIdB64 = b64urlEncode(sessionId);
    expect(sessionIdB64).toBe(ready.session_id);

    let phoneTxCounter = 0n;
    let phoneRxCounter = 0n;
    const sendEncrypted = (payload: Record<string, unknown>) => {
      const c = phoneTxCounter++;
      const cipher = createCipheriv("aes-256-gcm", mobileTxKey, museRecordNonce(0, c));
      cipher.setAAD(museRecordAad(sessionIdB64, 0, c));
      const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      mock.writeToDevice({
        action: "pairing_encrypted",
        session_id: sessionIdB64,
        counter: c.toString(),
        ciphertext: b64urlEncode(ct),
        tag: b64urlEncode(tag),
      });
    };
    const readEncrypted = async () => {
      const env = await mock.nextDeviceMsg();
      expect(env.type).toBe("pairing_encrypted");
      expect(env.session_id).toBe(sessionIdB64);
      const c = phoneRxCounter++;
      expect(env.counter).toBe(c.toString());
      const decipher = createDecipheriv("aes-256-gcm", mobileRxKey, museRecordNonce(1, c));
      decipher.setAAD(museRecordAad(sessionIdB64, 1, c));
      decipher.setAuthTag(b64urlDecode(env.tag));
      const pt = Buffer.concat([decipher.update(b64urlDecode(env.ciphertext)), decipher.final()]).toString("utf8");
      return JSON.parse(pt) as Record<string, unknown>;
    };

    // 1. pairing_client_finished -> pairing_confirmed (carrying sdk_token!)
    sendEncrypted({ action: "pairing_client_finished" });
    const confirmed = await readEncrypted();
    expect(confirmed).toEqual({ type: "status", status: "pairing_confirmed", sdk_token: VALID_SDK_TOKEN });

    // 2. wifi_scan -> open "Use current connection"
    sendEncrypted({ action: "wifi_scan" });
    const scan = await readEncrypted();
    expect(scan).toEqual({
      type: "wifi_scan_result",
      networks: [{ ssid: "Use current connection", rssi: -40, secure: false }],
    });

    // 3. provision_v2 -> wifi_connecting -> wifi_connected -> auth_ok + vault commit
    sendEncrypted({
      action: "provision_v2",
      ssid: "Use current connection",
      password: "",
      access_token: "muse_dev_acc_123",
      refresh_token: "hatch_refresh:muse_dev_ref_456",
      token_type: "device",
      username: "test-user",
      api_url: "https://hatch-api.meta.ai",
      api_url_v2: "https://api.muse.ai",
      noise_host: "hatch.metaaivm.com",
      preferred_vm_id: "vm-muse-1",
    });
    expect(await readEncrypted()).toEqual({ type: "status", status: "wifi_connecting" });
    expect(await readEncrypted()).toEqual({ type: "status", status: "wifi_connected" });
    expect(await readEncrypted()).toEqual({ type: "status", status: "auth_ok" });

    expect(fetchCalls).toEqual(["https://api.muse.ai/fetch_vms"]);
    expect(committed).toHaveLength(1);
    expect(committed[0]!.sdkToken).toBe(VALID_SDK_TOKEN);
    const saved = JSON.parse(committed[0]!.pairingJson) as Record<string, unknown>;
    expect(saved.access_token).toBe("muse_dev_acc_123");
    expect(saved.refresh_token).toBe("hatch_refresh:muse_dev_ref_456");
    expect(saved.node_id).toBe(started.nodeId);
    expect(saved.preferred_vm_id).toBe("vm-muse-1");

    await new Promise((r) => setTimeout(r, 5));
    expect(manager.getStatus("muse").state).toBe("paired");

    await new Promise((r) => setTimeout(r, 40));
    expect(mock.isStopped()).toBe(true);
    manager.close();
  });

  it("surfaces awaiting_permission for undetermined TCC state, actionable errors, and provision failures", async () => {
    let callbacks!: MuseBleTransportCallbacks;
    const manager = new MuseBlePairingManager({
      hostName: "StudioMini.local",
      allowPrivateNetwork: true,
      chunkStaggerMs: 0,
      shutdownDelayMs: 20,
      redact: (s) => s.replaceAll("SECRET_LEAK", "[redacted]"),
      createTransport: async (_in, cbs) => {
        callbacks = cbs;
        return {
          mtu: () => 163,
          sendPackets: async () => {},
          disconnect: () => {},
          stopAdvertising: () => {},
          stop: () => {},
        };
      },
      baseFetch: (async () => Response.json({ vm_list: [] }, { status: 401 })) as typeof fetch,
      getAccount: async (id) => ({ accountId: id, agentKind: "muse", enabled: true }),
      getExistingCredentials: async () => undefined,
      commitPairing: async () => {},
    });

    await manager.startPairing("muse");
    callbacks.onAuthorization?.("not_determined");
    const waiting = manager.getStatus("muse");
    expect(waiting.state).toBe("awaiting_permission");
    expect(waiting.hostName).toBe("StudioMini");

    callbacks.onBluetoothState("powered_on");
    expect(manager.getStatus("muse").state).toBe("starting");
    callbacks.onAdvertising();
    expect(manager.getStatus("muse").state).toBe("advertising");

    callbacks.onStopped("helper crashed SECRET_LEAK");
    const crashed = manager.getStatus("muse");
    expect(crashed.state).toBe("error");
    expect(crashed.error).toContain("[redacted]");
    expect(crashed.error).not.toContain("SECRET_LEAK");

    await manager.startPairing("muse");
    callbacks.onAuthorization?.("denied");
    const denied = manager.getStatus("muse");
    expect(denied.state).toBe("error");
    expect(denied.error).toContain("蓝牙权限");
    expect(denied.error).toContain("StudioMini");

    await manager.startPairing("muse");
    callbacks.onBluetoothState("powered_off");
    const off = manager.getStatus("muse");
    expect(off.error).toContain("未开启");
    expect(off.error).toContain("StudioMini");
    manager.close();
  });

  it("transitions immediately to error state when provision_v2 credential verification fails", async () => {
    const mock = createMockPhoneAndTransport();
    const manager = new MuseBlePairingManager({
      hostName: "StudioMini.local",
      allowPrivateNetwork: true,
      chunkStaggerMs: 0,
      shutdownDelayMs: 20,
      redact: (s) => s,
      createTransport: mock.transportFactory,
      baseFetch: (async () => Response.json({ vm_list: [] }, { status: 401 })) as typeof fetch,
      getAccount: async (id) => ({ accountId: id, agentKind: "muse", enabled: true }),
      getExistingCredentials: async () => undefined,
      commitPairing: async () => {},
    });

    await manager.startPairing("muse", { sdkToken: VALID_SDK_TOKEN });
    await new Promise((r) => setTimeout(r, 10));
    mock.callbacks().onSubscribed(163);

    const phoneEcdh = createECDH("prime256v1");
    phoneEcdh.generateKeys();
    const mobilePub = phoneEcdh.getPublicKey(undefined, "uncompressed");
    const mobileNonce = randomBytes(16);
    mock.writeToDevice({
      action: "pairing_client_hello",
      version: 5,
      pairing_auth: "none",
      pairing_policy: "confirm_app",
      mobile_pub: b64urlEncode(mobilePub),
      mobile_nonce: b64urlEncode(mobileNonce),
    });
    const ready = await mock.nextDeviceMsg();
    const devicePub = b64urlDecode(ready.device_pub);
    const deviceNonce = b64urlDecode(ready.device_nonce);
    const transcript = buildMusePairingTranscript({
      deviceId: String(ready.device_id),
      nodeId: String(ready.node_id),
      mac: String(ready.mac),
      firmwareVersion: String(ready.firmware_version),
      mobilePub: b64urlEncode(mobilePub),
      devicePub: String(ready.device_pub),
      mobileNonce: b64urlEncode(mobileNonce),
      deviceNonce: String(ready.device_nonce),
    });
    const transcriptHash = createHash("sha256").update(transcript, "utf8").digest();
    const shared = phoneEcdh.computeSecret(devicePub);
    const { mobileTxKey, mobileRxKey, sessionId } = deriveMusePairingSessionKeys(shared, mobileNonce, deviceNonce, transcriptHash);
    const sessionIdB64 = b64urlEncode(sessionId);

    let txC = 0n;
    let rxC = 0n;
    const sendEnc = (payload: Record<string, unknown>) => {
      const c = txC++;
      const cipher = createCipheriv("aes-256-gcm", mobileTxKey, museRecordNonce(0, c));
      cipher.setAAD(museRecordAad(sessionIdB64, 0, c));
      const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
      mock.writeToDevice({
        action: "pairing_encrypted",
        session_id: sessionIdB64,
        counter: c.toString(),
        ciphertext: b64urlEncode(ct),
        tag: b64urlEncode(cipher.getAuthTag()),
      });
    };
    const readEnc = async () => {
      const env = await mock.nextDeviceMsg();
      const c = rxC++;
      const decipher = createDecipheriv("aes-256-gcm", mobileRxKey, museRecordNonce(1, c));
      decipher.setAAD(museRecordAad(sessionIdB64, 1, c));
      decipher.setAuthTag(b64urlDecode(env.tag));
      return JSON.parse(Buffer.concat([decipher.update(b64urlDecode(env.ciphertext)), decipher.final()]).toString("utf8"));
    };

    sendEnc({ action: "pairing_client_finished" });
    expect((await readEnc()).status).toBe("pairing_confirmed");
    sendEnc({
      action: "provision_v2",
      ssid: "Use current connection",
      password: "",
      access_token: "bad_acc",
      refresh_token: "bad_ref",
      token_type: "device",
      username: "u",
      api_url_v2: "https://api.muse.ai",
      noise_host: "hatch.metaaivm.com",
    });
    expect((await readEnc()).status).toBe("wifi_connecting");
    expect((await readEnc()).status).toBe("wifi_connected");
    expect((await readEnc()).status).toBe("auth_failed");

    await new Promise((r) => setTimeout(r, 5));
    const failedStatus = manager.getStatus("muse");
    expect(failedStatus.state).toBe("error");
    expect(failedStatus.error).toContain("校验失败");
    await new Promise((r) => setTimeout(r, 40));
    expect(mock.isStopped()).toBe(true);
    manager.close();
  });

  it("supports Peer-local BLE pairing that commits credentials back to the remote Hub", async () => {
    const fixture = await createHubFixture({ enableLocalEnv: false, http: true });
    const base = fixture.server!.localUrl;
    const hubHeaders = {
      authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      origin: base,
      "content-type": "application/json",
    };

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: hubHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: hubHeaders,
      body: JSON.stringify({ agentKind: "muse", displayName: "Peer Muse" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot } = (await connectRes.json()) as { bot: { accountId: string } };

    const mock = createMockPhoneAndTransport();
    const bridge = createPeerMuseBlePairingBridge({
      hostName: "LaptopPeer.local",
      allowPrivateNetwork: true,
      chunkStaggerMs: 0,
      shutdownDelayMs: 20,
      createTransport: mock.transportFactory,
      baseFetch: (async () => Response.json({
        vm_list: [{ vm_id: "vm-peer-1", vm_auth_token: "vm_tok_peer", default: true }],
      })) as typeof fetch,
    });

    const hubApi = {
      async getPersonalBots() {
        const res = await fetch(`${base}/api/remote-agents/bots`, { headers: hubHeaders });
        return await res.json();
      },
      async commitMusePairing(accountId: string, patch: { musePairingJson: string; museSdkToken?: string }) {
        const res = await fetch(`${base}/api/remote-agents/bots/${encodeURIComponent(accountId)}`, {
          method: "PATCH",
          headers: hubHeaders,
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      },
    };

    const peerServer = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (tryHandlePeerMuseBleRoute(req, res, pathname, bridge, hubApi)) return;
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", resolve));
    const peerPort = (peerServer.address() as { port: number }).port;
    const peerBase = `http://127.0.0.1:${peerPort}`;

    try {
      // Rejects proxied requests lacking local control
      const proxied = await fetch(`${peerBase}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, {
        headers: { "x-forwarded-for": "203.0.113.10" },
      });
      expect(proxied.status).toBe(403);

      // GET reports local-peer host identity
      const idleRes = await fetch(`${peerBase}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`);
      expect(idleRes.status).toBe(200);
      const idle = (await idleRes.json()) as { state: string; hostName?: string; pairingSource?: string };
      expect(idle.state).toBe("idle");
      expect(idle.hostName).toBe("LaptopPeer");
      expect(idle.pairingSource).toBe("local-peer");

      // POST starts local BLE pairing
      const startRes = await fetch(`${peerBase}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sdkToken: VALID_SDK_TOKEN }),
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { bleName: string; nodeId: string; pairingSource: string };
      expect(started.pairingSource).toBe("local-peer");
      expect(started.bleName).toMatch(/^MG-[0-9A-F]{4}$/);

      await new Promise((r) => setTimeout(r, 10));
      mock.callbacks().onSubscribed(163);

      const phoneEcdh = createECDH("prime256v1");
      phoneEcdh.generateKeys();
      const mobilePub = phoneEcdh.getPublicKey(undefined, "uncompressed");
      const mobileNonce = randomBytes(16);
      mock.writeToDevice({
        action: "pairing_client_hello",
        version: 5,
        pairing_auth: "none",
        pairing_policy: "confirm_app",
        mobile_pub: b64urlEncode(mobilePub),
        mobile_nonce: b64urlEncode(mobileNonce),
      });
      const ready = await mock.nextDeviceMsg();
      const devicePub = b64urlDecode(ready.device_pub);
      const deviceNonce = b64urlDecode(ready.device_nonce);
      const transcript = buildMusePairingTranscript({
        deviceId: String(ready.device_id),
        nodeId: String(ready.node_id),
        mac: String(ready.mac),
        firmwareVersion: String(ready.firmware_version),
        mobilePub: b64urlEncode(mobilePub),
        devicePub: String(ready.device_pub),
        mobileNonce: b64urlEncode(mobileNonce),
        deviceNonce: String(ready.device_nonce),
      });
      const transcriptHash = createHash("sha256").update(transcript, "utf8").digest();
      const shared = phoneEcdh.computeSecret(devicePub);
      const { mobileTxKey, mobileRxKey, sessionId } = deriveMusePairingSessionKeys(shared, mobileNonce, deviceNonce, transcriptHash);
      const sessionIdB64 = b64urlEncode(sessionId);

      let txC = 0n;
      let rxC = 0n;
      const sendEnc = (payload: Record<string, unknown>) => {
        const c = txC++;
        const cipher = createCipheriv("aes-256-gcm", mobileTxKey, museRecordNonce(0, c));
        cipher.setAAD(museRecordAad(sessionIdB64, 0, c));
        const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
        mock.writeToDevice({
          action: "pairing_encrypted",
          session_id: sessionIdB64,
          counter: c.toString(),
          ciphertext: b64urlEncode(ct),
          tag: b64urlEncode(cipher.getAuthTag()),
        });
      };
      const readEnc = async () => {
        const env = await mock.nextDeviceMsg();
        const c = rxC++;
        const decipher = createDecipheriv("aes-256-gcm", mobileRxKey, museRecordNonce(1, c));
        decipher.setAAD(museRecordAad(sessionIdB64, 1, c));
        decipher.setAuthTag(b64urlDecode(env.tag));
        return JSON.parse(Buffer.concat([decipher.update(b64urlDecode(env.ciphertext)), decipher.final()]).toString("utf8"));
      };

      sendEnc({ action: "pairing_client_finished" });
      expect((await readEnc()).sdk_token).toBe(VALID_SDK_TOKEN);
      sendEnc({
        action: "provision_v2",
        ssid: "Use current connection",
        password: "",
        access_token: "muse_peer_acc",
        refresh_token: "hatch_refresh:muse_peer_ref",
        token_type: "device",
        username: "peer-user",
        api_url_v2: "https://api.muse.ai",
        noise_host: "hatch.metaaivm.com",
        preferred_vm_id: "vm-peer-1",
      });
      expect((await readEnc()).status).toBe("wifi_connecting");
      expect((await readEnc()).status).toBe("wifi_connected");
      expect((await readEnc()).status).toBe("auth_ok");

      // Remote Hub now holds the saved Muse SDK credentials
      const hubSnapRes = await fetch(`${base}/api/remote-agents/bots`, { headers: hubHeaders });
      const hubSnap = (await hubSnapRes.json()) as { bots: Array<{ accountId: string; hasMuseSdk?: boolean; museSdkNodeId?: string; museSdkHasToken?: boolean }> };
      const savedBot = hubSnap.bots.find((b) => b.accountId === bot.accountId);
      expect(savedBot?.hasMuseSdk).toBe(true);
      expect(savedBot?.museSdkHasToken).toBe(true);
      expect(savedBot?.museSdkNodeId).toBe(started.nodeId);

      // Re-pairing via Peer without pasting SDK Token returns actionable 400
      const repairNoTok = await fetch(`${peerBase}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(repairNoTok.status).toBe(400);
      expect(((await repairNoTok.json()) as { error: string }).error).toContain("SDK Token");
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => peerServer.close(() => resolve()));
    }
  });

  it("exposes GET/POST/DELETE /api/remote-agents/bots/:id/muse-ble-pair HTTP routes with validation", async () => {
    const fixture = await createHubFixture({ enableLocalEnv: false, http: true });
    const base = fixture.server!.localUrl;
    const headers = {
      authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      origin: base,
      "content-type": "application/json",
    };

    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentKind: "muse", displayName: "我的 Muse" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot } = (await connectRes.json()) as { bot: { accountId: string } };

    // GET status works cleanly
    const getRes = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, { headers });
    expect(getRes.status).toBe(200);
    const status = (await getRes.json()) as { state: string; supported: boolean };
    expect(status.state).toBe("idle");
    expect(typeof status.supported).toBe("boolean");

    // POST rejects malformed SDK token when private network isn't enabled
    const badTok = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdkToken: "not-a-valid-token" }),
    });
    expect(badTok.status).toBe(400);

    // DELETE stops cleanly and returns idle
    const delRes = await fetch(`${base}/api/remote-agents/bots/${bot.accountId}/muse-ble-pair`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { state: string }).state).toBe("idle");
  });
});
