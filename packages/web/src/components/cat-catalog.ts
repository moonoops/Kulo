import { useSyncExternalStore } from "react";
import {
  KULO_AVATAR_PRESET_RE, KULO_PICKER_CAT_IDS, normalizeKuloPickerCatIds,
  type KuloAvatarCatalogItem, type KuloAvatarCatalogResponse,
} from "@kulo/protocol";
import { kuloRest } from "../kulo-api";

const RAW_APPEARANCES = [
  ["sunglasses", "墨镜", "Sunglasses"], ["programmer", "程序员", "Programmer"],
  ["closeup", "怼脸", "Close-up"], ["headphones", "耳机", "Headphones"],
  ["hat-scarf", "帽子围巾", "Hat and scarf"], ["beret", "贝雷帽", "Beret"],
  ["cap", "鸭舌帽", "Cap"], ["beanie", "针织帽", "Beanie"],
  ["bucket-hat", "渔夫帽", "Bucket hat"], ["raincoat", "雨衣帽", "Raincoat"],
  ["hoodie", "连帽衫", "Hoodie"], ["nightcap", "睡帽", "Nightcap"],
  ["thinking", "思考", "Thinking"], ["reading", "阅读", "Reading"],
  ["writing", "记录", "Writing"], ["idea", "灵感", "Idea"],
  ["wave", "招手", "Wave"], ["celebrate", "完成", "Completed"],
  ["waiting", "等待", "Waiting"], ["dozing", "打盹", "Dozing"],
  ["sleep-curled", "蜷团睡", "Curled sleep"], ["sleep-side", "枕头侧睡", "Pillow sleep"],
  ["sleep-belly-up", "仰睡", "Belly-up sleep"], ["sleep-slumped", "靠墙睡", "Slumped sleep"],
] as const;

export const PICKER_CAT_APPEARANCE_IDS = KULO_PICKER_CAT_IDS;

export type AnimalAvatarStyleId = "animal" | "character" | (string & {});

const RAW_BUILTIN_AVATARS = [
  ["marmot", "animal", "土拨鼠", "Marmot"],
  ["capybara", "animal", "卡皮巴拉", "Capybara"],
  ["alpaca", "animal", "羊驼", "Alpaca"],
  ["corgi", "animal", "柯基", "Corgi"],
  ["raccoon", "animal", "小浣熊", "Raccoon"],
  ["panda", "animal", "熊猫", "Panda"],
  ["duck", "animal", "柯尔鸭", "Call Duck"],
  ["shiba", "animal", "柴犬", "Shiba Inu"],
  ["orca", "animal", "虎鲸", "Orca"],
  ["red-panda", "animal", "小熊猫", "Red Panda"],
  ["owl", "animal", "猫头鹰", "Owl"],
  ["penguin", "animal", "企鹅", "Penguin"],
  ["koala", "animal", "考拉", "Koala"],
  ["otter", "animal", "海獭", "Sea Otter"],
  ["dino", "animal", "小恐龙", "Tiny Dino"],
  ["fox", "animal", "小狐狸", "Little Fox"],
  ["seal", "animal", "海豹", "Baby Seal"],
  ["bunny", "animal", "垂耳兔", "Lop Bunny"],
  ["hedgehog", "animal", "小刺猬", "Hedgehog"],
  ["orange-cat", "animal", "橘猫", "Orange Tabby"],
  ["sloth", "animal", "树懒", "Sloth"],
  ["hamster", "animal", "小仓鼠", "Hamster"],
  ["shark", "animal", "小鲨鱼", "Baby Shark"],
  ["frog", "animal", "大眼蛙", "Frog"],
  ["grok-bot", "character", "胶囊机", "Capsule Bot"],
  ["cool-persona", "character", "墨镜客", "Cool Persona"],
  ["retro-crt", "character", "终端机", "Retro CRT"],
  ["retro-rocket", "character", "小火箭", "Retro Rocket"],
  ["muse-beat", "character", "耳机客", "Beat Persona"],
  ["gameboy-bot", "character", "复古掌机", "GameBoy Bot"],
  ["cyber-visor", "character", "护目镜", "Cyber Visor"],
  ["vinyl-muse", "character", "黑胶潮音", "Vinyl Muse"],
  ["ink-ghost", "character", "小幽灵", "Ink Ghost"],
  ["crescent-moon", "character", "弯月精灵", "Moon Sprite"],
  ["mini-astro", "character", "宇航员", "Mini Astro"],
  ["spark-cloud", "character", "闪电云", "Spark Cloud"],
  ["mini-alien", "character", "外星人", "Mini Alien"],
  ["coffee-bot", "character", "咖啡杯", "Coffee Bot"],
  ["flame-spark", "character", "小火苗", "Flame Spirit"],
  ["solar-spark", "character", "星芒", "Solar Spark"],
  ["agent-dots", "character", "OpenAI Dots", "OpenAI Dots"],
  ["agent-muse", "character", "Meta Muse", "Meta Muse"],
  ["agent-grok", "character", "Grok Bot", "Grok Bot"],
  ["agent-gemini", "character", "Gemini Agent", "Gemini Agent"],
] as const;

export const LEGACY_AVATAR_ALIASES: Readonly<Record<string, BuiltinAnimalAvatarId>> = {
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

const UPLOADED_AVATAR_URL_RE = /^\/api\/uploads\/(att_[a-z0-9_]{6,48})$/;
const SERVER_AVATAR_ASSET_RE = /^\/api\/avatars\/assets\/[a-z0-9][a-z0-9-]{0,39}(?:\/[a-f0-9]{6,64})?$/;

export type CatAppearanceId = typeof RAW_APPEARANCES[number][0];
export type BuiltinAnimalAvatarId = typeof RAW_BUILTIN_AVATARS[number][0];
export type AnimalAvatarId = BuiltinAnimalAvatarId | (string & {});
export type CustomAvatarUrl = `/api/uploads/${string}`;
export type CatAppearance = "auto" | CatAppearanceId | AnimalAvatarId | CustomAvatarUrl;

export interface AnimalAvatarSpec {
  readonly id: AnimalAvatarId;
  readonly style: AnimalAvatarStyleId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly src: string;
  readonly fallbackSrc?: string;
  readonly sha256?: string;
}

export const CAT_APPEARANCES = RAW_APPEARANCES.map(([id, labelZh, labelEn], i) => ({
  id, labelZh, labelEn, sheet: Math.floor(i / 4), row: i % 4,
  portraitSrc: id === "sunglasses" ? "/mascots/cat/sunglasses.webp?v=33b3b848e0"
    : PICKER_CAT_APPEARANCE_IDS.some((preset) => preset === id) ? `/mascots/cat/${id}.webp` : undefined,
}));
const CAT_BY_ID = new Map<string, (typeof CAT_APPEARANCES)[number]>(CAT_APPEARANCES.map((c) => [c.id, c]));
export const PICKER_CAT_APPEARANCES = PICKER_CAT_APPEARANCE_IDS.map((id) => CAT_BY_ID.get(id)!);
export const CAT_SHEET_GRID = 4;
export const CAT_SHEET_URLS = Array.from({ length: 6 }, (_, i) => `/mascots/cat/actions-${i}.webp`);
export const CAT_NATIVE_FRAME_SIZE = 314;
export type CatCrop = readonly [x: number, y: number, size: number];
const fullFrame: CatCrop = [0, 0, CAT_NATIVE_FRAME_SIZE];

export const ANIMAL_AVATARS: readonly AnimalAvatarSpec[] = RAW_BUILTIN_AVATARS.map(([id, style, labelZh, labelEn]) => ({
  id,
  style,
  labelZh,
  labelEn,
  src: `/mascots/animals/${id}.webp`,
  fallbackSrc: `/mascots/animals/${id}.webp`,
}));

const BUILTIN_BY_ID = new Map<string, AnimalAvatarSpec>(ANIMAL_AVATARS.map((a) => [a.id, a]));

const portraitCrops: Partial<Record<CatAppearanceId, CatCrop>> = {
  sunglasses: [10, 0, 297], programmer: [5, 1, 309],
  closeup: [7, -1, 298], headphones: [10, -1, 298],
  "hat-scarf": [18, 20, 276], beret: [15, 14, 281],
  cap: [19, 19, 276], beanie: [17, 18, 277],
  "bucket-hat": [20, -2, 293], raincoat: [22, 8, 285],
  hoodie: [26, 13, 279], nightcap: [25, -7, 286],
  thinking: [14, 15, 289], reading: [12, 10, 294],
  writing: [14, 16, 289], idea: [14, 11, 292],
  wave: [20, 21, 276], celebrate: [19, 15, 282],
  waiting: [18, 13, 284], dozing: [14, 2, 289],
};

export interface AvatarCatalogSnapshot {
  readonly source: "builtin" | "server";
  readonly version: string;
  readonly etag?: string;
  readonly defaultUserAvatar: string;
  readonly pickerCats: readonly (typeof CAT_APPEARANCES)[number][];
  readonly avatars: readonly AnimalAvatarSpec[];
  readonly legacyAliases: Readonly<Record<string, string>>;
  readonly byId: ReadonlyMap<string, AnimalAvatarSpec>;
}

const BUILTIN_SNAPSHOT: AvatarCatalogSnapshot = {
  source: "builtin",
  version: "builtin-v2",
  defaultUserAvatar: "marmot",
  pickerCats: PICKER_CAT_APPEARANCES,
  avatars: ANIMAL_AVATARS,
  legacyAliases: LEGACY_AVATAR_ALIASES,
  byId: BUILTIN_BY_ID,
};

export const AVATAR_CATALOG_STORAGE_KEY = "kulo:avatar-catalog:v2";
const SYNC_MIN_INTERVAL_MS = 15_000;

interface StoredServerCatalog {
  etag?: string;
  catalog: KuloAvatarCatalogResponse;
}

const catalogListeners = new Set<() => void>();
let activeCatalog: AvatarCatalogSnapshot | undefined;
let inflightSync: Promise<AvatarCatalogSnapshot> | undefined;
let lastSyncAttemptAt = 0;
const prewarmedUrls = new Set<string>();

function sanitizeServerItem(raw: KuloAvatarCatalogItem): AnimalAvatarSpec | null {
  if (!raw || typeof raw.id !== "string" || !KULO_AVATAR_PRESET_RE.test(raw.id)) return null;
  if (typeof raw.url !== "string" || !SERVER_AVATAR_ASSET_RE.test(raw.url)) return null;
  const builtin = BUILTIN_BY_ID.get(raw.id);
  const labelEn = typeof raw.labelEn === "string" && raw.labelEn.trim() ? raw.labelEn.trim() : (builtin?.labelEn ?? raw.id);
  const labelZh = typeof raw.labelZh === "string" && raw.labelZh.trim() ? raw.labelZh.trim() : (builtin?.labelZh ?? labelEn);
  const style = typeof raw.style === "string" && raw.style.trim() ? raw.style.trim() : (builtin?.style ?? "animal");
  return {
    id: raw.id,
    style,
    labelZh,
    labelEn,
    src: raw.url,
    fallbackSrc: builtin?.src,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : undefined,
  };
}

function buildSnapshotFromServer(catalog: KuloAvatarCatalogResponse, etag?: string): AvatarCatalogSnapshot | null {
  if (!catalog || typeof catalog !== "object" || !Array.isArray(catalog.avatars)) return null;
  const avatars: AnimalAvatarSpec[] = [];
  const byId = new Map<string, AnimalAvatarSpec>();
  for (const item of catalog.avatars) {
    const spec = sanitizeServerItem(item);
    if (!spec || byId.has(spec.id)) continue;
    avatars.push(spec);
    byId.set(spec.id, spec);
  }
  if (!avatars.length) return null;
  const pickerCats = normalizeKuloPickerCatIds(catalog.pickerCatIds).map((id) => CAT_BY_ID.get(id)!);
  const legacyAliases: Record<string, string> = { ...LEGACY_AVATAR_ALIASES };
  if (catalog.legacyAliases && typeof catalog.legacyAliases === "object") {
    for (const [k, v] of Object.entries(catalog.legacyAliases)) {
      if (KULO_AVATAR_PRESET_RE.test(k) && typeof v === "string" && KULO_AVATAR_PRESET_RE.test(v)) {
        legacyAliases[k] = v;
      }
    }
  }
  const defaultUserAvatar = typeof catalog.defaultUserAvatar === "string" && byId.has(catalog.defaultUserAvatar)
    ? catalog.defaultUserAvatar
    : (byId.has("marmot") ? "marmot" : avatars[0]!.id);
  return {
    source: "server",
    version: typeof catalog.version === "string" && catalog.version ? catalog.version : "server",
    etag,
    defaultUserAvatar,
    pickerCats,
    avatars,
    legacyAliases,
    byId,
  };
}

function readCachedCatalog(): AvatarCatalogSnapshot {
  if (typeof localStorage === "undefined") return BUILTIN_SNAPSHOT;
  try {
    const raw = localStorage.getItem(AVATAR_CATALOG_STORAGE_KEY);
    if (!raw) return BUILTIN_SNAPSHOT;
    const parsed = JSON.parse(raw) as StoredServerCatalog;
    return buildSnapshotFromServer(parsed.catalog, parsed.etag) ?? BUILTIN_SNAPSHOT;
  } catch {
    return BUILTIN_SNAPSHOT;
  }
}

function prewarmCatalogImages(avatars: readonly AnimalAvatarSpec[]): void {
  if (typeof window === "undefined" || typeof Image === "undefined") return;
  const queue = avatars.map((a) => a.src).filter((url) => url.startsWith("/api/avatars/assets/") && !prewarmedUrls.has(url));
  if (!queue.length) return;
  let index = 0;
  const next = () => {
    if (index >= queue.length) return;
    const url = queue[index++]!;
    prewarmedUrls.add(url);
    const img = new Image();
    img.decoding = "async";
    img.onload = next;
    img.onerror = next;
    img.src = url;
  };
  for (let w = 0; w < Math.min(4, queue.length); w++) next();
}

function emitCatalog(next: AvatarCatalogSnapshot): void {
  activeCatalog = next;
  catalogListeners.forEach((fn) => fn());
}

export function getAvatarCatalogSnapshot(): AvatarCatalogSnapshot {
  return (activeCatalog ??= readCachedCatalog());
}

export function subscribeAvatarCatalog(fn: () => void): () => void {
  catalogListeners.add(fn);
  return () => {
    catalogListeners.delete(fn);
  };
}

export const useAvatarCatalog = (): AvatarCatalogSnapshot =>
  useSyncExternalStore(subscribeAvatarCatalog, getAvatarCatalogSnapshot, getAvatarCatalogSnapshot);

export function applyServerAvatarCatalog(catalog: KuloAvatarCatalogResponse, etag?: string): AvatarCatalogSnapshot {
  const next = buildSnapshotFromServer(catalog, etag);
  if (!next) return getAvatarCatalogSnapshot();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(AVATAR_CATALOG_STORAGE_KEY, JSON.stringify({ etag, catalog } satisfies StoredServerCatalog));
    }
  } catch {
    // Ignore storage quota errors; in-memory catalog still updates.
  }
  emitCatalog(next);
  prewarmCatalogImages(next.avatars);
  return next;
}

export async function syncAvatarCatalogFromHub(opts: { force?: boolean } = {}): Promise<AvatarCatalogSnapshot> {
  const cur = getAvatarCatalogSnapshot();
  const now = Date.now();
  if (!opts.force && now - lastSyncAttemptAt < SYNC_MIN_INTERVAL_MS) return cur;
  if (inflightSync) return inflightSync;
  lastSyncAttemptAt = now;
  const req = kuloRest.getAvatarCatalog(opts.force ? undefined : cur.etag)
    .then((res) => {
      if (res.notModified || !res.catalog) {
        if (cur.source === "server") prewarmCatalogImages(cur.avatars);
        return cur;
      }
      return applyServerAvatarCatalog(res.catalog, res.etag);
    })
    .catch(() => cur)
    .finally(() => {
      if (inflightSync === req) inflightSync = undefined;
    });
  inflightSync = req;
  return req;
}

export function resetAvatarCatalogForTests(): void {
  activeCatalog = undefined;
  inflightSync = undefined;
  lastSyncAttemptAt = 0;
  prewarmedUrls.clear();
  emitCatalog(BUILTIN_SNAPSHOT);
}

export const getCatAppearanceCrop = (id: CatAppearanceId): CatCrop => portraitCrops[id] ?? fullFrame;
export const isCatSpriteAppearance = (value: unknown): value is CatAppearanceId =>
  typeof value === "string" && CAT_BY_ID.has(value);
export const resolveCanonicalAvatarId = (value: string): string => {
  const snap = getAvatarCatalogSnapshot();
  if (snap.byId.has(value)) return value;
  const alias = snap.legacyAliases[value] ?? LEGACY_AVATAR_ALIASES[value];
  if (alias) return alias;
  return value;
};
export const getAnimalAvatar = (value: unknown): AnimalAvatarSpec | undefined => {
  if (typeof value !== "string") return undefined;
  const snap = getAvatarCatalogSnapshot();
  const direct = snap.byId.get(value);
  if (direct) return direct;
  const alias = snap.legacyAliases[value] ?? LEGACY_AVATAR_ALIASES[value];
  if (alias) return snap.byId.get(alias) ?? BUILTIN_BY_ID.get(alias);
  return BUILTIN_BY_ID.get(value);
};
export const isAnimalAvatarId = (value: unknown): value is AnimalAvatarId =>
  getAnimalAvatar(value) !== undefined;
export const isCustomAvatarUrl = (value: unknown): value is CustomAvatarUrl =>
  typeof value === "string" && UPLOADED_AVATAR_URL_RE.test(value);
export const isCatAppearance = (value: unknown): value is CatAppearance =>
  value === "auto" || isCatSpriteAppearance(value) || isAnimalAvatarId(value) || isCustomAvatarUrl(value);
export const getCatAppearance = (id: CatAppearanceId) => CAT_BY_ID.get(id)!;
