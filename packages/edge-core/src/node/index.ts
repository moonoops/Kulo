// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import {
  checkStateTime, evaluateAssertionCounter, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type BaseAssertionCounterUpdate, type BaseAttestKeyRecord,
  type BaseAttestStateStore, type IssuedChallenge, type RateLimitResult, type SaveAttestResult,
} from "../core/state-do.js";

// --- Node 22 SQLite Base Store ---

const BASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS challenges (
    challenge TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges(expires_at);
  CREATE TABLE IF NOT EXISTS attest_keys (
    key_id TEXT PRIMARY KEY, spki_b64url TEXT NOT NULL, rp_id_hash_hex TEXT NOT NULL,
    env TEXT NOT NULL, platform TEXT NOT NULL, bundle_id TEXT NOT NULL, aaguid TEXT,
    last_sign_count INTEGER NOT NULL, grant_generation INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS rate_limit_expiry ON rate_limits(expires_at);
`;

export function decodeAttestRow<E extends string, P extends string, B extends string>(
  row: Record<string, SQLOutputValue> | undefined,
): BaseAttestKeyRecord<E, P, B> | undefined {
  if (!row) return undefined;
  return {
    keyId: row.key_id as string, spkiB64Url: row.spki_b64url as string, rpIdHashHex: row.rp_id_hash_hex as string,
    env: row.env as E, platform: row.platform as P, bundleId: row.bundle_id as B,
    lastSignCount: row.last_sign_count as number, grantGeneration: row.grant_generation as number,
    ...(row.aaguid === null ? {} : { aaguid: row.aaguid as string }),
  };
}

export class BaseSqliteAttestStore<E extends string = string, P extends string = string, B extends string = string>
  implements BaseAttestStateStore<E, P, B> {
  protected readonly db: DatabaseSync;
  protected readonly baseSql: {
    issueChallenge: StatementSync; consumeChallenge: StatementSync; saveAttest: StatementSync;
    readAttest: StatementSync; advanceAttest: StatementSync; readRate: StatementSync; writeRate: StatementSync;
  };
  readonly #purge: StatementSync[] = [];
  #closed = false;

  constructor(path: string, extraSchema: string, purgeTables: readonly string[]) {
    const db = new DatabaseSync(path);
    this.db = db;
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.transaction(() => db.exec(BASE_SCHEMA + extraSchema));
      this.baseSql = {
        issueChallenge: db.prepare(`INSERT INTO challenges(challenge, expires_at) VALUES (?, ?)
          ON CONFLICT(challenge) DO UPDATE SET expires_at = excluded.expires_at, consumed = 0 WHERE challenges.expires_at <= ?`),
        consumeChallenge: db.prepare("UPDATE challenges SET consumed = 1 WHERE challenge = ? AND expires_at > ? AND consumed = 0"),
        saveAttest: db.prepare(`INSERT INTO attest_keys(key_id, spki_b64url, rp_id_hash_hex, env, platform, bundle_id,
          aaguid, last_sign_count, grant_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key_id) DO NOTHING`),
        readAttest: db.prepare("SELECT * FROM attest_keys WHERE key_id = ?"),
        advanceAttest: db.prepare("UPDATE attest_keys SET last_sign_count = ?, grant_generation = ? WHERE key_id = ?"),
        readRate: db.prepare("SELECT hits, expires_at FROM rate_limits WHERE bucket = ?"),
        writeRate: db.prepare(`INSERT INTO rate_limits(bucket, hits, expires_at) VALUES (?, ?, ?)
          ON CONFLICT(bucket) DO UPDATE SET hits = excluded.hits, expires_at = excluded.expires_at`),
      };
      this.#purge = purgeTables.map(t => db.prepare(
        `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE expires_at <= ? ORDER BY expires_at LIMIT 64)`,
      ));
    } catch (err) { db.close(); throw err; }
  }

  close(): void { if (!this.#closed) this.db.close(); this.#closed = true; }

  protected transaction<T>(op: () => T, now?: number): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (now !== undefined) { checkStateTime(now); for (const s of this.#purge) s.run(now); }
      const result = op();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction !== false) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    this.transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt > now && !this.baseSql.issueChallenge.run(challenge, expiresAt, now).changes) {
        throw new Error("challenge_already_issued");
      }
    }, now);
  }
  async consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.transaction(() => this.baseSql.consumeChallenge.run(challenge, now).changes === 1, now);
  }
  async getAttestRecord(keyId: string): Promise<BaseAttestKeyRecord<E, P, B> | undefined> {
    return decodeAttestRow<E, P, B>(this.baseSql.readAttest.get(keyId));
  }
  async saveAttestRecord(input: BaseAttestKeyRecord<E, P, B>): Promise<SaveAttestResult> {
    const r = projectAttestRecord(input);
    return this.transaction(() => {
      const { changes } = this.baseSql.saveAttest.run(
        r.keyId, r.spkiB64Url, r.rpIdHashHex, r.env, r.platform, r.bundleId, r.aaguid ?? null, r.lastSignCount, r.grantGeneration,
      );
      return changes === 1 ? { ok: true } : { ok: false, code: "key_already_attested" };
    });
  }
  async advanceAssertionCounter(input: BaseAssertionCounterUpdate<E, P, B>): Promise<AdvanceAssertionResult> {
    return this.transaction(() => {
      const result = evaluateAssertionCounter(decodeAttestRow<E, P, B>(this.baseSql.readAttest.get(input.keyId)), input);
      if (result.ok) this.baseSql.advanceAttest.run(input.nextSignCount, result.grantGeneration, input.keyId);
      return result;
    }, input.now);
  }
  async checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    return this.transaction(() => {
      const row = this.baseSql.readRate.get(bucket);
      const prev = row && { count: row.hits as number, expiresAt: row.expires_at as number };
      const { result, next } = evaluateRateWindow(prev, limit, windowMs, now);
      if (next) this.baseSql.writeRate.run(bucket, next.count, next.expiresAt);
      return result;
    }, now);
  }
}

// --- Node 22 HTTP Server Adapter ---

export type ProcessEnvMap = Readonly<Record<string, string | undefined>>;

export function parseNodeServerBaseEnv(
  env: ProcessEnvMap, defaults: { defaultPort: string; dbEnvVar: string; defaultDbPath: string },
) {
  const port = env.PORT ?? defaults.defaultPort;
  if (!/^\d+$/.test(port) || Number(port) > 65_535) throw new Error("invalid_port");
  const trust = env.TRUST_PROXY ?? "false";
  if (!["true", "false", "1", "0"].includes(trust)) throw new Error("invalid_trust_proxy");
  return {
    host: env.HOST ?? "127.0.0.1", port: Number(port),
    databasePath: env[defaults.dbEnvVar] ?? defaults.defaultDbPath, trustProxy: trust === "true" || trust === "1",
  };
}

function peerAddress(msg: IncomingMessage, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const h = msg.headers["x-forwarded-for"];
    const last = typeof h === "string" ? h.split(",").at(-1)?.trim() : undefined;
    if (last && isIP(last)) return last;
  }
  return msg.socket.remoteAddress;
}

function incomingBody(msg: IncomingMessage) {
  let detach = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      msg.pause();
      const data = (c: Buffer) => { msg.pause(); ctrl.enqueue(c); };
      const end = () => { detach(); ctrl.close(); };
      const fail = () => { detach(); ctrl.error(new Error("incomplete_request")); };
      detach = () => { msg.pause(); msg.off("data", data).off("end", end).off("aborted", fail).off("error", fail); };
      msg.on("data", data).once("end", end).once("aborted", fail).once("error", fail);
    },
    pull() { msg.resume(); },
    cancel() { detach(); },
  }, { highWaterMark: 0 });
  return { stream, release: () => detach() };
}

function writeJsonError(reply: ServerResponse, status: number, code: string): void {
  if (reply.destroyed) return;
  if (reply.headersSent) { reply.destroy(); return; }
  reply.shouldKeepAlive = false;
  reply.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
  reply.end(JSON.stringify({ ok: false, code }));
}

export function toNodeWebRequest(
  msg: IncomingMessage, origin: string, body?: ReadableStream<Uint8Array>, signal?: AbortSignal,
): Request {
  if (!msg.url?.startsWith("/") || msg.url.startsWith("//")) throw new Error("invalid_target");
  const headers = new Headers();
  for (let i = 0; i < msg.rawHeaders.length; i += 2) headers.append(msg.rawHeaders[i]!, msg.rawHeaders[i + 1]!);
  return new Request(origin + msg.url, {
    method: msg.method, headers, signal, ...(body && { body, duplex: "half" as const }),
  });
}

export interface NodeEdgeHttpServerOptions {
  origin: string;
  trustProxy?: boolean;
  fetch(request: Request, ctx: { clientKey?: string }): Promise<Response> | Response;
  onUpgrade?(message: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> | void;
}

export function createNodeEdgeHttpServer(options: NodeEdgeHttpServerOptions): Server {
  const server = createServer({
    headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000, maxHeaderSize: 16_384,
  }, (msg, reply) => {
    void (async () => {
      const aborted = new AbortController();
      const disconnect = () => { if (!reply.writableFinished) aborted.abort(); };
      reply.once("close", disconnect);
      const body = msg.method !== "GET" && msg.method !== "HEAD" ? incomingBody(msg) : undefined;
      try {
        let req: Request;
        try { req = toNodeWebRequest(msg, options.origin, body?.stream, aborted.signal); }
        catch { writeJsonError(reply, 400, "invalid_request"); return; }
        const res = await options.fetch(req, { clientKey: peerAddress(msg, options.trustProxy === true) });
        if (reply.destroyed) { await res.body?.cancel(); return; }
        reply.statusCode = res.status;
        res.headers.forEach((v, k) => reply.setHeader(k, v));
        if (!msg.complete) { reply.shouldKeepAlive = false; reply.setHeader("connection", "close"); }
        if (res.body && msg.method !== "HEAD") await pipeline(Readable.fromWeb(res.body), reply);
        else { await res.body?.cancel(); reply.end(); }
      } catch { writeJsonError(reply, 500, "internal_error"); }
      finally { body?.release(); reply.off("close", disconnect); }
    })();
  });
  if (options.onUpgrade) server.on("upgrade", (m, s, h) => { void options.onUpgrade!(m, s, h); });
  server.setTimeout(45_000);
  return server;
}

export function runNodeEdgeMainIfEntry(
  moduleUrl: string, start: () => Promise<{ server: Server; host: string; port: number }>, serviceName: string,
): void {
  if (!process.argv[1] || moduleUrl !== pathToFileURL(process.argv[1]).href) return;
  void (async () => {
    const { server, host, port } = await start();
    try { const ready = once(server, "listening"); server.listen(port, host); await ready; }
    catch (err) { server.close(); throw err; }
    const stop = () => {
      process.off("SIGINT", stop).off("SIGTERM", stop);
      const deadline = setTimeout(() => server.closeAllConnections(), 15_000);
      deadline.unref();
      server.close(() => clearTimeout(deadline));
    };
    process.once("SIGINT", stop).once("SIGTERM", stop);
  })().catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const label = typeof code === "string" && /^[A-Z_]{2,48}$/.test(code) ? ` (${code})` : "";
    process.stderr.write(`${serviceName} startup failed${label}. Check listener, SQLite directory, and settings.\n`);
    process.exitCode = 1;
  });
}
