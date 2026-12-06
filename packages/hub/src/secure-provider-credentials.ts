import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { ConnectionVaultErrorCode } from "./connection-vault-errors.js";
import { ConnectionVaultError, hasRequiredStartupSecrets, LocalConnectionVault, runWithLocalCredentialLock } from "./connection-vault.js";
import { isRecord } from "./core/validation.js";

const E_CORRUPT: ConnectionVaultErrorCode = "connection_vault_corrupt";
const E_INPUT: ConnectionVaultErrorCode = "connection_vault_invalid_input";
const E_IO: ConnectionVaultErrorCode = "connection_vault_io";
const BACKUP_PREFIX = "legacy-provider-backup:";
const BACKUP_PART_BYTES = 256 * 1024;
const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const SECRET_PROP_ALT = "key|access|refresh|password|secret|token|clientSecret|client_secret|access_token|refresh_token|privateKey|private_key|apiKey|api_key|authorization";
const SECRET_PROP_RE = new RegExp(`^(?:${SECRET_PROP_ALT})$`, "i");
const BACKUP_FIELD_RE = new RegExp(`"(${SECRET_PROP_ALT})"\\s*:\\s*("(?:[^"\\\\\\r\\n]|\\\\.)*")`, "gi");
const ENV_SECRET_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE)/i;
const ENV_NON_SECRET_SUFFIX_RE = /(?:^|_)(?:ORIGIN|BASE_URL|ENDPOINT|URL|HOST)$/i;

function vaultErr(code: ConnectionVaultErrorCode): never { throw new ConnectionVaultError(code); }
function checkVault(cond: unknown, code: ConnectionVaultErrorCode = E_CORRUPT): asserts cond { if (!cond) vaultErr(code); }
function rethrowVault(err: unknown, fallback: ConnectionVaultErrorCode): never {
  throw err instanceof ConnectionVaultError ? err : new ConnectionVaultError(fallback);
}
const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const providerRef = (providerId: string): string => `provider:${sha256Hex(providerId)}`;
const backupRef = (name: string): string => `${BACKUP_PREFIX}${sha256Hex(name)}`;

function assertProviderId(providerId: unknown, corrupt = false): asserts providerId is string {
  checkVault(
    typeof providerId === "string" && providerId.trim() && providerId.length <= 512
      && !/[\x00-\x1f\x7f]/.test(providerId) && !["__proto__", "constructor", "prototype"].includes(providerId),
    corrupt ? E_CORRUPT : E_INPUT,
  );
}

function credentialCopy(value: unknown, corrupt = false): Credential {
  const code = corrupt ? E_CORRUPT : E_INPUT;
  let copy: unknown;
  try { copy = JSON.parse(JSON.stringify(value)); } catch { vaultErr(code); }
  checkVault(isRecord(copy), code);
  if (copy.type === "api_key") {
    checkVault(copy.key === undefined || typeof copy.key === "string", code);
    checkVault(copy.env === undefined || (isRecord(copy.env) && !Object.values(copy.env).some((v) => typeof v !== "string")), code);
  } else {
    checkVault(copy.type === "oauth" && typeof copy.access === "string" && typeof copy.refresh === "string"
      && typeof copy.expires === "number" && Number.isFinite(copy.expires), code);
  }
  return copy as unknown as Credential;
}

function secretValues(credential: unknown): string[] {
  const values = new Set<string>();
  const visit = (value: unknown, env = false): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (!isRecord(value)) return;
    for (const [name, item] of Object.entries(value)) {
      if (typeof item === "string" && item && (SECRET_PROP_RE.test(name) || (env && ENV_SECRET_RE.test(name) && !ENV_NON_SECRET_SUFFIX_RE.test(name)))) values.add(item);
      else if (isRecord(item)) visit(item, name === "env");
    }
  };
  visit(credential);
  return [...values];
}

function backupSecrets(content: Buffer): string[] {
  const text = content.toString("utf8");
  try { return secretValues(JSON.parse(text)); }
  catch {
    const values = new Set<string>();
    for (const m of text.matchAll(BACKUP_FIELD_RE)) {
      try { const v: unknown = JSON.parse(m[2]!); if (typeof v === "string" && v) values.add(v); } catch {}
    }
    return [...values];
  }
}

function readRegularFile(filePath: string, chmod: boolean): { stat: fs.Stats; bytes: Buffer } | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filePath); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    vaultErr(E_IO);
  }
  checkVault(stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_BACKUP_BYTES);
  if (chmod && process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  const bytes = fs.readFileSync(filePath);
  if (bytes.length > MAX_BACKUP_BYTES) { bytes.fill(0); vaultErr(E_CORRUPT); }
  return { stat, bytes };
}

export class SecureCredentialStore implements CredentialStore {
  readonly #vault: LocalConnectionVault;
  readonly #legacyPath: string;
  readonly #lockDirectory: string;
  readonly #onSecrets?: (values: readonly string[]) => void;
  readonly #archivedSecrets = new Set<string>();
  #initialization?: Promise<void>;

  constructor(options: { vault: LocalConnectionVault; legacyPath: string; onSecrets?: (values: readonly string[]) => void }) {
    this.#vault = options.vault;
    this.#legacyPath = path.resolve(options.legacyPath);
    this.#lockDirectory = path.join(path.dirname(this.#vault.filePath), ".secure", "provider-locks");
    this.#onSecrets = options.onSecrets;
  }

  #remember(cred: Credential): void { this.#onSecrets?.(secretValues(cred)); }
  #ownedTempName(name: string): boolean {
    const prefix = `${path.basename(this.#legacyPath)}.`;
    return name.startsWith(prefix) && /^[1-9][0-9]*\.[0-9]+\.tmp$/.test(name.slice(prefix.length));
  }
  #temporaryNames(): string[] {
    try { return fs.readdirSync(path.dirname(this.#legacyPath)).filter((n) => this.#ownedTempName(n)).sort(); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      vaultErr(E_IO);
    }
  }
  #rememberBackup(content: Buffer): void {
    const values = backupSecrets(content);
    for (const v of values) this.#archivedSecrets.add(v);
    this.#onSecrets?.(values);
  }
  async #vaultEntryMap(): Promise<Map<string, Record<string, string>>> {
    return new Map((await this.#vault.entries()).map(({ ref, fields }) => [ref, fields]));
  }
  async #writeVaultConsistent(ref: string, fields: Record<string, string>): Promise<void> {
    const existing = await this.#vault.get(ref);
    checkVault(!existing || isDeepStrictEqual(existing, fields));
    if (!existing) await this.#vault.set(ref, fields);
  }

  #verifyUnchangedAndUnlink(filePath: string, expectedStat: fs.Stats, expectedBytes: Buffer, allowMissing: boolean): void {
    let curStat: fs.Stats;
    try { curStat = fs.lstatSync(filePath); }
    catch (err) { if (allowMissing && (err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
    checkVault(
      curStat.isFile() && !curStat.isSymbolicLink() && curStat.ino === expectedStat.ino
        && curStat.dev === expectedStat.dev && curStat.size <= MAX_BACKUP_BYTES,
      E_IO,
    );
    const cur = fs.readFileSync(filePath);
    try { checkVault(cur.equals(expectedBytes), E_IO); } finally { cur.fill(0); }
    fs.unlinkSync(filePath);
  }

  #decodeBackup(ref: string, fields: Record<string, string>, entries: Map<string, Record<string, string>>): Buffer {
    try {
      checkVault(fields.format === "legacy-provider-temp-v1" && fields.name && this.#ownedTempName(fields.name)
        && backupRef(fields.name) === ref && /^(?:0|[1-9][0-9]*)$/.test(fields.length ?? "") && /^[a-f0-9]{64}$/.test(fields.digest ?? ""));
      const length = Number(fields.length), chunks: unknown = JSON.parse(fields.chunks ?? "");
      checkVault(Number.isSafeInteger(length) && length <= MAX_BACKUP_BYTES && Array.isArray(chunks) && chunks.length === Math.ceil(length / BACKUP_PART_BYTES));
      const buffers: Buffer[] = [];
      try {
        for (let i = 0; i < chunks.length; i++) {
          const chunkRef = `${ref}:part:${i}`, chunk = entries.get(chunkRef);
          checkVault(chunks[i] === chunkRef && chunk?.format === "legacy-provider-temp-chunk-v1"
            && typeof chunk.data === "string" && chunk.data.length <= BACKUP_PART_BYTES * 2);
          const bytes = Buffer.from(chunk.data, "base64");
          buffers.push(bytes);
          checkVault(bytes.toString("base64") === chunk.data && bytes.length === Math.min(BACKUP_PART_BYTES, length - i * BACKUP_PART_BYTES));
        }
        const content = Buffer.concat(buffers);
        if (content.length !== length || sha256Hex(content) !== fields.digest) { content.fill(0); vaultErr(E_CORRUPT); }
        return content;
      } finally { for (const b of buffers) b.fill(0); }
    } catch (err) { rethrowVault(err, E_CORRUPT); }
  }

  async #loadBackups(): Promise<void> {
    const entries = await this.#vaultEntryMap();
    for (const [ref, fields] of entries) {
      if (!ref.startsWith(BACKUP_PREFIX) || ref.includes(":part:")) continue;
      const content = this.#decodeBackup(ref, fields, entries);
      try { this.#rememberBackup(content); } finally { content.fill(0); }
    }
  }

  async #archiveTemporary(name: string): Promise<void> {
    const filePath = path.join(path.dirname(this.#legacyPath), name);
    let content: Buffer | undefined;
    try {
      const read = readRegularFile(filePath, true);
      if (!read) return;
      content = read.bytes;
      this.#rememberBackup(content);
      const ref = backupRef(name);
      const chunks = Array.from({ length: Math.ceil(content.length / BACKUP_PART_BYTES) }, (_, i) => `${ref}:part:${i}`);
      for (let i = 0; i < chunks.length; i++) {
        await this.#writeVaultConsistent(chunks[i]!, { format: "legacy-provider-temp-chunk-v1", data: content.subarray(i * BACKUP_PART_BYTES, (i + 1) * BACKUP_PART_BYTES).toString("base64") });
      }
      await this.#writeVaultConsistent(ref, { format: "legacy-provider-temp-v1", name, length: String(content.length), digest: sha256Hex(content), chunks: JSON.stringify(chunks) });
      const encrypted = await this.#vaultEntryMap();
      const sealed = this.#decodeBackup(ref, encrypted.get(ref) ?? {}, encrypted);
      try { checkVault(sealed.equals(content)); } finally { sealed.fill(0); }
      this.#verifyUnchangedAndUnlink(filePath, read.stat, content, true);
    } catch (err) { rethrowVault(err, E_IO); }
    finally { content?.fill(0); }
  }

  async #decode(ref: string, fields: Record<string, string>): Promise<{ providerId: string; credential: Credential }> {
    try {
      assertProviderId(fields.providerId, true);
      checkVault(providerRef(fields.providerId) === ref && typeof fields.credential === "string");
      const credential = credentialCopy(JSON.parse(fields.credential), true);
      this.#remember(credential);
      return { providerId: fields.providerId, credential };
    } catch (err) { rethrowVault(err, E_CORRUPT); }
  }
  async #readSaved(providerId: string): Promise<Credential | undefined> {
    const ref = providerRef(providerId), fields = await this.#vault.get(ref);
    return fields ? (await this.#decode(ref, fields)).credential : undefined;
  }
  async #allSaved(): Promise<Array<{ providerId: string; credential: Credential }>> {
    return Promise.all((await this.#vault.entries()).filter((e) => e.ref.startsWith("provider:")).map((e) => this.#decode(e.ref, e.fields)));
  }

  async #readyRead<T>(options: AuthOperationOptions | undefined, fn: () => Promise<T>, fallback: () => T): Promise<T> {
    options?.signal?.throwIfAborted();
    await this.initialize();
    try { return await fn(); }
    catch (err) {
      if (err instanceof ConnectionVaultError
        && (err.code === "connection_vault_locked" || err.code === "connection_vault_unavailable" || err.code === "connection_vault_key_missing")
        && !(await hasRequiredStartupSecrets(this.#vault))) return fallback();
      throw err;
    }
  }

  async #migrate(): Promise<void> {
    const read = readRegularFile(this.#legacyPath, true);
    if (!read) return;
    try {
      const parsed: unknown = JSON.parse(read.bytes.toString("utf8"));
      checkVault(isRecord(parsed));
      const credentials = Object.entries(parsed).map(([providerId, val]) => {
        assertProviderId(providerId, true);
        return { providerId, credential: credentialCopy(val, true) };
      });
      for (const { credential } of credentials) this.#remember(credential);
      for (const { providerId, credential } of credentials) {
        const cur = await this.#readSaved(providerId);
        checkVault(!cur || isDeepStrictEqual(cur, credential));
        if (!cur) await this.#vault.set(providerRef(providerId), { providerId, credential: JSON.stringify(credential) });
      }
      for (const { providerId, credential } of credentials) checkVault(isDeepStrictEqual(await this.#readSaved(providerId), credential));
      this.#verifyUnchangedAndUnlink(this.#legacyPath, read.stat, read.bytes, false);
    } catch (err) { rethrowVault(err, E_CORRUPT); }
    finally { read.bytes.fill(0); }
  }

  async initialize(): Promise<void> {
    return this.#initialization ??= (async () => {
      let legacyExists = false;
      try { fs.lstatSync(this.#legacyPath); legacyExists = true; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") vaultErr(E_IO); }
      if (legacyExists || this.#temporaryNames().length) {
        await runWithLocalCredentialLock(path.join(this.#lockDirectory, "migration"), async () => {
          for (const name of this.#temporaryNames()) await this.#archiveTemporary(name);
          await this.#migrate();
        });
      }
      if (!(await hasRequiredStartupSecrets(this.#vault))) return;
      await this.#loadBackups();
      await this.#allSaved();
    })().catch((err: unknown) => { this.#initialization = undefined; throw err; });
  }

  async #lockProvider<T>(providerId: string, options: AuthOperationOptions | undefined, fn: (ref: string) => Promise<T>): Promise<T> {
    assertProviderId(providerId);
    options?.signal?.throwIfAborted();
    await this.initialize();
    const ref = providerRef(providerId);
    return runWithLocalCredentialLock(path.join(this.#lockDirectory, ref.slice("provider:".length)), () => {
      options?.signal?.throwIfAborted();
      return fn(ref);
    });
  }
  read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    assertProviderId(providerId);
    return this.#readyRead(options, () => this.#readSaved(providerId), () => undefined);
  }
  list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    return this.#readyRead(options, async () => (await this.#allSaved()).map(({ providerId, credential }) => ({ providerId, type: credential.type })), () => []);
  }
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.#lockProvider(providerId, options, async (ref) => {
      const current = await this.#readSaved(providerId), result = await fn(current ? credentialCopy(current) : undefined);
      if (result === undefined) return current ? credentialCopy(current) : undefined;
      const candidate = credentialCopy(result);
      this.#remember(candidate);
      await this.#vault.set(ref, { providerId, credential: JSON.stringify(candidate) });
      return credentialCopy(candidate);
    });
  }
  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.#lockProvider(providerId, options, async (ref) => { await this.#readSaved(providerId); await this.#vault.delete(ref); });
  }
  /** For trusted in-process redaction only; never return this from management APIs. */
  secrets(): Promise<string[]> {
    return this.#readyRead(
      undefined,
      async () => [...new Set([...this.#archivedSecrets, ...(await this.#allSaved()).flatMap(({ credential }) => secretValues(credential))])],
      () => [...this.#archivedSecrets],
    );
  }
}
