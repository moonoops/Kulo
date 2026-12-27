import { getAuthTokenFromUrl, KuloApiError } from "../../kulo-api-rest";
import { translate as t } from "../../kulo-i18n";

export type DataStatus = { saved: boolean; version: string; canRestore: boolean; restored?: string };
type SaveKind = "key" | "backup";
type FilePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

const unavailable = () => t("操作未完成，请检查文件和访问权限后重试。", "Could not complete the operation. Check the files and permissions.");
export function transferError(err: unknown) {
  return err instanceof KuloApiError ? err.message : unavailable();
}
async function request(path: string, body?: Blob | object, signal?: AbortSignal) {
  const token = getAuthTokenFromUrl();
  const binary = body instanceof Blob;
  const headers = new Headers();
  if (token) headers.set("Authorization", "Bearer " + token);
  if (body) headers.set("Content-Type", binary ? "application/octet-stream" : "application/json");
  const response = await fetch("/api/data/" + path, {
    method: body ? "POST" : "GET", headers, signal, cache: "no-store", redirect: "error",
    body: binary ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => undefined);
    throw new KuloApiError(response.status, error?.error ?? unavailable(), error?.code);
  }
  return response;
}
export async function dataStatus(signal?: AbortSignal): Promise<DataStatus> {
  const result = await (await request("status", undefined, signal)).json();
  if (!result?.version || typeof result.saved !== "boolean") throw new Error("No status");
  return result;
}

export const cancelKey = () => request("key/cancel", {});
export async function confirmKey(file: File) {
  if (file.size !== 56) throw new KuloApiError(400, t("请选择刚刚保存的密钥文件。", "Choose the key you just saved."));
  await request("key/confirm", file);
}
export async function verifyFiles(backup: File, key: File): Promise<string> {
  if (!backup.size || key.size !== 56) throw new KuloApiError(400, t("文件格式或大小不正确，请重新选择。", "Invalid file size or format. Choose the files again."));
  const result = await request("restore/verify", new Blob([key, backup], { type: "application/octet-stream" }));
  const { ticket } = await result.json();
  if (!ticket) throw new Error("Missing receipt");
  return ticket;
}
export const cancelRestore = (ticket: string) => request("restore/cancel", { ticket });

export async function restoreData(ticket: string) {
  await request("restore/commit", { ticket, overwrite: true });
  // The 202 response acknowledges the request only. A fresh Hub must prove it
  // opened this particular snapshot before reloading the client.
  const deadline = Date.now() + 90_000;
  let sawRestart = false;
  let stalePolls = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 600));
    try {
      const status = await dataStatus(AbortSignal.timeout(5_000));
      if (status.restored === ticket) return;
      if (sawRestart || ++stalePolls >= 5) {
        throw new KuloApiError(409,
          t("恢复未完成，已保留原有数据。", "Restore failed. Your previous data was kept."));
      }
    } catch (err) {
      if (err instanceof KuloApiError && err.status === 409) throw err;
      sawRestart = true;
      // The supervisor is restarting. Retry only this idempotent receipt check.
    }
  }
  throw new KuloApiError(503, t("暂时无法确认恢复结果，请重新连接 Kulo。", "Could not verify the restore. Reconnect to Kulo."));
}

function browserDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function saveProtectedData(kind: SaveKind, status: DataStatus) {
  const isKey = kind === "key";
  const desktop = window.kuloDesktop;
  if (desktop?.saveProtectedData) {
    try {
      return await desktop.saveProtectedData(kind, status.version, isKey && status.saved);
    } catch (err) {
      // The desktop save handler translates filesystem errors into user-facing messages.
      throw new KuloApiError(500, err instanceof Error ? err.message : unavailable());
    }
  }
  const extension = isKey ? ".kulokey" : ".kulobackup";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const name = "Kulo-" + stamp + extension;
  const picker = (window as Window & { showSaveFilePicker?: FilePicker }).showSaveFilePicker;
  const handle = picker && await picker.call(window, {
    suggestedName: name,
    types: [{ description: isKey ? "Kulo Key" : "Kulo Backup", accept: { "application/octet-stream": [extension] } }],
  });
  if (handle && (await handle.getFile()).size > 0) {
    throw new KuloApiError(409, t("请选择新文件，避免覆盖已有的备份或密钥。", "Choose a new file to keep existing backups and keys."));
  }
  const response = isKey
    ? await request("key/start", { rotate: status.saved, version: status.version })
    : await request("backup", { version: status.version });
  try {
    if (!response.body || response.headers.get("content-type") !== "application/octet-stream") throw new Error("Invalid transfer");
    if (!handle) {
      browserDownload(await response.blob(), name);
      return isKey ? "verify" : "downloading";
    }
    const dest = await handle.createWritable();
    await response.body.pipeTo(dest);
    const exported = await handle.getFile();
    const rawLength = response.headers.get("content-length");
    const expectedLength = rawLength !== null && rawLength.trim() !== "" ? Number(rawLength) : null;
    if ((expectedLength !== null && (!Number.isFinite(expectedLength) || exported.size !== expectedLength)) || !exported.size) {
      throw new Error("Incomplete transfer");
    }
    if (isKey) await confirmKey(exported);
    return "saved";
  } catch (error) {
    if (isKey) await cancelKey();
    throw error;
  }
}
