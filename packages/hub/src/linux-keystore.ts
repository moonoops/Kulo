import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { hkdfSync, randomBytes } from "node:crypto";
import {
  VE, acquireVaultLockFile, aesGcmOpen, aesGcmSeal, assertPrivateVaultDir, buildVaultProcessEnv,
  checkVault, decodeBase64Strict, rethrowVault, runPrivateVaultProcess, runSerialVaultQueue,
  vaultErr, withZeroed, writePrivateVaultFile, type ConnectionVaultErrorCode, type ConnectionVaultKeyStore,
} from "./connection-vault-errors.js";

export type LinuxKeyStoreBackend = "secret-service" | "systemd-creds-user" | "sealed-file";
export type LinuxSealedKdfSource = "etc-machine-id" | "dbus-machine-id" | "host-salt-only";
export interface LinuxKeyStoreProcessResult { status: number | null; output: Buffer }
export type LinuxKeyStoreProcessRunner = (command: string, args: string[], input?: string | Buffer, timeoutMs?: number) => Promise<LinuxKeyStoreProcessResult>;
export interface LinuxConnectionKeyStoreOptions {
  stateDir: string; dataDir?: string; env?: NodeJS.ProcessEnv; runProcess?: LinuxKeyStoreProcessRunner;
  secretToolPaths?: readonly string[]; systemdCredsPaths?: readonly string[]; machineIdPaths?: { etc?: string; dbus?: string };
}
interface SealedKeyEnvelope { formatVersion: 1; kdfSource: LinuxSealedKdfSource; salt: string; iv: string; tag: string; data: string }

const VALID_BACKENDS = new Set<LinuxKeyStoreBackend>(["secret-service", "systemd-creds-user", "sealed-file"]);
const VALID_KDF_SOURCES = new Set<LinuxSealedKdfSource>(["etc-machine-id", "dbus-machine-id", "host-salt-only"]);
const MACHINE_ID_RE = /^[0-9a-f]{32}$/;
const NAMESPACE_RE = /^[a-f0-9]{64}$/;
const ZERO_MACHINE_ID = "0".repeat(32);
const LINUX_ENV_KEYS = ["HOME", "TEMP", "TMP", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];
const keystoreQueues = new Map<string, Promise<void>>();
const activeKeystoreLocks = new AsyncLocalStorage<Set<string>>();
const sealedAad = (kdfSource: LinuxSealedKdfSource, namespace: string): Buffer =>
  Buffer.from(`kulo-linux-sealed-v1\0${kdfSource}\0${namespace}`, "utf8");
const decodeKey32 = (raw: Buffer, code: ConnectionVaultErrorCode): Buffer =>
  decodeBase64Strict(raw.toString("utf8").trim(), 64, 32, code);
const findExe = (candidates: readonly string[]): string | undefined => candidates.find((c) => fs.existsSync(c));

function readStrictPrivateFile(filePath: string, maxBytes = 65_536): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    vaultErr(VE.io);
  }
  try {
    const stat = fs.fstatSync(fd);
    checkVault(
      stat.isFile() && stat.size <= maxBytes && (typeof process.getuid !== "function" || stat.uid === process.getuid())
        && (process.platform === "win32" || (stat.mode & 0o077) === 0),
    );
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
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
  readonly #env: NodeJS.ProcessEnv;
  readonly #run: LinuxKeyStoreProcessRunner;
  readonly #opts: LinuxConnectionKeyStoreOptions;

  constructor(options: LinuxConnectionKeyStoreOptions) {
    this.#opts = options;
    this.#stateDir = path.resolve(options.stateDir);
    this.#dataDir = path.resolve(options.dataDir ?? path.dirname(this.#stateDir));
    this.#keystoreDir = path.join(this.#stateDir, ".secure", "linux-keystore");
    this.#env = options.env ?? process.env;
    this.#run = options.runProcess ?? ((cmd, args, input, timeoutMs = 15_000) =>
      runPrivateVaultProcess(cmd, args, { env: buildVaultProcessEnv(this.#env, LINUX_ENV_KEYS), input, timeoutMs, maxBytes: 65_536 }));
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.#keystoreDir;
    const held = activeKeystoreLocks.getStore();
    if (held?.has(key)) return operation();
    return runSerialVaultQueue(keystoreQueues, key, async () => {
      assertPrivateVaultDir(path.join(this.#stateDir, ".secure"), true);
      assertPrivateVaultDir(this.#keystoreDir, true);
      const release = await acquireVaultLockFile(path.join(this.#keystoreDir, ".keystore.lock"), false);
      const nextHeld = new Set(held);
      nextHeld.add(key);
      try { return await activeKeystoreLocks.run(nextHeld, operation); }
      finally { release(); }
    });
  }

  #secretTool(): string | undefined { return findExe(this.#opts.secretToolPaths ?? ["/usr/bin/secret-tool", "/bin/secret-tool"]); }
  #systemdCreds(): string | undefined { return findExe(this.#opts.systemdCredsPaths ?? ["/usr/bin/systemd-creds", "/bin/systemd-creds"]); }
  #pinPath(): string { return path.join(this.#keystoreDir, "backend.json"); }
  #machineId(kind: "etc" | "dbus"): string | undefined {
    return readValidatedMachineId(kind === "etc" ? (this.#opts.machineIdPaths?.etc ?? "/etc/machine-id") : (this.#opts.machineIdPaths?.dbus ?? "/var/lib/dbus/machine-id"));
  }
  #readPinnedBackend(): LinuxKeyStoreBackend | undefined {
    const raw = readStrictPrivateFile(this.#pinPath(), 4096);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as { formatVersion?: unknown; backend?: LinuxKeyStoreBackend };
      checkVault(parsed.formatVersion === 1 && parsed.backend && VALID_BACKENDS.has(parsed.backend));
      return parsed.backend;
    } catch (err) { rethrowVault(err, VE.corrupt); }
  }
  #writePinnedBackend(backend: LinuxKeyStoreBackend): void {
    writePrivateVaultFile(this.#pinPath(), `${JSON.stringify({ formatVersion: 1, backend }, null, 2)}\n`, true);
  }
  async #probeSecretService(): Promise<boolean> {
    const exe = this.#secretTool();
    if (!exe || !this.#env.DBUS_SESSION_BUS_ADDRESS) return false;
    try {
      const p = await this.#run(exe, ["lookup", "kulo-service", "connection-vault", "kulo-probe", "availability-check"], undefined, 5_000);
      return p.status === 0 || p.status === 1;
    } catch { return false; }
  }
  async #probeSystemdCredsUser(): Promise<boolean> {
    const exe = this.#systemdCreds();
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
    const hasLegacy = [
      path.join(this.#stateDir, "connection-vault.json"),
      path.join(this.#dataDir, "standby", "sync-key.enc"),
      path.join(this.#dataDir, "standby", "replica", "connection-vault.json"),
      path.join(this.#dataDir, "standby", "replica", "vault-envelope.enc"),
    ].some((p) => fs.existsSync(p));
    if (hasLegacy) {
      checkVault(await this.#probeSecretService(), VE.locked);
      if (createPin) this.#writePinnedBackend("secret-service");
      return "secret-service";
    }
    const selected: LinuxKeyStoreBackend = (await this.#probeSecretService()) ? "secret-service"
      : (await this.#probeSystemdCredsUser()) ? "systemd-creds-user" : "sealed-file";
    if (createPin) this.#writePinnedBackend(selected);
    return selected;
  }
  async #secretServiceGetOrCreate(namespace: string, create: boolean): Promise<Buffer> {
    const exe = this.#secretTool();
    checkVault(exe && this.#env.DBUS_SESSION_BUS_ADDRESS, VE.locked);
    const attrs = ["kulo-service", "connection-vault", "kulo-instance", namespace];
    const res = await this.#run(exe, ["lookup", ...attrs]);
    if (res.status === 0) return decodeKey32(res.output, VE.unavail);
    checkVault(res.status === 1, VE.locked);
    checkVault(create, VE.missing);
    const key = randomBytes(32);
    const stored = await this.#run(exe, ["store", "--label=Kulo connection vault master key", ...attrs], key.toString("base64"));
    if (stored.status !== 0) {
      key.fill(0);
      vaultErr(VE.locked);
    }
    return key;
  }
  async #systemdCredsGetOrCreate(namespace: string, create: boolean): Promise<Buffer> {
    const exe = this.#systemdCreds();
    checkVault(exe, VE.unavail);
    const credPath = path.join(this.#keystoreDir, `${namespace}.cred`);
    const credName = `kulo-vault-${namespace.slice(0, 24)}`;
    const existing = readStrictPrivateFile(credPath, 32_768);
    if (existing) {
      const dec = await this.#run(exe, ["decrypt", "--user", `--name=${credName}`, "-", "-"], existing);
      checkVault(dec.status === 0, VE.unavail);
      return decodeKey32(dec.output, VE.corrupt);
    }
    checkVault(create, VE.missing);
    const key = randomBytes(32);
    const enc = await this.#run(exe, ["encrypt", "--user", "--with-key=host", `--name=${credName}`, "-", "-"], key.toString("base64"));
    if (enc.status !== 0 || !enc.output.length) {
      key.fill(0);
      vaultErr(VE.unavail);
    }
    writePrivateVaultFile(credPath, enc.output, true);
    return key;
  }
  #deriveSealedKek(kdfSource: LinuxSealedKdfSource, namespace: string, salt: Buffer, createSalt: boolean): Buffer {
    let seed: string;
    if (kdfSource === "etc-machine-id" || kdfSource === "dbus-machine-id") {
      const id = this.#machineId(kdfSource === "etc-machine-id" ? "etc" : "dbus");
      checkVault(id, VE.missing);
      seed = id;
    } else {
      const hostSaltPath = path.join(this.#keystoreDir, ".host-salt");
      const existing = readStrictPrivateFile(hostSaltPath, 1024);
      if (existing) {
        const trimmed = existing.toString("utf8").trim();
        const buf = Buffer.from(trimmed, "hex");
        checkVault(buf.length === 32 && buf.toString("hex") === trimmed);
        seed = buf.toString("hex");
      } else {
        checkVault(createSalt, VE.missing);
        const nextSalt = randomBytes(32);
        writePrivateVaultFile(hostSaltPath, `${nextSalt.toString("hex")}\n`, true);
        seed = nextSalt.toString("hex");
      }
    }
    return Buffer.from(hkdfSync("sha256", Buffer.from(`${seed}\0${this.#stateDir}`, "utf8"), salt, Buffer.from(`kulo-linux-sealed-v1:${namespace}`, "utf8"), 32));
  }
  #sealedFileGetOrCreate(namespace: string, create: boolean): Buffer {
    const keyPath = path.join(this.#keystoreDir, `${namespace}.key`);
    const existingRaw = readStrictPrivateFile(keyPath, 16_384);
    if (existingRaw) {
      let env: Partial<SealedKeyEnvelope>;
      try { env = JSON.parse(existingRaw.toString("utf8")) as Partial<SealedKeyEnvelope>; }
      catch { vaultErr(VE.corrupt); }
      checkVault(
        env.formatVersion === 1 && env.kdfSource && VALID_KDF_SOURCES.has(env.kdfSource)
          && typeof env.salt === "string" && typeof env.iv === "string" && typeof env.tag === "string" && typeof env.data === "string",
      );
      const [salt, iv, tag, data] = [env.salt, env.iv, env.tag, env.data].map((s) => Buffer.from(s, "base64")) as [Buffer, Buffer, Buffer, Buffer];
      checkVault(salt.length === 32 && iv.length === 12 && tag.length === 16 && data.length === 32);
      const kek = this.#deriveSealedKek(env.kdfSource, namespace, salt, false);
      return withZeroed(kek, () => {
        try {
          const key = aesGcmOpen(kek, sealedAad(env.kdfSource!, namespace), iv, tag, data);
          checkVault(key.length === 32);
          return key;
        } catch (err) { rethrowVault(err, VE.corrupt); }
      });
    }
    checkVault(create, VE.missing);
    const kdfSource: LinuxSealedKdfSource = this.#machineId("etc") ? "etc-machine-id"
      : this.#machineId("dbus") ? "dbus-machine-id" : "host-salt-only";
    const salt = randomBytes(32);
    const key = randomBytes(32);
    const kek = this.#deriveSealedKek(kdfSource, namespace, salt, true);
    return withZeroed(kek, () => {
      const s = aesGcmSeal(kek, sealedAad(kdfSource, namespace), key);
      const env: SealedKeyEnvelope = { formatVersion: 1, kdfSource, salt: salt.toString("base64"), iv: s.iv.toString("base64"), tag: s.tag.toString("base64"), data: s.data.toString("base64") };
      writePrivateVaultFile(keyPath, `${JSON.stringify(env, null, 2)}\n`, true);
      return key;
    });
  }

  async checkAvailability(): Promise<void> {
    await this.runExclusive(async () => {
      const backend = await this.#resolveBackendLocked(false);
      if (backend === "secret-service" && !(await this.#probeSecretService())) vaultErr(VE.locked);
      if (backend === "systemd-creds-user" && !(await this.#probeSystemdCredsUser())) vaultErr(VE.unavail);
    });
  }
  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    checkVault(NAMESPACE_RE.test(namespace), VE.input);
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
