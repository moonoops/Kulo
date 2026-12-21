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

export type AnimalAvatarStyleId = "paper" | "watercolor" | "clay";
export type AvatarStyleTab = "cat" | AnimalAvatarStyleId;

export interface AvatarStyleTabSpec {
  readonly id: AvatarStyleTab;
  readonly labelZh: string;
  readonly labelEn: string;
}

export const AVATAR_STYLE_TABS: readonly AvatarStyleTabSpec[] = [
  { id: "cat", labelZh: "黑猫", labelEn: "Cat" },
  { id: "paper", labelZh: "纸绘", labelEn: "Paper" },
  { id: "watercolor", labelZh: "水彩", labelEn: "Watercolor" },
  { id: "clay", labelZh: "粘土", labelEn: "Clay" },
] as const;

const RAW_ANIMAL_AVATARS = [
  ["paper-shiba", "paper", "柴犬", "Shiba Inu"],
  ["paper-capybara", "paper", "水豚", "Capybara"],
  ["paper-red-panda", "paper", "小熊猫", "Red Panda"],
  ["paper-bunny", "paper", "垂耳兔", "Lop Bunny"],
  ["paper-orange-cat", "paper", "橘猫", "Orange Tabby"],
  ["paper-fox", "paper", "小狐狸", "Little Fox"],
  ["paper-otter", "paper", "海獭", "Sea Otter"],
  ["paper-penguin", "paper", "企鹅", "Penguin"],
  ["wc-corgi", "watercolor", "柯基", "Corgi"],
  ["wc-calico", "watercolor", "三花猫", "Calico Cat"],
  ["wc-bear", "watercolor", "泰迪熊", "Teddy Bear"],
  ["wc-hamster", "watercolor", "仓鼠", "Hamster"],
  ["wc-deer", "watercolor", "小鹿", "Fawn"],
  ["wc-owl", "watercolor", "猫头鹰", "Owl"],
  ["wc-koala", "watercolor", "考拉", "Koala"],
  ["wc-seal", "watercolor", "海豹", "Baby Seal"],
  ["clay-panda", "clay", "熊猫", "Panda"],
  ["clay-shiba", "clay", "柴犬", "Shiba Inu"],
  ["clay-capybara", "clay", "水豚", "Capybara"],
  ["clay-bunny", "clay", "兔兔", "Bunny"],
  ["clay-cat", "clay", "布偶猫", "Ragdoll Cat"],
  ["clay-hedgehog", "clay", "刺猬", "Hedgehog"],
  ["clay-duck", "clay", "柯尔鸭", "Call Duck"],
  ["clay-frog", "clay", "青蛙", "Little Frog"],
] as const;

const UPLOADED_AVATAR_URL_RE = /^\/api\/uploads\/(att_[a-z0-9_]{6,48})$/;

export type CatAppearanceId = typeof RAW_APPEARANCES[number][0];
export type AnimalAvatarId = typeof RAW_ANIMAL_AVATARS[number][0];
export type CustomAvatarUrl = `/api/uploads/${string}`;
export type CatAppearance = "auto" | CatAppearanceId | AnimalAvatarId | CustomAvatarUrl;

export interface AnimalAvatarSpec {
  readonly id: AnimalAvatarId;
  readonly style: AnimalAvatarStyleId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly src: string;
}

export const CAT_APPEARANCES = RAW_APPEARANCES.map(([id, labelZh, labelEn], i) => ({ id, labelZh, labelEn, sheet: Math.floor(i / 4), row: i % 4 }));
export const CAT_SHEET_GRID = 4;
export const CAT_SHEET_URLS = Array.from({ length: 6 }, (_, i) => `/mascots/cat/actions-${i}.webp`);
export const CAT_NATIVE_FRAME_SIZE = 314;
export type CatCrop = readonly [x: number, y: number, size: number];
const fullFrame: CatCrop = [0, 0, CAT_NATIVE_FRAME_SIZE];

export const ANIMAL_AVATARS: readonly AnimalAvatarSpec[] = RAW_ANIMAL_AVATARS.map(([id, style, labelZh, labelEn]) => ({
  id,
  style,
  labelZh,
  labelEn,
  src: `/mascots/animals/${id}.webp`,
}));

export const ANIMAL_AVATARS_BY_STYLE: Readonly<Record<AnimalAvatarStyleId, readonly AnimalAvatarSpec[]>> = {
  paper: ANIMAL_AVATARS.filter((a) => a.style === "paper"),
  watercolor: ANIMAL_AVATARS.filter((a) => a.style === "watercolor"),
  clay: ANIMAL_AVATARS.filter((a) => a.style === "clay"),
};

const ANIMAL_BY_ID = new Map<string, AnimalAvatarSpec>(ANIMAL_AVATARS.map((a) => [a.id, a]));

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

export const getCatAppearanceCrop = (id: CatAppearanceId): CatCrop => portraitCrops[id] ?? fullFrame;
export const isCatSpriteAppearance = (value: unknown): value is CatAppearanceId =>
  typeof value === "string" && CAT_APPEARANCES.some((a) => a.id === value);
export const isAnimalAvatarId = (value: unknown): value is AnimalAvatarId =>
  typeof value === "string" && ANIMAL_BY_ID.has(value);
export const getAnimalAvatar = (value: unknown): AnimalAvatarSpec | undefined =>
  typeof value === "string" ? ANIMAL_BY_ID.get(value) : undefined;
export const isCustomAvatarUrl = (value: unknown): value is CustomAvatarUrl =>
  typeof value === "string" && UPLOADED_AVATAR_URL_RE.test(value);
export const isCatAppearance = (value: unknown): value is CatAppearance =>
  value === "auto" || isCatSpriteAppearance(value) || isAnimalAvatarId(value) || isCustomAvatarUrl(value);
export const getCatAppearance = (id: CatAppearanceId) => CAT_APPEARANCES.find((a) => a.id === id)!;
export const avatarStyleTabFor = (appearance: string): AvatarStyleTab => getAnimalAvatar(appearance)?.style ?? "cat";
