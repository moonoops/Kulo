// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import {
  HubSignalRoomDurableObject, SignalAuthDurableObject,
  type CfDurableObjectNamespace, type CfDurableObjectState, type CfWebSocket, type CfWebSocketPair,
  type CfWebSocketRequestResponsePair, type CloudflareSignalWorkerEnv,
} from "../src/adapters/cloudflare-worker.js";
import {
  base64UrlEncode, buildHubGrantVoucherMessage, buildHubRevokeProofMessage, buildHubWsProofMessage,
  buildPairingAttestClientData, buildSignalAttestClientData, deriveRoomId,
  type SignalBundleId, type SignalEnv, type SignalPlatform,
} from "../src/index.js";
import type { SignalRoomStorage, SignalRoomStorageTx } from "../src/core/room-engine.js";

export const TEAM = "TESTTEAM42";
export const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);
export const SEAL_SETTING = "k1:" + Buffer.alloc(32, 0x51).toString("base64url");
export const DEV_SECRET = Buffer.alloc(32, 0x67).toString("base64url");
export const SAMPLE_SPKI = "ab".repeat(32);

function sha256(...parts: (Buffer | string)[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function word(value: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  bytes.writeUIntBE(value, 0, length);
  return bytes;
}

type Cbor = number | string | Buffer | Cbor[] | Map<number | string, Cbor>;

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  const width = value <= 0xff ? 1 : value <= 0xffff ? 2 : 4;
  return Buffer.concat([Buffer.from([(major << 5) | (width === 1 ? 24 : width === 2 ? 25 : 26)]), word(value, width)]);
}

function cbor(value: Cbor): Buffer {
  if (typeof value === "number") return value < 0 ? cborHead(1, -1 - value) : cborHead(0, value);
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    const bytes = Buffer.from(value);
    return Buffer.concat([cborHead(typeof value === "string" ? 3 : 2, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  const entries = Array.from(value, ([k, item]) => [cbor(k), cbor(item)] as const);
  entries.sort(([a], [b]) => Buffer.compare(a, b));
  return Buffer.concat([cborHead(5, entries.length), ...entries.flat()]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const width = body.length <= 0xff ? 1 : 2;
  const length = body.length < 128 ? word(body.length, 1) : Buffer.concat([word(0x80 | width, 1), word(body.length, width)]);
  return Buffer.concat([word(tag, 1), length, body]);
}

function oid(value: string): Buffer {
  const [first, second, ...tail] = value.split(".").map(Number);
  const bytes = [first! * 40 + second!];
  for (let component of tail) {
    const groups = [component & 127];
    while ((component = Math.floor(component / 128)) > 0) groups.unshift((component & 127) | 128);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

const sequence = (...values: Buffer[]) => der(0x30, ...values);
const integer = (value: number) => der(0x02, word(value, 1));
const octet = (value: Buffer) => der(0x04, value);
const yes = der(0x01, Buffer.from([0xff]));
const utc = (text: string) => der(0x17, Buffer.from(text, "ascii"));
const algorithm = (hash: "sha256" | "sha384") => sequence(oid(hash === "sha256" ? "1.2.840.10045.4.3.2" : "1.2.840.10045.4.3.3"));
const dn = (name: string) => sequence(der(0x31, sequence(oid("2.5.4.3"), der(0x0c, Buffer.from(name)))));

interface CertKey { name: string; publicKey: KeyObject; privateKey: KeyObject; hash: "sha256" | "sha384" }

function makeEcKey(name: string, curve: "prime256v1" | "secp384r1"): CertKey {
  const keys = generateKeyPairSync("ec", { namedCurve: curve });
  return { name, ...keys, hash: curve === "secp384r1" ? "sha384" : "sha256" };
}

function makeCert(subject: CertKey, issuer: CertKey, serial: number, opts: { ca?: boolean; pathLen?: number; nonce?: Buffer } = {}) {
  const exts: Buffer[] = [];
  const constraints = opts.ca ? [yes] : [];
  if (opts.pathLen !== undefined) constraints.push(integer(opts.pathLen));
  exts.push(sequence(oid("2.5.29.19"), yes, octet(sequence(...constraints))));
  const usageBits = opts.ca ? [2, 0x04] : [7, 0x80];
  exts.push(sequence(oid("2.5.29.15"), yes, octet(der(0x03, Buffer.from(usageBits)))));
  if (opts.nonce) {
    exts.push(sequence(oid("1.2.840.113635.100.8.2"), octet(sequence(der(0xa1, octet(opts.nonce))))));
  }
  const alg = algorithm(issuer.hash);
  const tbs = sequence(
    der(0xa0, integer(2)), integer(serial), alg, dn(issuer.name),
    sequence(utc("200101000000Z"), utc("400101000000Z")), dn(subject.name),
    subject.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...exts)),
  );
  const signature = sign(issuer.hash, tbs, issuer.privateKey);
  return sequence(tbs, alg, der(0x03, Buffer.from([0]), signature));
}

export function createAttestAuthority() {
  const rootKey = makeEcKey("Signal Test Root", "secp384r1");
  const issuer = makeEcKey("Signal Test Intermediate", "prime256v1");
  return {
    root: makeCert(rootKey, rootKey, 1, { ca: true }),
    intermediate: makeCert(issuer, rootKey, 2, { ca: true, pathLen: 0 }),
    issuer,
  };
}
export type AttestAuthority = ReturnType<typeof createAttestAuthority>;

export function createAppleDevice() {
  const leaf = makeEcKey("Signal Test Device", "prime256v1");
  const jwk = leaf.publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const id = sha256(Buffer.from([4]), x, y);
  return { leaf, x, y, id, keyId: id.toString("base64") };
}
export type AppleDevice = ReturnType<typeof createAppleDevice>;

const prodAaguid = Buffer.concat([Buffer.from("appattest"), Buffer.alloc(7)]);
const devAaguid = Buffer.from("appattestdevelop");

export function createAppleAttestation(
  authority: AttestAuthority,
  device: AppleDevice,
  opts: { env: SignalEnv; bundleId: SignalBundleId; clientData: Uint8Array },
): string {
  const coseKey = cbor(new Map<number | string, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, device.x], [-3, device.y]]));
  const authData = Buffer.concat([
    sha256(TEAM + "." + opts.bundleId),
    word(0x40, 1),
    word(0, 4),
    opts.env === "sandbox" ? devAaguid : prodAaguid,
    word(device.id.length, 2),
    device.id,
    coseKey,
  ]);
  const nonce = sha256(authData, sha256(Buffer.from(opts.clientData)));
  const leafCert = makeCert(device.leaf, authority.issuer, 3, { nonce });
  return cbor(new Map<string | number, Cbor>([
    ["fmt", "apple-appattest"],
    ["attStmt", new Map<string | number, Cbor>([["x5c", [leafCert, authority.intermediate]]])],
    ["authData", authData],
  ])).toString("base64url");
}

export function createAppleAssertion(
  device: AppleDevice,
  opts: { bundleId: SignalBundleId; clientData: Uint8Array; count: number; raw?: boolean },
): string {
  const authData = Buffer.concat([sha256(TEAM + "." + opts.bundleId), word(0x40, 1), word(opts.count, 4)]);
  const nonce = sha256(authData, sha256(Buffer.from(opts.clientData)));
  const signature = sign("sha256", nonce, {
    key: device.leaf.privateKey,
    dsaEncoding: opts.raw ? "ieee-p1363" : "der",
  });
  return cbor(new Map<string | number, Cbor>([
    ["signature", signature],
    ["authenticatorData", authData],
  ])).toString("base64url");
}

export async function createHubRoomIdentity() {
  const pair = generateKeyPairSync("ed25519");
  const spkiDer = pair.publicKey.export({ type: "spki", format: "der" });
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  const roomPublicKey = rawPub.toString("base64url");
  const roomId = await deriveRoomId(roomPublicKey);
  const signBytes = (data: Uint8Array) => sign(null, Buffer.from(data), pair.privateKey).toString("base64url");
  return {
    roomId,
    roomPublicKey,
    privateKey: pair.privateKey,
    signVoucher(fields: Parameters<typeof buildHubGrantVoucherMessage>[0]): string {
      return signBytes(buildHubGrantVoucherMessage(fields));
    },
    signWsProof(fields: { clusterEpoch: number; ts: number; nonce: string }): string {
      const sig = signBytes(buildHubWsProofMessage({ roomId, ...fields }));
      return `${fields.ts}.${fields.nonce}.${sig}`;
    },
    signRevoke(fields: Omit<Parameters<typeof buildHubRevokeProofMessage>[0], "roomId">): string {
      return signBytes(buildHubRevokeProofMessage({ roomId, ...fields }));
    },
  };
}
export type HubRoomIdentity = Awaited<ReturnType<typeof createHubRoomIdentity>>;

export function createPlayIntegritySigner(kid = "google-pi-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const certDigestBytes = randomBytes(32);
  return {
    certDigestHex: certDigestBytes.toString("hex"),
    certDigestB64Url: certDigestBytes.toString("base64url"),
    publicJwk: { kid, kty: "EC" as const, crv: "P-256" as const, x: jwk.x!, y: jwk.y!, alg: "ES256" as const },
    signToken(payload: object): string {
      const header = Buffer.from(JSON.stringify({ alg: "ES256", kid })).toString("base64url");
      const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const sig = sign("sha256", Buffer.from(`${header}.${body}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
      return `${header}.${body}.${sig}`;
    },
    buildValidSignalToken(opts: {
      challenge: string; roomId: string; deviceId: string; env: SignalEnv; now: number;
      overrides?: Record<string, unknown>;
    }): string {
      const clientData = buildSignalAttestClientData({
        challenge: opts.challenge, roomId: opts.roomId, deviceId: opts.deviceId,
        env: opts.env, platform: "android", bundleId: "io.kulo.app",
      });
      const nonce = base64UrlEncode(sha256(Buffer.from(clientData)));
      return this.signToken({
        requestDetails: { requestPackageName: "io.kulo.app", nonce, timestampMillis: String(opts.now) },
        appIntegrity: {
          appRecognitionVerdict: "PLAY_RECOGNIZED",
          packageName: "io.kulo.app",
          certificateSha256Digests: [certDigestBytes.toString("base64url")],
        },
        deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
        ...opts.overrides,
      });
    },
    buildValidPairingToken(opts: { challenge: string; sessionId: string; env: SignalEnv; now: number }): string {
      const clientData = buildPairingAttestClientData({
        challenge: opts.challenge, sessionId: opts.sessionId,
        env: opts.env, platform: "android", bundleId: "io.kulo.app",
      });
      const nonce = base64UrlEncode(sha256(Buffer.from(clientData)));
      return this.signToken({
        requestDetails: { requestPackageName: "io.kulo.app", nonce, timestampMillis: String(opts.now) },
        appIntegrity: {
          appRecognitionVerdict: "PLAY_RECOGNIZED",
          packageName: "io.kulo.app",
          certificateSha256Digests: [certDigestBytes.toString("base64url")],
        },
        deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
      });
    },
  };
}

/** Storage snapshot tracking exact SQLite put() writes to assert zero hot-path writes. */
export class MockDurableStorage implements SignalRoomStorage {
  entries = new Map<string, unknown>();
  alarmAt: number | null = null;
  putCount = 0;
  deleteAllCount = 0;
  #tail = Promise.resolve();

  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.entries.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.putCount++;
    this.entries.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.deleteAllCount++;
    this.entries.clear();
  }
  async setAlarm(time: number): Promise<void> {
    this.alarmAt = time;
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
  transaction<T>(operation: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T> {
    const work = this.#tail.then(async () => {
      const snapEntries = structuredClone(this.entries);
      let snapAlarm = this.alarmAt;
      let snapPuts = 0;
      const tx: SignalRoomStorageTx = {
        get: async <U>(key: string) => structuredClone(snapEntries.get(key)) as U | undefined,
        put: async <U>(key: string, value: U) => { snapPuts++; snapEntries.set(key, structuredClone(value)); },
        setAlarm: async (time: number) => { snapAlarm = time; },
      };
      const value = await operation(tx);
      this.entries = snapEntries;
      this.alarmAt = snapAlarm;
      this.putCount += snapPuts;
      return value;
    });
    this.#tail = work.then(() => {}, () => {});
    return work;
  }
}

export class MockCfWebSocket implements CfWebSocket {
  peer?: MockCfWebSocket;
  accepted = false;
  closed = false;
  closeCode?: number;
  closeReason?: string;
  received: string[] = [];
  attachment: unknown = null;
  onClosePeer?: () => void;

  accept(): void {
    this.accepted = true;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
  send(data: string): void {
    if (this.closed) return;
    this.peer?.received.push(data);
  }
  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      this.peer.closeCode = code;
      this.peer.closeReason = reason;
    }
    this.onClosePeer?.();
  }
}

export function createMockCfWebSocketPair(): [MockCfWebSocket, MockCfWebSocket] {
  const client = new MockCfWebSocket();
  const server = new MockCfWebSocket();
  client.peer = server;
  server.peer = client;
  return [client, server];
}

export interface HibernatableRoomShard {
  storage: MockDurableStorage;
  sockets: Map<MockCfWebSocket, Set<string>>;
  autoResponse?: CfWebSocketRequestResponsePair;
  actor: HubSignalRoomDurableObject;
  hibernateAndRebuild(): HubSignalRoomDurableObject;
}

const upgradeClientMap = new WeakMap<Response, MockCfWebSocket>();
export function extractMockClientSocket(response: Response): MockCfWebSocket {
  const ws = upgradeClientMap.get(response);
  if (!ws) throw new Error("Expected mock upgraded WebSocket response");
  return ws;
}

export function createMockCfEnvironment(options: {
  now: () => number;
  env?: Partial<CloudflareSignalWorkerEnv>;
}) {
  const authShards = new Map<string, MockDurableStorage>();
  const roomShards = new Map<string, HibernatableRoomShard>();
  const authVisits: string[] = [];
  const roomVisits: string[] = [];

  const SIGNAL_AUTH: CfDurableObjectNamespace = {
    idFromName: name => name,
    get: id => {
      const name = String(id);
      const storage = authShards.get(name) ?? new MockDurableStorage();
      authShards.set(name, storage);
      return {
        fetch: (req: Request) => {
          authVisits.push(name);
          const actor = new SignalAuthDurableObject({ storage, blockConcurrencyWhile: op => op() });
          return actor.fetch(req);
        },
      };
    },
  };

  let envObj!: CloudflareSignalWorkerEnv;

  function makeRoomActor(shard: HibernatableRoomShard): HubSignalRoomDurableObject {
    const state: CfDurableObjectState = {
      storage: shard.storage,
      blockConcurrencyWhile: op => op(),
      acceptWebSocket: (ws, tags = []) => {
        const sock = ws as MockCfWebSocket;
        sock.accept();
        shard.sockets.set(sock, new Set(tags));
        sock.onClosePeer = () => { shard.sockets.delete(sock); };
      },
      getWebSockets: tag => {
        const list: CfWebSocket[] = [];
        for (const [sock, tags] of shard.sockets) {
          if (sock.closed) { shard.sockets.delete(sock); continue; }
          if (!tag || tags.has(tag)) list.push(sock);
        }
        return list;
      },
      setWebSocketAutoResponse: pair => { shard.autoResponse = pair; },
    };
    return new HubSignalRoomDurableObject(state, envObj, {
      now: options.now,
      createWebSocketPair: () => {
        const [c, s] = createMockCfWebSocketPair();
        return { 0: c, 1: s } as CfWebSocketPair;
      },
      createUpgradeResponse: client => {
        const resp = new Response(null, { status: 200, headers: { "x-mock-ws-upgrade": "101" } });
        upgradeClientMap.set(resp, client as MockCfWebSocket);
        return resp;
      },
    });
  }

  function getRoomShard(name: string): HibernatableRoomShard {
    let shard = roomShards.get(name);
    if (!shard) {
      const storage = new MockDurableStorage();
      const sockets = new Map<MockCfWebSocket, Set<string>>();
      shard = {
        storage,
        sockets,
        actor: undefined as unknown as HubSignalRoomDurableObject,
        hibernateAndRebuild() {
          // Completely discard in-memory DO actor; rebuild fresh solely from SQLite storage & socket attachments.
          this.actor = makeRoomActor(this);
          return this.actor;
        },
      };
      shard.actor = makeRoomActor(shard);
      roomShards.set(name, shard);
    }
    return shard;
  }

  const SIGNAL_ROOM: CfDurableObjectNamespace = {
    idFromName: name => name,
    get: id => {
      const name = String(id);
      const shard = getRoomShard(name);
      return {
        fetch: (req: Request) => {
          roomVisits.push(name);
          return shard.actor.fetch(req);
        },
      };
    },
  };

  envObj = {
    APPLE_TEAM_ID: TEAM,
    SIGNAL_SEAL_KEYS: SEAL_SETTING,
    ATTEST_MODE: "strict",
    ALLOW_SANDBOX_ATTEST: "true",
    SIGNAL_AUTH,
    SIGNAL_ROOM,
    ...options.env,
  };

  return { env: envObj, authShards, roomShards, authVisits, roomVisits, getRoomShard };
}
