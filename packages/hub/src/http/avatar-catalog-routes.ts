/** Server-driven preset avatar catalog & immutable content-addressed asset routes. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "@kulo/protocol";
import { writeResponse, type HubHttpRouteContext } from "./context.js";
import { matchesIfNoneMatch, sendJson } from "./static-assets.js";

interface ManifestEntry {
  id?: unknown;
  style?: unknown;
  labelZh?: unknown;
  labelEn?: unknown;
  file?: unknown;
  width?: unknown;
  height?: unknown;
}

interface ManifestFile {
  defaultUserAvatar?: unknown;
  pickerCatIds?: unknown;
  legacyAliases?: unknown;
  avatars?: unknown;
}

interface CachedFileInfo {
  ino: number;
  size: number;
  mtimeMs: number;
  sha256: string;
  mime: string;
  filePath: string;
}

interface ResolvedAvatarAsset {
  item: P.KuloAvatarCatalogItem;
  filePath: string;
  mime: string;
  rootDir: string;
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
};

const DEFAULT_PICKER_CAT_IDS = [
  "sunglasses", "programmer", "headphones", "hat-scarf",
  "hoodie", "reading", "writing", "sleep-curled",
];

const DEFAULT_LEGACY_ALIASES: Readonly<Record<string, string>> = {
  "paper-shiba": "shiba",
  "paper-capybara": "capybara",
  "paper-red-panda": "red-panda",
  "paper-bunny": "bunny",
  "paper-orange-cat": "orange-cat",
  "paper-fox": "fox",
  "paper-otter": "otter",
  "paper-penguin": "penguin",
  "wc-corgi": "corgi",
  "wc-calico": "orange-cat",
  "wc-bear": "panda",
  "wc-hamster": "hamster",
  "wc-deer": "alpaca",
  "wc-owl": "owl",
  "wc-koala": "koala",
  "wc-seal": "seal",
  "clay-panda": "panda",
  "clay-shiba": "shiba",
  "clay-capybara": "capybara",
  "clay-bunny": "bunny",
  "clay-cat": "orange-cat",
  "clay-hedgehog": "hedgehog",
  "clay-duck": "duck",
  "clay-frog": "frog",
};

const ASSET_ROUTE_RE = /^\/api\/avatars\/assets\/([a-z0-9][a-z0-9-]{0,39})(?:\/([a-f0-9]{6,64}))?$/;
const SEC_HEADERS: http.OutgoingHttpHeaders = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function humanizeId(id: string): string {
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function parseManifest(dir: string): ManifestFile | null {
  const manifestPath = path.join(dir, "manifest.json");
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ManifestFile) : null;
  } catch {
    return null;
  }
}

function listImageFiles(dir: string): Map<string, { fileName: string; filePath: string; mime: string }> {
  const found = new Map<string, { fileName: string; filePath: string; mime: string }>();
  const realRoot = safeRealpath(dir);
  if (!realRoot) return found;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return found;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime) continue;
    const base = entry.name.slice(0, -ext.length).toLowerCase();
    if (!P.KULO_AVATAR_PRESET_RE.test(base)) continue;
    const candidate = safeRealpath(path.join(realRoot, entry.name));
    if (!candidate || !insideRoot(realRoot, candidate)) continue;
    if (!found.has(base)) found.set(base, { fileName: entry.name, filePath: candidate, mime });
  }
  return found;
}

export interface AvatarCatalogRoutesOptions {
  webDistDir: string;
  stateDir: string;
  fallbackPublicDir?: string;
}

export interface AvatarCatalogRoutes {
  resolveCatalog(): { catalog: P.KuloAvatarCatalogResponse; assets: Map<string, ResolvedAvatarAsset> };
  handleAssetRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean>;
  handleCatalogRoute(ctx: HubHttpRouteContext): Promise<boolean>;
}

export function createAvatarCatalogRoutes(options: AvatarCatalogRoutesOptions): AvatarCatalogRoutes {
  const fallbackPublicDir = options.fallbackPublicDir
    ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web/public/mascots/animals");
  const fileCache = new Map<string, CachedFileInfo>();

  const readFileInfo = (filePath: string, mime: string): CachedFileInfo | null => {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;
    const cached = fileCache.get(filePath);
    if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached;
    }
    try {
      const raw = fs.readFileSync(filePath);
      const info: CachedFileInfo = {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        sha256: createHash("sha256").update(raw).digest("hex"),
        mime,
        filePath,
      };
      if (fileCache.size >= 256) fileCache.delete(fileCache.keys().next().value!);
      fileCache.set(filePath, info);
      return info;
    } catch {
      return null;
    }
  };

  const resolveBaseDir = (): string | null => {
    const distAnimals = path.join(options.webDistDir, "mascots", "animals");
    if (listImageFiles(distAnimals).size > 0) return safeRealpath(distAnimals);
    if (listImageFiles(fallbackPublicDir).size > 0) return safeRealpath(fallbackPublicDir);
    return null;
  };

  const resolveCatalog = (): { catalog: P.KuloAvatarCatalogResponse; assets: Map<string, ResolvedAvatarAsset> } => {
    const baseDir = resolveBaseDir();
    const overrideDir = safeRealpath(path.join(options.stateDir, "avatars"));
    const baseFiles = baseDir ? listImageFiles(baseDir) : new Map<string, { fileName: string; filePath: string; mime: string }>();
    const overrideFiles = overrideDir ? listImageFiles(overrideDir) : new Map<string, { fileName: string; filePath: string; mime: string }>();

    // Merge live files: runtime <stateDir>/avatars overrides built-in files by id.
    const mergedFiles = new Map<string, { fileName: string; filePath: string; mime: string; rootDir: string }>();
    if (baseDir) {
      for (const [id, entry] of baseFiles) mergedFiles.set(id, { ...entry, rootDir: baseDir });
    }
    if (overrideDir) {
      for (const [id, entry] of overrideFiles) mergedFiles.set(id, { ...entry, rootDir: overrideDir });
    }

    const baseManifest = baseDir ? parseManifest(baseDir) : null;
    const overrideManifest = overrideDir ? parseManifest(overrideDir) : null;
    const activeManifest = overrideManifest ?? baseManifest;

    const rawEntries = Array.isArray(activeManifest?.avatars)
      ? (activeManifest.avatars as ManifestEntry[])
      : Array.isArray(baseManifest?.avatars)
        ? (baseManifest.avatars as ManifestEntry[])
        : [];

    const assets = new Map<string, ResolvedAvatarAsset>();
    const items: P.KuloAvatarCatalogItem[] = [];
    const seen = new Set<string>();

    const appendItem = (id: string, meta?: ManifestEntry) => {
      if (seen.has(id)) return;
      const disk = mergedFiles.get(id);
      if (!disk) return;
      const info = readFileInfo(disk.filePath, disk.mime);
      if (!info) return;
      seen.add(id);
      const fallbackLabel = humanizeId(id);
      const labelEn = typeof meta?.labelEn === "string" && meta.labelEn.trim() ? meta.labelEn.trim() : fallbackLabel;
      const labelZh = typeof meta?.labelZh === "string" && meta.labelZh.trim() ? meta.labelZh.trim() : labelEn;
      const style = typeof meta?.style === "string" && meta.style.trim() ? meta.style.trim() : "animal";
      const width = typeof meta?.width === "number" && Number.isFinite(meta.width) && meta.width > 0 ? Math.round(meta.width) : undefined;
      const height = typeof meta?.height === "number" && Number.isFinite(meta.height) && meta.height > 0 ? Math.round(meta.height) : undefined;
      const hashTag = info.sha256.slice(0, 12);
      const item: P.KuloAvatarCatalogItem = {
        id,
        style,
        labelZh,
        labelEn,
        url: `/api/avatars/assets/${id}/${hashTag}`,
        sha256: info.sha256,
        bytes: info.size,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      };
      items.push(item);
      assets.set(id, { item, filePath: info.filePath, mime: info.mime, rootDir: disk.rootDir });
    };

    // 1. Preserve manifest order for files currently present on disk
    for (const entry of rawEntries) {
      if (typeof entry?.id === "string" && P.KULO_AVATAR_PRESET_RE.test(entry.id)) {
        appendItem(entry.id, entry);
      }
    }
    // 2. Auto-discover any extra image files dropped into the directory without editing manifest.json
    for (const id of mergedFiles.keys()) {
      appendItem(id);
    }

    const pickerCatIds = Array.isArray(activeManifest?.pickerCatIds)
      ? activeManifest.pickerCatIds.filter((v): v is string => typeof v === "string" && P.KULO_AVATAR_PRESET_RE.test(v))
      : DEFAULT_PICKER_CAT_IDS;

    const legacyAliases: Record<string, string> = { ...DEFAULT_LEGACY_ALIASES };
    if (activeManifest?.legacyAliases && typeof activeManifest.legacyAliases === "object" && !Array.isArray(activeManifest.legacyAliases)) {
      for (const [k, v] of Object.entries(activeManifest.legacyAliases as Record<string, unknown>)) {
        if (P.KULO_AVATAR_PRESET_RE.test(k) && typeof v === "string" && P.KULO_AVATAR_PRESET_RE.test(v)) {
          legacyAliases[k] = v;
        }
      }
    }

    const rawDefault = typeof activeManifest?.defaultUserAvatar === "string" ? activeManifest.defaultUserAvatar : "shiba";
    const defaultUserAvatar = assets.has(rawDefault) ? rawDefault : (items[0]?.id ?? "shiba");

    const digestInput = JSON.stringify({
      defaultUserAvatar,
      pickerCatIds,
      legacyAliases,
      avatars: items.map((a) => [a.id, a.style, a.labelZh, a.labelEn, a.sha256]),
    });
    const version = createHash("sha256").update(digestInput).digest("hex").slice(0, 16);

    return {
      catalog: {
        version,
        defaultUserAvatar,
        pickerCatIds: pickerCatIds.length > 0 ? pickerCatIds : DEFAULT_PICKER_CAT_IDS,
        legacyAliases,
        avatars: items,
      },
      assets,
    };
  };

  const handleAssetRoute = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> => {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const match = ASSET_ROUTE_RE.exec(pathname);
    if (!match) return false;
    const id = match[1]!;
    const requestedHash = match[2];
    const { assets } = resolveCatalog();
    const asset = assets.get(id);
    if (!asset) {
      sendJson(res, 404, { error: "Avatar asset not found" });
      return true;
    }
    const realFile = safeRealpath(asset.filePath);
    if (!realFile || !insideRoot(asset.rootDir, realFile)) {
      sendJson(res, 404, { error: "Avatar asset not found" });
      return true;
    }
    const etag = `"${asset.item.sha256}"`;
    const immutable = Boolean(requestedHash && asset.item.sha256.startsWith(requestedHash));
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate";
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      writeResponse(res, 304, { ...SEC_HEADERS, etag, "cache-control": cacheControl });
      return true;
    }
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const st = await handle.stat();
      if (!st.isFile() || st.size <= 0) {
        sendJson(res, 404, { error: "Avatar asset not found" });
        return true;
      }
      const bytes = req.method === "HEAD" ? undefined : await handle.readFile();
      writeResponse(
        res,
        200,
        {
          ...SEC_HEADERS,
          "content-type": asset.mime,
          "content-length": st.size,
          etag,
          "cache-control": cacheControl,
        },
        bytes,
      );
    } catch {
      sendJson(res, 404, { error: "Avatar asset not found" });
    } finally {
      await handle?.close().catch(() => undefined);
    }
    return true;
  };

  const handleCatalogRoute = async (ctx: HubHttpRouteContext): Promise<boolean> => {
    if (ctx.req.method !== "GET" || ctx.pathname !== "/api/avatars/catalog") return false;
    const { catalog } = resolveCatalog();
    const etag = `"avatar-cat-${catalog.version}"`;
    if (matchesIfNoneMatch(ctx.req.headers["if-none-match"], etag)) {
      writeResponse(ctx.res, 304, { ...SEC_HEADERS, etag, "cache-control": "private, no-cache" });
      return true;
    }
    sendJson(ctx.res, 200, catalog, { etag, "cache-control": "private, no-cache" });
    return true;
  };

  return { resolveCatalog, handleAssetRoute, handleCatalogRoute };
}
