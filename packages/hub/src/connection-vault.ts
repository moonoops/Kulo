import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  ConnectionVaultError, acquireVaultLockFile, assertPrivateVaultDir, buildVaultProcessEnv,
  isVaultRecord, runPrivateVaultProcess, runSerialVaultQueue, writePrivateVaultFile,
  type ConnectionVaultErrorCode, type ConnectionVaultKeyStore,
} from "./connection-vault-errors.js";
import { LinuxConnectionKeyStore } from "./linux-keystore.js";

export { ConnectionVaultError, type ConnectionVaultKeyStore };
export { LinuxConnectionKeyStore, type LinuxConnectionKeyStoreOptions, type LinuxKeyStoreBackend } from "./linux-keystore.js";
export type ConnectionSecretFields = Record<string, string>;

export const isOptionalPushVaultRef = (ref: string): boolean =>
  ref === "apns:auth-key" || ref.startsWith("apns:device:") || ref.startsWith("push-channel:");

/** Push and health connections can defer vault access until after the Hub starts. */
export async function hasRequiredStartupSecrets(vault: Partial<Pick<LocalConnectionVault, "storedRefs" | "refs">>): Promise<boolean> {
  const stored = await (vault.storedRefs?.() ?? vault.refs?.() ?? []);
  return stored.some((ref) => !isOptionalPushVaultRef(ref) && !ref.startsWith("health:") && !ref.startsWith("cloud-p2p:"));
}

interface EncryptedEntry { iv: string; tag: string; data: string }
interface VaultDocument { version: 1; namespace: string; entries: Record<string, EncryptedEntry>; manifest: { iv: string; tag: string } }

const E_UNAVAIL: ConnectionVaultErrorCode = "connection_vault_unavailable";
const E_CORRUPT: ConnectionVaultErrorCode = "connection_vault_corrupt";
const E_INPUT: ConnectionVaultErrorCode = "connection_vault_invalid_input";
const E_IO: ConnectionVaultErrorCode = "connection_vault_io";
const E_LOCKED: ConnectionVaultErrorCode = "connection_vault_locked";

const queues = new Map<string, Promise<void>>();
const MAX_VAULT_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 1024 * 1024;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENV_KEYS = [
  "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];

function vaultErr(code: ConnectionVaultErrorCode): never { throw new ConnectionVaultError(code); }
function checkVault(cond: unknown, code: ConnectionVaultErrorCode): asserts cond { if (!cond) vaultErr(code); }
function rethrowVault(err: unknown, fallback: ConnectionVaultErrorCode): never {
  throw err instanceof ConnectionVaultError ? err : new ConnectionVaultError(fallback);
}
const sha256Ns = (prefix: string, dir: string): string =>
  createHash("sha256").update(prefix).update(path.resolve(dir)).digest("hex");
const validRef = (ref: unknown): ref is string =>
  typeof ref === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/.test(ref) && !UNSAFE_KEYS.has(ref);

function fieldsCopy(value: unknown): ConnectionSecretFields {
  checkVault(
    isVaultRecord(value) && Object.keys(value).length <= 100
      && !Object.entries(value).some(([k, v]) => !k || k.length > 128 || UNSAFE_KEYS.has(k) || typeof v !== "string"),
    E_INPUT,
  );
  const copy = Object.fromEntries(Object.entries(value)) as ConnectionSecretFields;
  checkVault(Buffer.byteLength(JSON.stringify(copy), "utf8") <= MAX_ENTRY_BYTES, E_INPUT);
  return copy;
}

function decodeBase64(value: unknown, size?: number): Buffer {
  checkVault(typeof value === "string" && value.length <= MAX_ENTRY_BYTES * 2 && value.length % 4 === 0 && /^[a-zA-Z0-9+/]*={0,2}$/.test(value), E_CORRUPT);
  const decoded = Buffer.from(value, "base64");
  checkVault(decoded.toString("base64") === value && (size === undefined || decoded.length === size), E_CORRUPT);
  return decoded;
}

const privateProcess = (command: string, args: string[], input?: string | Buffer, timeoutMs = 15_000) =>
  runPrivateVaultProcess(command, args, { env: buildVaultProcessEnv(process.env, ENV_KEYS, true), input, timeoutMs });

async function readKeyFromStore(store: ConnectionVaultKeyStore, namespace: string, create: boolean): Promise<Buffer> {
  let key: Buffer;
  try { key = await store.getOrCreateKey(namespace, create); } catch (err) { rethrowVault(err, E_UNAVAIL); }
  checkVault(Buffer.isBuffer(key) && key.length === 32, E_UNAVAIL);
  return Buffer.from(key);
}

class MacConnectionKeyStore implements ConnectionVaultKeyStore {
  #preparation?: Promise<string>;
  constructor(readonly stateDir: string) {}
  #helper(): Promise<string> {
    return this.#preparation ??= (async () => {
      const directory = path.join(this.stateDir, ".secure");
      assertPrivateVaultDir(directory);
      fs.chmodSync(directory, 0o700);
      const source = fs.readFileSync(fileURLToPath(new URL("../native/kulo-vault-keychain.c", import.meta.url)), "utf8");
      const digest = createHash("sha256").update(source).update(process.arch).digest("hex").slice(0, 20);
      const helper = path.join(directory, `kulo-vault-keychain-${digest}`);
      if (!fs.existsSync(helper)) {
        const tmp = `${helper}.${randomBytes(8).toString("hex")}.tmp`;
        try {
          const bundled = fileURLToPath(new URL("./kulo-vault-keychain", import.meta.url));
          if (fs.existsSync(bundled)) {
            const st = fs.lstatSync(bundled);
            checkVault(st.isFile() && !st.isSymbolicLink(), E_UNAVAIL);
            fs.copyFileSync(bundled, tmp, fs.constants.COPYFILE_EXCL);
          } else {
            const compiled = await privateProcess("/usr/bin/clang", [
              "-x", "c", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-deprecated-declarations",
              "-framework", "CoreFoundation", "-framework", "Security", "-o", tmp, "-",
            ], source, 30_000);
            checkVault(compiled.status === 0, E_UNAVAIL);
            const signed = await privateProcess("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.connection-vault-helper", tmp]);
            checkVault(signed.status === 0, E_UNAVAIL);
          }
          fs.chmodSync(tmp, 0o500);
          fs.renameSync(tmp, helper);
        } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
      }
      const stat = fs.lstatSync(helper);
      checkVault(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, E_UNAVAIL);
      return helper;
    })().catch((err: unknown) => { this.#preparation = undefined; rethrowVault(err, E_UNAVAIL); });
  }
  async checkAvailability(): Promise<void> {
    const res = await privateProcess(await this.#helper(), ["--status"]);
    checkVault(res.status === 0, res.status === 11 ? E_LOCKED : E_UNAVAIL);
  }
  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    const res = await privateProcess(await this.#helper(), [create ? "create" : "read", namespace]);
    checkVault(res.status === 0, res.status === 10 ? "connection_vault_key_missing" : res.status === 11 ? E_LOCKED : E_UNAVAIL);
    checkVault(res.output.length === 32, E_UNAVAIL);
    return res.output;
  }
}

// Fixed code; only non-secret namespace and operation arrive on stdin.
const WINDOWS_KEYSTORE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
public static class KuloVaultCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  private struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool Read(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool Write(ref Credential credential, uint flags);
  [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr credential);
  public static byte[] Get(string name, bool create) {
    using (var mutex = new Mutex(false, "Local\\Kulo.ConnectionVault." + name)) {
      if (!mutex.WaitOne(10000)) throw new Exception();
      try {
        IntPtr pointer;
        if (Read("Kulo.ConnectionVault." + name, 1, 0, out pointer)) {
          try {
            var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            if (credential.CredentialBlobSize != 32) throw new Exception();
            var result = new byte[32]; Marshal.Copy(credential.CredentialBlob, result, 0, 32); return result;
          } finally { CredFree(pointer); }
        }
        if (Marshal.GetLastWin32Error() != 1168 || !create) throw new Exception();
        var key = new byte[32]; using (var random = RandomNumberGenerator.Create()) random.GetBytes(key);
        var buffer = Marshal.AllocHGlobal(32);
        try {
          Marshal.Copy(key, 0, buffer, 32);
          var credential = new Credential { Type=1, TargetName="Kulo.ConnectionVault." + name, Comment="Kulo connection vault master key", CredentialBlobSize=32, CredentialBlob=buffer, Persist=2, UserName=Environment.UserName };
          if (!Write(ref credential, 0)) { Array.Clear(key, 0, key.Length); throw new Exception(); }
        } finally { for (int i=0; i<32; i++) Marshal.WriteByte(buffer, i, 0); Marshal.FreeHGlobal(buffer); }
        return key;
      } finally { mutex.ReleaseMutex(); }
    }
  }
}
'@
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($request.namespace -notmatch '^[a-f0-9]{64}$') { exit 12 }
  $key = [KuloVaultCredential]::Get([string]$request.namespace, [bool]$request.create)
  [Console]::Out.Write([Convert]::ToBase64String($key))
  [Array]::Clear($key, 0, $key.Length)
  exit 0
} catch { exit 12 }
`;

class WindowsConnectionKeyStore implements ConnectionVaultKeyStore {
  #executable(): string {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    const exe = root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
    checkVault(exe && fs.existsSync(exe), E_UNAVAIL);
    return exe;
  }
  async checkAvailability(): Promise<void> { this.#executable(); }
  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    const res = await privateProcess(this.#executable(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_KEYSTORE_SCRIPT], JSON.stringify({ namespace, create }));
    const encoded = res.output.toString("utf8").trim(), key = Buffer.from(encoded, "base64");
    checkVault(res.status === 0 && key.length === 32 && key.toString("base64") === encoded, E_UNAVAIL);
    return key;
  }
}

function systemKeyStore(stateDir: string, dataDir?: string): ConnectionVaultKeyStore {
  if (process.platform === "darwin") return new MacConnectionKeyStore(stateDir);
  if (process.platform === "linux") return new LinuxConnectionKeyStore({ stateDir, dataDir });
  if (process.platform === "win32") return new WindowsConnectionKeyStore();
  const fail = async (): Promise<never> => vaultErr(E_UNAVAIL);
  return { getOrCreateKey: fail, checkAvailability: fail };
}

/** Keeps a refresh callback locked as one transaction, independently of encrypted file writes. */
export function runWithLocalCredentialLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = path.join(directory, ".connection-vault.lock");
  return runSerialVaultQueue(queues, lockPath, async () => {
    let release: () => void;
    try { assertPrivateVaultDir(directory); release = await acquireVaultLockFile(lockPath, true); }
    catch (err) { rethrowVault(err, E_IO); }
    try { return await operation(); }
    finally { try { release(); } catch { vaultErr(E_IO); } }
  });
}

export const createStandbyVaultNamespace = (dataDir: string): string => sha256Ns("kulo-standby-vault-v1\0", dataDir);

export async function getOrCreateClusterKek(options: {
  dataDir: string; hubStateDir: string; keyStore?: ConnectionVaultKeyStore; create?: boolean;
}): Promise<Buffer> {
  const store = options.keyStore ?? systemKeyStore(path.resolve(options.hubStateDir), path.resolve(options.dataDir));
  return readKeyFromStore(store, sha256Ns("kulo-standby-kek-v1\0", options.dataDir), options.create ?? true);
}

/** Serializes cluster sync-key check/generate/persist across processes and in-process callers. */
export async function runWithClusterKeyLock<T>(
  options: { dataDir: string; hubStateDir: string; keyStore?: ConnectionVaultKeyStore }, operation: () => Promise<T>,
): Promise<T> {
  const hubStateDir = path.resolve(options.hubStateDir);
  const store = options.keyStore ?? systemKeyStore(hubStateDir, path.resolve(options.dataDir));
  return runWithLocalCredentialLock(hubStateDir, () => (store.runExclusive ? store.runExclusive(operation) : operation()));
}

export class LocalConnectionVault {
  readonly filePath: string;
  readonly namespace: string;
  readonly #stateDir: string;
  readonly #store: ConnectionVaultKeyStore;
  #key?: Buffer;
  #onChange?: () => void;

  constructor(options: { stateDir: string; keyStore?: ConnectionVaultKeyStore; helperStateDir?: string; namespaceOverride?: string }) {
    this.#stateDir = path.resolve(options.stateDir);
    this.filePath = path.join(this.#stateDir, "connection-vault.json");
    if (options.namespaceOverride !== undefined) {
      checkVault(/^[a-f0-9]{64}$/.test(options.namespaceOverride), E_INPUT);
      this.namespace = options.namespaceOverride;
    } else this.namespace = sha256Ns("kulo-connection-vault-v1\0", this.#stateDir);
    this.#store = options.keyStore ?? systemKeyStore(path.resolve(options.helperStateDir ?? this.#stateDir));
  }

  setOnChange(hook: (() => void) | undefined): void { this.#onChange = hook; }
  async #run<T>(op: () => Promise<T>): Promise<T> {
    try { return await runWithLocalCredentialLock(this.#stateDir, op); } catch (err) { rethrowVault(err, E_IO); }
  }
  async #mutate(createIfMissing: boolean, fn: (doc: VaultDocument | undefined, key: Buffer) => Record<string, EncryptedEntry> | undefined): Promise<void> {
    let changed = false;
    await this.#run(async () => {
      const loaded = await this.#loadValidated(createIfMissing);
      if (!loaded) return;
      const nextEntries = fn(loaded.doc, loaded.key);
      if (nextEntries) { this.#write(nextEntries, loaded.key); changed = true; }
    });
    if (changed) this.#onChange?.();
  }
  async #master(create: boolean): Promise<Buffer> {
    return (this.#key ??= await readKeyFromStore(this.#store, this.namespace, create));
  }

  #load(): VaultDocument | undefined {
    try {
      let stat: fs.Stats;
      try { stat = fs.lstatSync(this.filePath); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        vaultErr(E_IO);
      }
      checkVault(stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_VAULT_BYTES, E_CORRUPT);
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      checkVault(
        isVaultRecord(parsed) && parsed.version === 1 && parsed.namespace === this.namespace
          && isVaultRecord(parsed.entries) && isVaultRecord(parsed.manifest) && Object.keys(parsed.entries).length <= 10_000,
        E_CORRUPT,
      );
      decodeBase64(parsed.manifest.iv, 12);
      decodeBase64(parsed.manifest.tag, 16);
      for (const [ref, entry] of Object.entries(parsed.entries)) {
        checkVault(validRef(ref) && isVaultRecord(entry), E_CORRUPT);
        decodeBase64(entry.iv, 12);
        decodeBase64(entry.tag, 16);
        decodeBase64(entry.data);
      }
      return parsed as unknown as VaultDocument;
    } catch (err) { rethrowVault(err, E_CORRUPT); }
  }

  #aad(ref: string): Buffer { return Buffer.from(`kulo-connection-vault-v1\0${this.namespace}\0${ref}`, "utf8"); }
  #manifestData(doc: Pick<VaultDocument, "version" | "namespace" | "entries">): Buffer {
    return Buffer.from(JSON.stringify([doc.version, doc.namespace, Object.keys(doc.entries).sort().map((ref) => [ref, doc.entries[ref]])]), "utf8");
  }
  #validate(doc: VaultDocument, key: Buffer): void {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, decodeBase64(doc.manifest.iv, 12));
      decipher.setAAD(this.#manifestData(doc));
      decipher.setAuthTag(decodeBase64(doc.manifest.tag, 16));
      decipher.final();
    } catch { vaultErr(E_CORRUPT); }
  }
  async #loadValidated(createIfMissing: boolean): Promise<{ doc: VaultDocument | undefined; key: Buffer } | undefined> {
    const doc = this.#load();
    if (!doc && !createIfMissing) return undefined;
    const key = await this.#master(!doc);
    if (doc) this.#validate(doc, key);
    return { doc, key };
  }

  #encrypt(ref: string, fields: ConnectionSecretFields, key: Buffer): EncryptedEntry {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(this.#aad(ref));
    const plaintext = Buffer.from(JSON.stringify(fields), "utf8");
    try {
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") };
    } finally { plaintext.fill(0); }
  }
  #decrypt(ref: string, entry: EncryptedEntry, key: Buffer): ConnectionSecretFields {
    let plaintext: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, decodeBase64(entry.iv, 12));
      decipher.setAAD(this.#aad(ref));
      decipher.setAuthTag(decodeBase64(entry.tag, 16));
      plaintext = Buffer.concat([decipher.update(decodeBase64(entry.data)), decipher.final()]);
      return fieldsCopy(JSON.parse(plaintext.toString("utf8")));
    } catch { return vaultErr(E_CORRUPT); }
    finally { plaintext?.fill(0); }
  }
  #write(entries: Record<string, EncryptedEntry>, key: Buffer): void {
    const iv = randomBytes(12);
    const doc: VaultDocument = { version: 1, namespace: this.namespace, entries, manifest: { iv: iv.toString("base64"), tag: "" } };
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(this.#manifestData(doc));
    cipher.final();
    doc.manifest.tag = cipher.getAuthTag().toString("base64");
    const serialized = JSON.stringify(doc);
    checkVault(Buffer.byteLength(serialized, "utf8") <= MAX_VAULT_BYTES, E_INPUT);
    writePrivateVaultFile(this.filePath, serialized);
  }

  async ready(): Promise<{ available: boolean; error?: string }> {
    try {
      await this.#run(async () => {
        if (!(await this.#loadValidated(false)) && this.#store.checkAvailability) await this.#store.checkAvailability();
      });
      return { available: true };
    } catch (err) {
      return { available: false, error: err instanceof ConnectionVaultError ? err.message : new ConnectionVaultError(E_UNAVAIL).message };
    }
  }
  async get(ref: string): Promise<ConnectionSecretFields | undefined> {
    checkVault(validRef(ref), E_INPUT);
    return this.#run(async () => {
      const loaded = await this.#loadValidated(false);
      return loaded?.doc && Object.hasOwn(loaded.doc.entries, ref) ? this.#decrypt(ref, loaded.doc.entries[ref]!, loaded.key) : undefined;
    });
  }
  async entries(): Promise<Array<{ ref: string; fields: ConnectionSecretFields }>> {
    return this.#run(async () => {
      const loaded = await this.#loadValidated(false);
      return loaded?.doc ? Object.entries(loaded.doc.entries).map(([ref, entry]) => ({ ref, fields: this.#decrypt(ref, entry, loaded.key) })) : [];
    });
  }
  async refs(): Promise<string[]> { return (await this.entries()).map((e) => e.ref); }
  /** Structurally validated names only. Authenticated reads still go through refs(), entries() or get(). */
  async storedRefs(): Promise<string[]> { return this.#run(async () => { const doc = this.#load(); return doc ? Object.keys(doc.entries) : []; }); }

  async set(ref: string, fields: ConnectionSecretFields): Promise<void> {
    checkVault(validRef(ref), E_INPUT);
    const safeFields = fieldsCopy(fields);
    await this.#mutate(true, (doc, key) => ({ ...(doc?.entries ?? {}), [ref]: this.#encrypt(ref, safeFields, key) }));
  }
  async replaceAllEntries(items: ReadonlyArray<{ ref: string; fields: ConnectionSecretFields }>): Promise<void> {
    checkVault(items.length <= 10_000, E_INPUT);
    const seen = new Set<string>();
    const validated = items.map((item) => {
      checkVault(validRef(item.ref) && !seen.has(item.ref), E_INPUT);
      seen.add(item.ref);
      return { ref: item.ref, fields: fieldsCopy(item.fields) };
    });
    await this.#mutate(validated.length > 0, (_doc, key) =>
      Object.fromEntries(validated.map(({ ref, fields }) => [ref, this.#encrypt(ref, fields, key)])));
  }
  async delete(ref: string): Promise<void> {
    checkVault(validRef(ref), E_INPUT);
    await this.#mutate(false, (doc) => {
      if (!doc || !Object.hasOwn(doc.entries, ref)) return undefined;
      delete doc.entries[ref];
      return doc.entries;
    });
  }
}
