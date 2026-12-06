import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  ConnectionVaultError, acquireVaultLockFile, assertPrivateVaultDir, buildVaultProcessEnv,
  runPrivateVaultProcess, runSerialVaultQueue, writePrivateVaultFile,
  type ConnectionVaultErrorCode, type ConnectionVaultKeyStore,
} from "./connection-vault-errors.js";

export type LinuxKeyStoreBackend = "secret-service" | "systemd-creds-user" | "sealed-file";
export type LinuxSealedKdfSource = "etc-machine-id" | "dbus-machine-id" | "host-salt-only";
export interface LinuxKeyStoreProcessResult { status: number | null; output: Buffer }
export type LinuxKeyStoreProcessRunner = (command: string, args: string[], input?: string | Buffer, timeoutMs?: number) => Promise<LinuxKeyStoreProcessResult>;

export interface LinuxConnectionKeyStoreOptions {
  stateDir: string; dataDir?: string; env?: NodeJS.ProcessEnv; runProcess?: LinuxKeyStoreProcessRunner;
  secretToolPaths?: readonly string[]; systemdCredsPaths?: readonly string[]; machineIdPaths?: { etc?: string; dbus?: string };
}
interface BackendPinFile { formatVersion: 1; backend: LinuxKeyStoreBackend }
interface SealedKeyEnvelope { formatVersion: 1; kdfSource: LinuxSealedKdfSource; salt: string; iv: string; tag: string; data: string }

const VALID_BACKENDS = new Set<LinuxKeyStoreBackend>(["secret-service", "systemd-creds-user", "sealed-file"]);
const VALID_KDF_SOURCES = new Set<LinuxSealedKdfSource>(["etc-machine-id", "dbus-machine-id", "host-salt-only"]);
const MACHINE_ID_RE = /^[0-9a-f]{32}$/;
const NAMESPACE_RE = /^[a-f0-9]{64}$/;
const ZERO_MACHINE_ID = "0".repeat(32);
const LINUX_ENV_KEYS = ["HOME", "TEMP", "TMP", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];

const keystoreQueues = new Map<string, Promise<void>>();
const activeKeystoreLocks = new AsyncLocalStorage<Set<string>>();
function vaultErr(code: ConnectionVaultErrorCode): never { throw new ConnectionVaultError(code); }
const sealedAad = (kdfSource: LinuxSealedKdfSource, namespace: string): Buffer =>
  Buffer.from(`kulo-linux-sealed-v1\0${kdfSource}\0${namespace}`, "utf8");

function readStrictPrivateFile(filePath: string, maxBytes = 65_536): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    vaultErr("connection_vault_io");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (typeof process.getuid === "function" && stat.uid !== process.getuid())
      || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) vaultErr("connection_vault_corrupt");
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function decodeStrictKey32(raw: Buffer, errCode: ConnectionVaultErrorCode): Buffer {
  const encoded = raw.toString("utf8").trim(), decoded = Buffer.from(encoded, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== encoded) vaultErr(errCode);
  return decoded;
}

function readValidatedMachineId(filePath: string): string | undefined {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim().toLowerCase();
    return raw && raw !== "uninitialized" && raw !== ZERO_MACHINE_ID && MACHINE_ID_RE.test(raw) ? raw : undefined;
  } catch { return undefined; }
}

/** Three-tier Linux master-key store with backend pinning and legacy vault protection. */
export class LinuxConnectionKeyStore implements ConnectionVaultKeyStore {
  readonly #stateDir: string;
  readonly #dataDir: string;
  readonly #keystoreDir: string;
  readonly #backendPinPath: string;
  readonly #hostSaltPath: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #run: LinuxKeyStoreProcessRunner;
  readonly #secretToolPaths: readonly string[];
  readonly #systemdCredsPaths: readonly string[];
  readonly #machineIdPaths: { etc: string; dbus: string };

  constructor(options: LinuxConnectionKeyStoreOptions) {
    this.#stateDir = path.resolve(options.stateDir);
    this.#dataDir = path.resolve(options.dataDir ?? path.dirname(this.#stateDir));
    this.#keystoreDir = path.join(this.#stateDir, ".secure", "linux-keystore");
    this.#backendPinPath = path.join(this.#keystoreDir, "backend.json");
    this.#hostSaltPath = path.join(this.#keystoreDir, ".host-salt");
    this.#env = options.env ?? process.env;
    this.#run = options.runProcess ?? ((cmd, args, input, timeoutMs = 15_000) =>
      runPrivateVaultProcess(cmd, args, { env: buildVaultProcessEnv(this.#env, LINUX_ENV_KEYS), input, timeoutMs, maxBytes: 65_536 }));
    this.#secretToolPaths = options.secretToolPaths ?? ["/usr/bin/secret-tool", "/bin/secret-tool"];
    this.#systemdCredsPaths = options.systemdCredsPaths ?? ["/usr/bin/systemd-creds", "/bin/systemd-creds"];
    this.#machineIdPaths = { etc: options.machineIdPaths?.etc ?? "/etc/machine-id", dbus: options.machineIdPaths?.dbus ?? "/var/lib/dbus/machine-id" };
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.#keystoreDir, held = activeKeystoreLocks.getStore();
    if (held?.has(key)) return operation();
    return runSerialVaultQueue(keystoreQueues, key, async () => {
      assertPrivateVaultDir(path.join(this.#stateDir, ".secure"), true);
      assertPrivateVaultDir(this.#keystoreDir, true);
      const release = await acquireVaultLockFile(path.join(this.#keystoreDir, ".keystore.lock"), false);
      const nextHeld = new Set(held);
      nextHeld.add(key);
      try { return await activeKeystoreLocks.run(nextHeld, operation); } finally { release(); }
    });
  }

  #findExecutable(candidates: readonly string[]): string | undefined {
    return candidates.find((c) => { try { return fs.existsSync(c); } catch { return false; } });
  }
  #readPinnedBackend(): LinuxKeyStoreBackend | undefined {
    const raw = readStrictPrivateFile(this.#backendPinPath, 4096);
    if (!raw) return undefined;
    let parsed: Partial<BackendPinFile>;
    try { parsed = JSON.parse(raw.toString("utf8")) as Partial<BackendPinFile>; } catch { vaultErr("connection_vault_corrupt"); }
    if (parsed.formatVersion !== 1 || !parsed.backend || !VALID_BACKENDS.has(parsed.backend)) vaultErr("connection_vault_corrupt");
    return parsed.backend;
  }
  #writePinnedBackend(backend: LinuxKeyStoreBackend): void {
    writePrivateVaultFile(this.#backendPinPath, `${JSON.stringify({ formatVersion: 1, backend } satisfies BackendPinFile, null, 2)}\n`, true);
  }
  #hasLegacyEncryptedState(): boolean {
    return [
      path.join(this.#stateDir, "connection-vault.json"),
      path.join(this.#dataDir, "standby", "sync-key.enc"),
      path.join(this.#dataDir, "standby", "replica", "connection-vault.json"),
      path.join(this.#dataDir, "standby", "replica", "vault-envelope.enc"),
    ].some((p) => fs.existsSync(p));
  }

  async #probeSecretService(): Promise<boolean> {
    const exe = this.#findExecutable(this.#secretToolPaths);
    if (!exe || !this.#env.DBUS_SESSION_BUS_ADDRESS) return false;
    try {
      const probe = await this.#run(exe, ["lookup", "kulo-service", "connection-vault", "kulo-probe", "availability-check"], undefined, 5_000);
      return probe.status === 0 || probe.status === 1;
    } catch { return false; }
  }
  async #probeSystemdCredsUser(): Promise<boolean> {
    const exe = this.#findExecutable(this.#systemdCredsPaths);
    if (!exe) return false;
    try {
      const token = randomBytes(16).toString("hex");
      const enc = await this.#run(exe, ["encrypt", "--user", "--with-key=host", "--name=kulo-probe", "-", "-"], token, 5_000);
      if (enc.status !== 0 || !enc.output.length) return false;
      const dec = await this.#run(exe, ["decrypt", "--user", "--name=kulo-probe", "-", "-"], enc.output, 5_000);
      return dec.status === 0 && dec.output.toString("utf8") === token;
    } catch { return false; }
  }

  async #resolveBackendLocked(createPin: boolean): Promise<LinuxKeyStoreBackend> {
    const pinned = this.#readPinnedBackend();
    if (pinned) return pinned;
    // Never silently fall back to `sealed-file` if legacy encrypted state already exists!
    if (this.#hasLegacyEncryptedState()) {
      if (await this.#probeSecretService()) {
        if (createPin) this.#writePinnedBackend("secret-service");
        return "secret-service";
      }
      vaultErr("connection_vault_locked");
    }
    const selected: LinuxKeyStoreBackend = (await this.#probeSecretService()) ? "secret-service"
      : (await this.#probeSystemdCredsUser()) ? "systemd-creds-user" : "sealed-file";
    if (createPin) this.#writePinnedBackend(selected);
    return selected;
  }

  async #secretServiceGetOrCreate(namespace: string, create: boolean): Promise<Buffer> {
    const exe = this.#findExecutable(this.#secretToolPaths);
    if (!exe || !this.#env.DBUS_SESSION_BUS_ADDRESS) vaultErr("connection_vault_locked");
    const attrs = ["kulo-service", "connection-vault", "kulo-instance", namespace];
    const res = await this.#run(exe, ["lookup", ...attrs]);
    if (res.status === 0) return decodeStrictKey32(res.output, "connection_vault_unavailable");
    if (res.status !== 1) vaultErr("connection_vault_locked");
    if (!create) vaultErr("connection_vault_key_missing");
    const key = randomBytes(32);
    const stored = await this.#run(exe, ["store", "--label=Kulo connection vault master key", ...attrs], key.toString("base64"));
    if (stored.status !== 0) { key.fill(0); vaultErr("connection_vault_locked"); }
    return key;
  }

  async #systemdCredsGetOrCreate(namespace: string, create: boolean): Promise<Buffer> {
    const exe = this.#findExecutable(this.#systemdCredsPaths);
    if (!exe) vaultErr("connection_vault_unavailable");
    const credPath = path.join(this.#keystoreDir, `${namespace}.cred`), credName = `kulo-vault-${namespace.slice(0, 24)}`;
    const existing = readStrictPrivateFile(credPath, 32_768);
    if (existing) {
      const dec = await this.#run(exe, ["decrypt", "--user", `--name=${credName}`, "-", "-"], existing);
      if (dec.status !== 0) vaultErr("connection_vault_unavailable");
      return decodeStrictKey32(dec.output, "connection_vault_corrupt");
    }
    if (!create) vaultErr("connection_vault_key_missing");
    const key = randomBytes(32);
    const enc = await this.#run(exe, ["encrypt", "--user", "--with-key=host", `--name=${credName}`, "-", "-"], key.toString("base64"));
    if (enc.status !== 0 || !enc.output.length) { key.fill(0); vaultErr("connection_vault_unavailable"); }
    writePrivateVaultFile(credPath, enc.output, true);
    return key;
  }

  #getOrCreateHostSalt(create: boolean): Buffer {
    const existing = readStrictPrivateFile(this.#hostSaltPath, 1024);
    if (existing) {
      const trimmed = existing.toString("utf8").trim(), buf = Buffer.from(trimmed, "hex");
      if (buf.length !== 32 || buf.toString("hex") !== trimmed) vaultErr("connection_vault_corrupt");
      return buf;
    }
    if (!create) vaultErr("connection_vault_key_missing");
    const salt = randomBytes(32);
    writePrivateVaultFile(this.#hostSaltPath, `${salt.toString("hex")}\n`, true);
    return salt;
  }

  #deriveSealedKek(kdfSource: LinuxSealedKdfSource, namespace: string, salt: Buffer, createSalt: boolean): Buffer {
    let seed: string;
    if (kdfSource === "etc-machine-id" || kdfSource === "dbus-machine-id") {
      const id = readValidatedMachineId(kdfSource === "etc-machine-id" ? this.#machineIdPaths.etc : this.#machineIdPaths.dbus);
      if (!id) vaultErr("connection_vault_key_missing");
      seed = id;
    } else seed = this.#getOrCreateHostSalt(createSalt).toString("hex");
    return Buffer.from(hkdfSync("sha256", Buffer.from(`${seed}\0${this.#stateDir}`, "utf8"), salt, Buffer.from(`kulo-linux-sealed-v1:${namespace}`, "utf8"), 32));
  }

  #sealedFileGetOrCreate(namespace: string, create: boolean): Buffer {
    const keyPath = path.join(this.#keystoreDir, `${namespace}.key`), existingRaw = readStrictPrivateFile(keyPath, 16_384);
    if (existingRaw) {
      let env: Partial<SealedKeyEnvelope>;
      try { env = JSON.parse(existingRaw.toString("utf8")) as Partial<SealedKeyEnvelope>; } catch { vaultErr("connection_vault_corrupt"); }
      if (env.formatVersion !== 1 || !env.kdfSource || !VALID_KDF_SOURCES.has(env.kdfSource)
        || typeof env.salt !== "string" || typeof env.iv !== "string" || typeof env.tag !== "string" || typeof env.data !== "string") vaultErr("connection_vault_corrupt");
      const salt = Buffer.from(env.salt, "base64"), iv = Buffer.from(env.iv, "base64"), tag = Buffer.from(env.tag, "base64"), data = Buffer.from(env.data, "base64");
      if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16 || data.length !== 32) vaultErr("connection_vault_corrupt");
      const kek = this.#deriveSealedKek(env.kdfSource, namespace, salt, false);
      try {
        const decipher = createDecipheriv("aes-256-gcm", kek, iv);
        decipher.setAAD(sealedAad(env.kdfSource, namespace));
        decipher.setAuthTag(tag);
        const key = Buffer.concat([decipher.update(data), decipher.final()]);
        if (key.length !== 32) vaultErr("connection_vault_corrupt");
        return key;
      } catch (err) { throw err instanceof ConnectionVaultError ? err : new ConnectionVaultError("connection_vault_corrupt"); }
      finally { kek.fill(0); }
    }
    if (!create) vaultErr("connection_vault_key_missing");
    const kdfSource: LinuxSealedKdfSource = readValidatedMachineId(this.#machineIdPaths.etc) ? "etc-machine-id"
      : readValidatedMachineId(this.#machineIdPaths.dbus) ? "dbus-machine-id" : "host-salt-only";
    const salt = randomBytes(32), iv = randomBytes(12), key = randomBytes(32), kek = this.#deriveSealedKek(kdfSource, namespace, salt, true);
    try {
      const cipher = createCipheriv("aes-256-gcm", kek, iv);
      cipher.setAAD(sealedAad(kdfSource, namespace));
      const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
      const envelope: SealedKeyEnvelope = { formatVersion: 1, kdfSource, salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") };
      writePrivateVaultFile(keyPath, `${JSON.stringify(envelope, null, 2)}\n`, true);
      return key;
    } finally { kek.fill(0); }
  }

  async checkAvailability(): Promise<void> {
    await this.runExclusive(async () => {
      const backend = await this.#resolveBackendLocked(false);
      if (backend === "secret-service" && !(await this.#probeSecretService())) vaultErr("connection_vault_locked");
      if (backend === "systemd-creds-user" && !(await this.#probeSystemdCredsUser())) vaultErr("connection_vault_unavailable");
    });
  }
  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    if (!NAMESPACE_RE.test(namespace)) vaultErr("connection_vault_invalid_input");
    return this.runExclusive(async () => {
      const backend = await this.#resolveBackendLocked(create);
      if (backend === "secret-service") return this.#secretServiceGetOrCreate(namespace, create);
      if (backend === "systemd-creds-user") return this.#systemdCredsGetOrCreate(namespace, create);
      return this.#sealedFileGetOrCreate(namespace, create);
    });
  }
  /** Exposed for diagnostics and tests only. */
  readPinnedBackendForDiagnostics(): LinuxKeyStoreBackend | undefined { return this.#readPinnedBackend(); }
}
