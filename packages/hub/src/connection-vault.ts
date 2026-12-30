import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  ConnectionVaultError, VE, acquireVaultLockFile, aesGcmOpen, aesGcmSeal, assertPrivateVaultDir,
  buildVaultProcessEnv, checkVault, decodeBase64Strict, isVaultRecord, rethrowVault,
  runPrivateVaultProcess, runSerialVaultQueue, sha256Hex, vaultErr, withZeroed, writePrivateVaultFile,
  type ConnectionVaultKeyStore,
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
  return stored.some((ref) =>
    !isOptionalPushVaultRef(ref) && !ref.startsWith("health:") && !ref.startsWith("cloud-p2p:")
    && !ref.startsWith("remote-agent:") && !ref.startsWith("remote-bridge:"),
  );
}

interface EncryptedEntry { iv: string; tag: string; data: string }
interface VaultDocument { version: 1; namespace: string; entries: Record<string, EncryptedEntry>; manifest: { iv: string; tag: string } }

const queues = new Map<string, Promise<void>>();
const MAX_VAULT_BYTES = 32 * 1024 * 1024, MAX_ENTRY_BYTES = 1024 * 1024;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ownProp = (rec: object, k: string) => Object.hasOwn(rec, k);
const ENV_KEYS = [
  "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];
const sha256Ns = (prefix: string, dir: string) => sha256Hex(prefix, path.resolve(dir));
const validRef = (ref: unknown): ref is string =>
  typeof ref === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/.test(ref) && !UNSAFE_KEYS.has(ref);
const decodeB64 = (value: unknown, size?: number) => decodeBase64Strict(value, MAX_ENTRY_BYTES * 2, size, VE.corrupt);
const privateProcess = (cmd: string, args: string[], input?: string | Buffer, timeoutMs = 15_000) =>
  runPrivateVaultProcess(cmd, args, { env: buildVaultProcessEnv(process.env, ENV_KEYS, true), input, timeoutMs });
const b64Obj = (s: { iv: Buffer; tag: Buffer; data?: Buffer }) =>
  s.data ? { iv: s.iv.toString("base64"), tag: s.tag.toString("base64"), data: s.data.toString("base64") }
    : { iv: s.iv.toString("base64"), tag: s.tag.toString("base64") };

function fieldsCopy(value: unknown): ConnectionSecretFields {
  checkVault(
    isVaultRecord(value) && Object.keys(value).length <= 100
      && !Object.entries(value).some(([k, v]) => !k || k.length > 128 || UNSAFE_KEYS.has(k) || typeof v !== "string"),
    VE.input,
  );
  const copy = Object.fromEntries(Object.entries(value)) as ConnectionSecretFields;
  checkVault(Buffer.byteLength(JSON.stringify(copy), "utf8") <= MAX_ENTRY_BYTES, VE.input);
  return copy;
}
async function readKeyFromStore(store: ConnectionVaultKeyStore, namespace: string, create: boolean): Promise<Buffer> {
  try {
    const key = await store.getOrCreateKey(namespace, create);
    checkVault(Buffer.isBuffer(key) && key.length === 32, VE.unavail);
    return Buffer.from(key);
  } catch (err) {
    rethrowVault(err, VE.unavail);
  }
}

class MacConnectionKeyStore implements ConnectionVaultKeyStore {
  #prep?: Promise<string>;
  constructor(readonly stateDir: string) {}
  #helper(): Promise<string> {
    return this.#prep ??= (async () => {
      const dir = path.join(this.stateDir, ".secure");
      assertPrivateVaultDir(dir);
      fs.chmodSync(dir, 0o700);
      const source = fs.readFileSync(fileURLToPath(new URL("../native/kulo-vault-keychain.c", import.meta.url)), "utf8");
      const helper = path.join(dir, `kulo-vault-keychain-${sha256Hex(source, process.arch).slice(0, 20)}`);
      if (!fs.existsSync(helper)) {
        const tmp = `${helper}.${randomBytes(8).toString("hex")}.tmp`;
        try {
          const bundled = fileURLToPath(new URL("./kulo-vault-keychain", import.meta.url));
          if (fs.existsSync(bundled)) {
            const st = fs.lstatSync(bundled);
            checkVault(st.isFile() && !st.isSymbolicLink(), VE.unavail);
            fs.copyFileSync(bundled, tmp, fs.constants.COPYFILE_EXCL);
          } else {
            const c = await privateProcess("/usr/bin/clang", [
              "-x", "c", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-deprecated-declarations",
              "-framework", "CoreFoundation", "-framework", "Security", "-o", tmp, "-",
            ], source, 30_000);
            checkVault(c.status === 0, VE.unavail);
            checkVault((await privateProcess("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.connection-vault-helper", tmp])).status === 0, VE.unavail);
          }
          fs.chmodSync(tmp, 0o500);
          fs.renameSync(tmp, helper);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      }
      const st = fs.lstatSync(helper);
      checkVault(st.isFile() && !st.isSymbolicLink() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o077) === 0, VE.unavail);
      return helper;
    })().catch((err: unknown) => {
      this.#prep = undefined;
      rethrowVault(err, VE.unavail);
    });
  }
  async checkAvailability(): Promise<void> {
    const res = await privateProcess(await this.#helper(), ["--status"]);
    checkVault(res.status === 0, res.status === 11 ? VE.locked : VE.unavail);
  }
  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    const res = await privateProcess(await this.#helper(), [create ? "create" : "read", namespace]);
    checkVault(res.status === 0, res.status === 10 ? VE.missing : res.status === 11 ? VE.locked : VE.unavail);
    checkVault(res.output.length === 32, VE.unavail);
    return res.output;
  }
}

// Fixed code; only non-secret namespace and operation arrive on stdin.
export const WINDOWS_KEYSTORE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Security.Cryptography; using System.Threading;
public static class KuloVaultCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  private struct Credential { public uint Flags, Type; public string TargetName, Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist, AttributeCount; public IntPtr Attributes; public string TargetAlias, UserName; }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Read(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Write(ref Credential credential, uint flags);
  [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr credential);
  public static byte[] Get(string name, bool create) {
    using (var m = new Mutex(false, "Local\\Kulo.ConnectionVault." + name)) {
      if (!m.WaitOne(10000)) throw new Exception();
      try {
        IntPtr p;
        if (Read("Kulo.ConnectionVault." + name, 1, 0, out p)) {
          try { var c = (Credential)Marshal.PtrToStructure(p, typeof(Credential)); if (c.CredentialBlobSize != 32) throw new Exception(); var r = new byte[32]; Marshal.Copy(c.CredentialBlob, r, 0, 32); return r; } finally { CredFree(p); }
        }
        if (Marshal.GetLastWin32Error() != 1168 || !create) throw new Exception();
        var key = new byte[32]; using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(key);
        var buf = Marshal.AllocHGlobal(32);
        try {
          Marshal.Copy(key, 0, buf, 32);
          var c = new Credential { Type=1, TargetName="Kulo.ConnectionVault." + name, Comment="Kulo connection vault master key", CredentialBlobSize=32, CredentialBlob=buf, Persist=2, UserName=Environment.UserName };
          if (!Write(ref c, 0)) { Array.Clear(key, 0, key.Length); throw new Exception(); }
        } finally { for (int i=0; i<32; i++) Marshal.WriteByte(buf, i, 0); Marshal.FreeHGlobal(buf); }
        return key;
      } finally { m.ReleaseMutex(); }
    }
  }
}
'@
  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($req.namespace -notmatch '^[a-f0-9]{64}$') { exit 12 }
  $key = [KuloVaultCredential]::Get([string]$req.namespace, [bool]$req.create)
  try { [Console]::Out.Write([Convert]::ToBase64String($key)) }
  finally { [Array]::Clear($key, 0, $key.Length) }
  exit 0
} catch { exit 12 }
`;

function createWindowsKeyStore(): ConnectionVaultKeyStore {
  const exe = () => {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    const p = root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
    checkVault(p && fs.existsSync(p), VE.unavail);
    return p;
  };
  return {
    checkAvailability: async () => void exe(),
    getOrCreateKey: async (namespace, create = true) => {
      const res = await privateProcess(exe(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_KEYSTORE_SCRIPT], JSON.stringify({ namespace, create }));
      checkVault(res.status === 0, VE.unavail);
      return decodeBase64Strict(res.output.toString("utf8").trim(), 64, 32, VE.unavail);
    },
  };
}
export function systemKeyStore(stateDir: string, dataDir?: string): ConnectionVaultKeyStore {
  if (process.platform === "darwin") return new MacConnectionKeyStore(stateDir);
  if (process.platform === "linux") return new LinuxConnectionKeyStore({ stateDir, dataDir });
  if (process.platform === "win32") return createWindowsKeyStore();
  const fail = async (): Promise<never> => vaultErr(VE.unavail);
  return { getOrCreateKey: fail, checkAvailability: fail };
}

/** Keeps a refresh callback locked as one transaction, independently of encrypted file writes. */
export function runWithLocalCredentialLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = path.join(directory, ".connection-vault.lock");
  return runSerialVaultQueue(queues, lockPath, async () => {
    let release: () => void;
    try {
      assertPrivateVaultDir(directory);
      release = await acquireVaultLockFile(lockPath, true);
    } catch (err) {
      rethrowVault(err, VE.io);
    }
    try {
      return await operation();
    } finally {
      try {
        release();
      } catch {
        vaultErr(VE.io);
      }
    }
  });
}

export const createStandbyVaultNamespace = (dataDir: string): string => sha256Ns("kulo-standby-vault-v1\0", dataDir);
export const getOrCreateClusterKek = (options: {
  dataDir: string; hubStateDir: string; keyStore?: ConnectionVaultKeyStore; create?: boolean;
}): Promise<Buffer> => readKeyFromStore(
  options.keyStore ?? systemKeyStore(path.resolve(options.hubStateDir), path.resolve(options.dataDir)),
  sha256Ns("kulo-standby-kek-v1\0", options.dataDir), options.create ?? true,
);
/** Serializes cluster sync-key check/generate/persist across processes and in-process callers. */
export function runWithClusterKeyLock<T>(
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
    if (options.namespaceOverride !== undefined) checkVault(/^[a-f0-9]{64}$/.test(options.namespaceOverride), VE.input);
    this.namespace = options.namespaceOverride ?? sha256Ns("kulo-connection-vault-v1\0", this.#stateDir);
    this.#store = options.keyStore ?? systemKeyStore(path.resolve(options.helperStateDir ?? this.#stateDir));
  }

  setOnChange = (hook: (() => void) | undefined): void => void (this.#onChange = hook);
  async #run<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await runWithLocalCredentialLock(this.#stateDir, op);
    } catch (err) {
      rethrowVault(err, VE.io);
    }
  }
  async #mutate(createIfMissing: boolean, fn: (doc: VaultDocument | undefined, key: Buffer) => Record<string, EncryptedEntry> | undefined): Promise<void> {
    let changed = false;
    await this.#run(async () => {
      const loaded = await this.#loadValidated(createIfMissing);
      const nextEntries = loaded ? fn(loaded.doc, loaded.key) : undefined;
      if (!loaded || !nextEntries) return;
      const doc: VaultDocument = { version: 1, namespace: this.namespace, entries: nextEntries, manifest: { iv: "", tag: "" } };
      doc.manifest = b64Obj(aesGcmSeal(loaded.key, this.#manifestData(doc), Buffer.alloc(0)));
      const serialized = JSON.stringify(doc);
      checkVault(Buffer.byteLength(serialized, "utf8") <= MAX_VAULT_BYTES, VE.input);
      writePrivateVaultFile(this.filePath, serialized);
      changed = true;
    });
    if (changed) this.#onChange?.();
  }
  #load(): VaultDocument | undefined {
    try {
      const stat = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
      if (!stat) return undefined;
      checkVault(stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_VAULT_BYTES);
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      checkVault(
        isVaultRecord(parsed) && parsed.version === 1 && parsed.namespace === this.namespace
          && isVaultRecord(parsed.entries) && isVaultRecord(parsed.manifest) && Object.keys(parsed.entries).length <= 10_000,
      );
      decodeB64(parsed.manifest.iv, 12);
      decodeB64(parsed.manifest.tag, 16);
      for (const [ref, entry] of Object.entries(parsed.entries)) {
        checkVault(validRef(ref) && isVaultRecord(entry));
        decodeB64(entry.iv, 12);
        decodeB64(entry.tag, 16);
        decodeB64(entry.data);
      }
      return parsed as unknown as VaultDocument;
    } catch (err) {
      rethrowVault(err, VE.corrupt);
    }
  }
  #aad = (ref: string): Buffer => Buffer.from(`kulo-connection-vault-v1\0${this.namespace}\0${ref}`, "utf8");
  #manifestData = (doc: Pick<VaultDocument, "version" | "namespace" | "entries">): Buffer =>
    Buffer.from(JSON.stringify([doc.version, doc.namespace, Object.keys(doc.entries).sort().map((ref) => [ref, doc.entries[ref]])]), "utf8");
  async #loadValidated(createIfMissing: boolean): Promise<{ doc: VaultDocument | undefined; key: Buffer } | undefined> {
    const doc = this.#load();
    if (!doc && !createIfMissing) return undefined;
    const key = (this.#key ??= await readKeyFromStore(this.#store, this.namespace, !doc));
    if (doc) aesGcmOpen(key, this.#manifestData(doc), decodeB64(doc.manifest.iv, 12), decodeB64(doc.manifest.tag, 16), Buffer.alloc(0));
    return { doc, key };
  }
  #encrypt(ref: string, fields: ConnectionSecretFields, key: Buffer): EncryptedEntry {
    const plaintext = Buffer.from(JSON.stringify(fields), "utf8");
    return withZeroed(plaintext, () => b64Obj(aesGcmSeal(key, this.#aad(ref), plaintext)) as EncryptedEntry);
  }
  #decrypt(ref: string, entry: EncryptedEntry, key: Buffer): ConnectionSecretFields {
    try {
      const pt = aesGcmOpen(key, this.#aad(ref), decodeB64(entry.iv, 12), decodeB64(entry.tag, 16), decodeB64(entry.data));
      return withZeroed(pt, () => fieldsCopy(JSON.parse(pt.toString("utf8"))));
    } catch {
      return vaultErr(VE.corrupt);
    }
  }

  async ready(): Promise<{ available: boolean; error?: string }> {
    try {
      await this.#run(async () => {
        if (!(await this.#loadValidated(false)) && this.#store.checkAvailability) await this.#store.checkAvailability();
      });
      return { available: true };
    } catch (err) {
      return { available: false, error: err instanceof ConnectionVaultError ? err.message : new ConnectionVaultError(VE.unavail).message };
    }
  }
  async get(ref: string): Promise<ConnectionSecretFields | undefined> {
    checkVault(validRef(ref), VE.input);
    return this.#run(async () => {
      const loaded = await this.#loadValidated(false);
      return loaded?.doc && ownProp(loaded.doc.entries, ref) ? this.#decrypt(ref, loaded.doc.entries[ref]!, loaded.key) : undefined;
    });
  }
  entries(): Promise<Array<{ ref: string; fields: ConnectionSecretFields }>> {
    return this.#run(async () => {
      const loaded = await this.#loadValidated(false);
      return loaded?.doc ? Object.entries(loaded.doc.entries).map(([ref, entry]) => ({ ref, fields: this.#decrypt(ref, entry, loaded.key) })) : [];
    });
  }
  refs = (): Promise<string[]> => this.entries().then((list) => list.map((e) => e.ref));
  /** Structurally validated names only. Authenticated reads still go through refs(), entries() or get(). */
  storedRefs = (): Promise<string[]> => this.#run(async () => Object.keys(this.#load()?.entries ?? {}));
  async set(ref: string, fields: ConnectionSecretFields): Promise<void> {
    checkVault(validRef(ref), VE.input);
    const safeFields = fieldsCopy(fields);
    await this.#mutate(true, (doc, key) => ({ ...(doc?.entries ?? {}), [ref]: this.#encrypt(ref, safeFields, key) }));
  }
  async replaceAllEntries(items: ReadonlyArray<{ ref: string; fields: ConnectionSecretFields }>): Promise<void> {
    checkVault(items.length <= 10_000, VE.input);
    const seen = new Set<string>();
    const validated = items.map((item) => {
      checkVault(validRef(item.ref) && !seen.has(item.ref), VE.input);
      seen.add(item.ref);
      return { ref: item.ref, fields: fieldsCopy(item.fields) };
    });
    await this.#mutate(validated.length > 0, (_doc, key) =>
      Object.fromEntries(validated.map(({ ref, fields }) => [ref, this.#encrypt(ref, fields, key)])));
  }
  async delete(ref: string): Promise<void> {
    checkVault(validRef(ref), VE.input);
    await this.#mutate(false, (doc) => {
      if (!doc || !ownProp(doc.entries, ref)) return undefined;
      delete doc.entries[ref];
      return doc.entries;
    });
  }
}
