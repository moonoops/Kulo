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

export type CatAppearanceId = typeof RAW_APPEARANCES[number][0];
export type CatAppearance = "auto" | CatAppearanceId;
export const CAT_APPEARANCES = RAW_APPEARANCES.map(([id, labelZh, labelEn], i) => ({ id, labelZh, labelEn, sheet: Math.floor(i / 4), row: i % 4 }));
export const CAT_SHEET_GRID = 4;
export const CAT_SHEET_URLS = Array.from({ length: 6 }, (_, i) => `/mascots/cat/actions-${i}.webp`);
export const CAT_NATIVE_FRAME_SIZE = 314;
export type CatCrop = readonly [x: number, y: number, size: number];
const fullFrame: CatCrop = [0, 0, CAT_NATIVE_FRAME_SIZE];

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
export const isCatAppearance = (value: unknown): value is CatAppearance => value === "auto" || CAT_APPEARANCES.some((a) => a.id === value);
export const getCatAppearance = (id: CatAppearanceId) => CAT_APPEARANCES.find((a) => a.id === id)!;
