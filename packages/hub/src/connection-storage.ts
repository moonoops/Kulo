import fs from "node:fs";
import { join } from "node:path";
import { DEVICE_CONNECTIONS_FILE } from "@kulo/env";
import { isPlainRecord } from "./capability-helpers.js";
import {
  allowedSecretKeyFor, identifier, MAX_CONNECTION_RECORDS, normalizeFields,
  type ConnectionDocument, type StoredConnection,
} from "./connection-fields.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { restoreDeviceRecord } from "./device-connection-record.js";

const legacyFile = "connections.json";
type Bindings = { version: 2; records: Record<string, StoredConnection> };

function check(ok: unknown, message = "连接记录格式无效。"): asserts ok {
  if (!ok) throw new KuloHttpError(500, "connection_storage_corrupt", message);
}

function regular(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  check(!stat || stat.isFile(), "连接记录路径无效。");
}

function read<T>(stateDir: string, name: string, fallback: T): T {
  const file = join(stateDir, name);
  regular(file);
  try {
    const value = readJsonFile<T>(file, { noFollow: true, fallback });
    check(isPlainRecord(value));
    return value;
  } catch {
    throw new KuloHttpError(500, "connection_storage_corrupt", "连接记录损坏，请恢复有效的本地记录。");
  }
}

export function loadConnectionsDocument(stateDir: string): ConnectionDocument {
  const doc = read<ConnectionDocument>(stateDir, legacyFile, { version: 1, connections: {}, inputs: {}, imports: {}, requests: {} });
  const devices = read<Bindings>(stateDir, DEVICE_CONNECTIONS_FILE, { version: 2, records: {} });
  check(doc.version === 1 && isPlainRecord(doc.connections) && isPlainRecord(doc.inputs) && isPlainRecord(doc.imports));
  check(devices.version === 2 && isPlainRecord(devices.records));
  check(Object.keys(doc.connections).length + Object.keys(devices.records).length <= MAX_CONNECTION_RECORDS);
  for (const [id, r] of Object.entries(doc.connections)) {
    check(r && r.kind !== "connector" && identifier(id) === r.id && Number.isSafeInteger(r.revision) && r.revision >= 1 &&
      (!r.credentialRef || r.credentialRef === "connection:" + id) &&
      (r.accountFingerprint === undefined || (typeof r.accountFingerprint === "string" && /^[a-f0-9]{64}$/.test(r.accountFingerprint))) &&
      Array.isArray(r.secretFields) && r.secretFields.length <= 32 && new Set(r.secretFields).size === r.secretFields.length &&
      !r.secretFields.some((k) => !allowedSecretKeyFor(r.kind, k, r.mcpTransport, r.mcpAuthMode)));
    if (r.kind === "custom" && (r as { category?: string }).category === "information") r.category = "credential";
    delete (r as { canReadInformation?: unknown }).canReadInformation;
    normalizeFields(r, stateDir, { allowPrivateHttp: true });
  }
  for (const [id, inp] of Object.entries(doc.inputs)) {
    if ((inp as { category?: string })?.category === "information") delete doc.inputs[id];
  }
  for (const [id, r] of Object.entries(devices.records)) {
    check(r?.kind === "connector" && identifier(id) === r.id && !Object.hasOwn(doc.connections, id) &&
      Number.isSafeInteger(r.revision) && r.revision >= 1 && Array.isArray(r.secretFields));
    doc.connections[id] = restoreDeviceRecord(r);
  }
  return { version: 1, connections: doc.connections, inputs: doc.inputs, imports: doc.imports, requests: doc.requests ?? {} };
}

// Old Hubs reconstruct the v1 document on every write and drop unknown fields.
// A mutation updates one store only. Device records never own Vault entries,
// setup inputs or import receipts. Pending grants are revoked before removal.
export function persistConnectionsDocument(stateDir: string, doc: ConnectionDocument, deviceOnly: boolean) {
  const file = join(stateDir, deviceOnly ? DEVICE_CONNECTIONS_FILE : legacyFile);
  regular(file);
  const records = Object.fromEntries(Object.entries(doc.connections).filter(([, r]) => (r.kind === "connector") === deviceOnly));
  if (deviceOnly && !Object.keys(records).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  const data = deviceOnly ? { version: 2, records } satisfies Bindings : { ...doc, connections: records };
  writeJsonFileAtomic(file, data, { mode: 0o600, pretty: true, fsync: deviceOnly });
}
