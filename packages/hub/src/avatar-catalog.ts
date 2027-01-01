/** Pure server-side avatar catalog & built-in cat portrait resolver (zero HTTP/Hub deps). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "@kulo/protocol";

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

export interface ResolvedAvatarAsset {
  item: P.KuloAvatarCatalogItem;
  filePath: string;
  mime: string;
  rootDir: string;
}

export interface ResolvedCatAvatar {
  id: string;
  mode?: "auto";
  labelZh: string;
  labelEn: string;
  filePath?: string;
  rootDir?: string;
  mime?: string;
}

export interface AvatarCatalogResolverOptions {
  webDistDir?: string;
  stateDir: string;
  fallbackPublicDir?: string;
  fallbackCatDir?: string;
}

export interface AvatarCatalogResolver {
  resolveCatalog(): { catalog: P.KuloAvatarCatalogResponse; assets: Map<string, ResolvedAvatarAsset> };
  resolveCatAvatar(raw: string | undefined): ResolvedCatAvatar | undefined;
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
};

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

const CAT_APPEARANCE_LABELS: Readonly<Record<string, readonly [labelZh: string, labelEn: string]>> = {
  sunglasses: ["墨镜黑猫", "Sunglasses Cat"],
  programmer: ["程序员黑猫", "Programmer Cat"],
  closeup: ["怼脸黑猫", "Close-up Cat"],
  headphones: ["耳机黑猫", "Headphones Cat"],
  "hat-scarf": ["帽子围巾黑猫", "Hat and Scarf Cat"],
  beret: ["贝雷帽黑猫", "Beret Cat"],
  cap: ["鸭舌帽黑猫", "Cap Cat"],
  beanie: ["针织帽黑猫", "Beanie Cat"],
  "bucket-hat": ["渔夫帽黑猫", "Bucket Hat Cat"],
  raincoat: ["雨衣帽黑猫", "Raincoat Cat"],
  hoodie: ["连帽衫黑猫", "Hoodie Cat"],
  nightcap: ["睡帽黑猫", "Nightcap Cat"],
  thinking: ["思考黑猫", "Thinking Cat"],
  reading: ["阅读黑猫", "Reading Cat"],
  writing: ["记录黑猫", "Writing Cat"],
  idea: ["灵感黑猫", "Idea Cat"],
  wave: ["招手黑猫", "Wave Cat"],
  celebrate: ["庆祝黑猫", "Celebrate Cat"],
  waiting: ["等待黑猫", "Waiting Cat"],
  dozing: ["打盹黑猫", "Dozing Cat"],
  "sleep-curled": ["蜷团睡黑猫", "Curled Sleep Cat"],
  "sleep-side": ["枕头侧睡黑猫", "Pillow Sleep Cat"],
  "sleep-belly-up": ["仰睡黑猫", "Belly-up Sleep Cat"],
  "sleep-slumped": ["靠墙睡黑猫", "Slumped Sleep Cat"],
};

const CAT_PORTRAIT_IDS = new Set<string>(P.KULO_PICKER_CAT_IDS);
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIST_DIR = path.resolve(MODULE_DIR, "../../web/dist");
const DEFAULT_FALLBACK_ANIMALS_DIR = path.resolve(MODULE_DIR, "../../web/public/mascots/animals");
const DEFAULT_FALLBACK_CAT_DIR = path.resolve(MODULE_DIR, "../../web/public/mascots/cat");

export function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function insideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function readAvatarFileSafely(filePath: string, rootDir: string): Buffer | null {
  const realRoot = safeRealpath(rootDir);
  const realFile = safeRealpath(filePath);
  if (!realRoot || !realFile || !insideRoot(realRoot, realFile)) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === st.size ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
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

export function createAvatarCatalogResolver(options: AvatarCatalogResolverOptions): AvatarCatalogResolver {
  const webDistDir = options.webDistDir || DEFAULT_WEB_DIST_DIR;
  const fallbackPublicDir = options.fallbackPublicDir ?? DEFAULT_FALLBACK_ANIMALS_DIR;
  const fallbackCatDir = options.fallbackCatDir ?? DEFAULT_FALLBACK_CAT_DIR;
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
    const distAnimals = path.join(webDistDir, "mascots", "animals");
    if (listImageFiles(distAnimals).size > 0) return safeRealpath(distAnimals);
    if (listImageFiles(fallbackPublicDir).size > 0) return safeRealpath(fallbackPublicDir);
    return null;
  };

  const resolveCatDir = (): string | null => {
    const distCat = path.join(webDistDir, "mascots", "cat");
    if (listImageFiles(distCat).size > 0) return safeRealpath(distCat);
    if (listImageFiles(fallbackCatDir).size > 0) return safeRealpath(fallbackCatDir);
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

    const pickerCatIds = P.normalizeKuloPickerCatIds(activeManifest?.pickerCatIds);

    const legacyAliases: Record<string, string> = { ...DEFAULT_LEGACY_ALIASES };
    if (activeManifest?.legacyAliases && typeof activeManifest.legacyAliases === "object" && !Array.isArray(activeManifest.legacyAliases)) {
      for (const [k, v] of Object.entries(activeManifest.legacyAliases as Record<string, unknown>)) {
        if (P.KULO_AVATAR_PRESET_RE.test(k) && typeof v === "string" && P.KULO_AVATAR_PRESET_RE.test(v)) {
          legacyAliases[k] = v;
        }
      }
    }

    const rawDefault = typeof activeManifest?.defaultUserAvatar === "string" ? activeManifest.defaultUserAvatar : "marmot";
    const defaultUserAvatar = assets.has(rawDefault) ? rawDefault : (items[0]?.id ?? "marmot");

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
        pickerCatIds,
        legacyAliases,
        avatars: items,
      },
      assets,
    };
  };

  const resolveCatAvatar = (raw: string | undefined): ResolvedCatAvatar | undefined => {
    const trimmed = raw?.trim();
    const isAuto = !trimmed || trimmed === "auto";
    const id = isAuto ? "sunglasses" : trimmed;
    const labels = CAT_APPEARANCE_LABELS[id];
    if (!labels) return undefined;
    const [labelZh, labelEn] = labels;
    const catDir = CAT_PORTRAIT_IDS.has(id) ? resolveCatDir() : null;
    const files = catDir ? listImageFiles(catDir) : undefined;
    const portrait = files?.get(id);
    return {
      id,
      ...(isAuto ? { mode: "auto" as const } : {}),
      labelZh,
      labelEn,
      ...(portrait && catDir ? { filePath: portrait.filePath, rootDir: catDir, mime: portrait.mime } : {}),
    };
  };

  return { resolveCatalog, resolveCatAvatar };
}
