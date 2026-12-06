import type * as P from "@kulo/protocol";

export const normalizeActivitySlug = (raw: string): string =>
  raw.normalize("NFKC").trim().replace(/^HKWorkoutActivityType/i, "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "").toLowerCase();

const words = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const ACTIVITY_SLUGS: Record<P.TrainingCategory, string> = {
  strength:
    "traditional_strength_training functional_strength_training core_training "
    + "strength_training weight_training powerlifting bodybuilding olympic_lifting calisthenics strength",
  cardio:
    "running walking cycling swimming hiking rowing elliptical stair_climbing stairs jump_rope "
    + "mixed_cardio mixed_metabolic_cardio_training skating skating_sports snowboarding skiing "
    + "downhill_skiing cross_country_skiing dance cardio_dance social_dance dance_inspired_training cardio",
  hiit: "hiit high_intensity_interval_training cross_training kickboxing boxing martial_arts circuit_training",
  mobility: "yoga pilates cooldown flexibility mind_and_body stretching tai_chi mobility",
  sport: "badminton tennis basketball soccer football volleyball table_tennis squash golf baseball climbing sport",
  other: "other",
};
const CATEGORIES = new Map<string, P.TrainingCategory>();
for (const [cat, list] of Object.entries(ACTIVITY_SLUGS) as [P.TrainingCategory, string][]) {
  for (const slug of list.split(" ")) CATEGORIES.set(slug, cat);
}

export const classifyWorkoutActivityCategory = (activityType: string): P.TrainingCategory =>
  CATEGORIES.get(normalizeActivitySlug(activityType)) ?? "other";

export function isActivityCompatibleForFusion(
  sessionCategory: P.TrainingCategory, workoutActivityType: string,
): boolean {
  const slug = normalizeActivitySlug(workoutActivityType);
  if ((CATEGORIES.get(slug) ?? "other") === sessionCategory) return true;
  if (sessionCategory === "strength") return slug === "cross_training" || slug === "circuit_training";
  return sessionCategory === "hiit"
    && ["mixed_cardio", "mixed_metabolic_cardio_training", "functional_strength_training"].includes(slug);
}

const SUPPORT_SLUGS = new Set(
  "running walking elliptical rowing cycling jump_rope cooldown flexibility mobility core_training".split(" "),
);
export const isSupportWorkoutForSession = (
  sessionCategory: P.TrainingCategory, workoutActivityType: string,
): boolean => sessionCategory !== "other" && SUPPORT_SLUGS.has(normalizeActivitySlug(workoutActivityType));

const TITLE_ACTIVITIES: ReadonlyArray<[RegExp, string]> = [
  [/跑步|慢跑|晨跑|夜跑|长跑|\b(run|runs|running|jog|jogging)\b/, "running"],
  [/步行|步走|散步|健走|\b(walk|walking)\b/, "walking"],
  [/骑行|单车|自行车|\b(cycling|cycle|bike|biking|ride)\b/, "cycling"],
  [/游泳|泳池|蛙泳|自由泳|\b(swim|swimming)\b/, "swimming"],
  [/徒步|远足|登山|\b(hike|hiking)\b/, "hiking"],
  [/划船|赛艇|\b(row|rowing)\b/, "rowing"],
  [/椭圆|\belliptical\b/, "elliptical"],
  [/爬楼|楼梯|\bstairs?\b/, "stairs stair_climbing"],
  [/跳绳|\b(jump rope|skipping)\b/, "jump_rope"],
  [/综合有氧|混合有氧|\bmixed (metabolic )?cardio\b/, "mixed_cardio mixed_metabolic_cardio_training"],
  [/滑冰|溜冰|轮滑|滑板(?!滑雪)|\b(skate|skating|skateboarding)\b/, "skating skating_sports"],
  [/单板滑雪|\bsnowboard(ing)?\b/, "snowboarding"],
  [/(?<!单板)滑雪|\bski(ing)?\b/, "skiing downhill_skiing cross_country_skiing"],
  [/跳舞|街舞|舞蹈|\b(dance|dancing)\b/, "dance cardio_dance social_dance dance_inspired_training"],
  [/羽毛球|\bbadminton\b/, "badminton"],
  [/乒乓|\b(table tennis|ping pong)\b/, "table_tennis"],
  [/网球|(?<!table )\btennis\b/, "tennis"],
  [/篮球|\bbasketball\b/, "basketball"],
  [/(?<!美式)足球|\bsoccer\b/, "soccer"],
  [/美式足球|橄榄球|\bfootball\b/, "football"],
  [/排球|\bvolleyball\b/, "volleyball"],
  [/壁球|\bsquash\b/, "squash"],
  [/高尔夫|\bgolf\b/, "golf"],
  [/棒球|\bbaseball\b/, "baseball"],
  [/攀岩|\b(climbing|bouldering)\b/, "climbing"],
];
export function hasActivityTitleConflict(
  category: P.TrainingCategory, title: string | null, activityType: string,
): boolean {
  if (!title || (category !== "cardio" && category !== "sport")) return false;
  const text = words(title), slug = normalizeActivitySlug(activityType);
  const hints = TITLE_ACTIVITIES.filter(([re]) => re.test(text));
  return hints.length > 0 && !hints.some(([, slugs]) => slugs.split(" ").includes(slug));
}

export interface NormalizedExerciseInfo {
  canonicalName: string | null; muscleGroup: P.TrainingMuscleGroup | null;
  secondaryMuscleGroups: P.TrainingMuscleGroup[];
  equipment: P.TrainingEquipment | null; laterality: P.TrainingLaterality | null;
}

const EQ: Record<string, P.TrainingEquipment> = {
  bb: "barbell", db: "dumbbell", mc: "machine", cb: "cable", bw: "bodyweight", ot: "other",
};
const LAT: Record<string, P.TrainingLaterality> = { u: "unilateral", "?": "unknown" };
// Format: "canonical:eq:sec1,sec2:lat=alias1|alias2|..." (default lat=bilateral)
const LIFT_SPECS: Record<string, string[]> = {
  chest: [
    "barbell_bench_press:bb:shoulders,arms=杠铃卧推|平板卧推|平板杠铃卧推|卧推|bench press|flat bench press|flat barbell bench press",
    "incline_barbell_bench_press:bb:shoulders,arms=上斜杠铃卧推|上斜卧推|incline bench press|incline barbell press",
    "dumbbell_bench_press:db:shoulders,arms=哑铃卧推|平板哑铃卧推|flat dumbbell bench press|dumbbell chest press|db bench press",
    "incline_dumbbell_bench_press:db:shoulders,arms=上斜哑铃卧推|上斜哑铃推胸|incline dumbbell press|incline db bench press",
    "chest_fly::shoulders=夹胸|飞鸟|chest flyes",
    "pec_deck:mc:shoulders=蝴蝶机夹胸|蝴蝶机飞鸟|pec deck fly|machine chest fly",
    "cable_fly:cb:shoulders=绳索夹胸|龙门架夹胸|绳索飞鸟|cable crossover|cable chest fly",
    "dumbbell_fly:db:shoulders=哑铃飞鸟|dumbbell flyes|dumbbell chest fly",
    "dip:bw:arms,shoulders=双杠臂屈伸|双杠屈臂伸|dips|parallel bar dips",
    "push_up:bw:arms,shoulders=俯卧撑|伏地挺身|push ups",
  ],
  legs: [
    "barbell_back_squat:bb:core=杠铃深蹲|颈后深蹲|深蹲|squat|barbell squat|back squat",
    "front_squat:bb:core=前蹲|颈前深蹲|杠铃前蹲|barbell front squat",
    "hack_squat:mc=哈克深蹲|哈克蹲|machine hack squat",
    "leg_press:mc=腿举|腿推|倒蹬|器械腿举|machine leg press",
    "bulgarian_split_squat::core:u=保加利亚蹲|保加利亚分腿蹲|保加利亚深蹲|rear foot elevated split squat",
    "lunge::core:u=弓步蹲|箭步蹲|弓箭步|lunges|walking lunge",
    "romanian_deadlift:bb:back=罗马尼亚硬拉|罗马尼亚式硬拉|rdl|barbell romanian deadlift",
    "leg_extension:mc=腿屈伸|坐姿腿屈伸|leg extensions",
    "leg_curl:mc=腿弯举|俯卧腿弯举|坐姿腿弯举|hamstring curl|leg curls",
    "hip_thrust:bb:core=臀推|杠铃臀推|barbell hip thrust",
    "calf_raise:=提踵|站姿提踵|坐姿提踵|calf raises",
    "sumo_deadlift:bb:back=相扑硬拉|相扑式硬拉",
  ],
  back: [
    "barbell_deadlift:bb:legs=传统硬拉|杠铃硬拉|硬拉|deadlift|conventional deadlift",
    "pull_up:bw:arms=引体向上|正手引体向上|负重引体|负重引体向上|pull ups|weighted pull up",
    "chin_up:bw:arms=反手引体|反手引体向上|chin ups",
    "lat_pulldown:cb:arms=高位下拉|宽握下拉|高位背阔下拉|lat pull down|lat pulldowns",
    "barbell_row:bb:arms=杠铃划船|俯身划船|俯身杠铃划船|bent over row|bent over barbell row",
    "dumbbell_row:db:arms:u=哑铃划船|单臂哑铃划船|one arm dumbbell row|single arm dumbbell row",
    "seated_cable_row:cb:arms=坐姿划船|绳索划船|划船|坐姿绳索划船|cable row|seated row|row",
  ],
  shoulders: [
    "face_pull:cb:back=面拉|绳索面拉|face pulls|cable face pull",
    "barbell_overhead_press:bb:arms=杠铃推举|站姿推举|过头推举|军事推举|推举|ohp|overhead press|military press",
    "dumbbell_shoulder_press:db:arms=哑铃推肩|哑铃肩推|哑铃推举|dumbbell overhead press",
    "lateral_raise:db=侧平举|哑铃侧平举|lateral raises|dumbbell lateral raise",
    "rear_delt_fly:db:back=反向飞鸟|俯身飞鸟|后束飞鸟|reverse fly|rear delt raise",
  ],
  arms: [
    "bicep_curl:=弯举|二头弯举|biceps curl|bicep curls",
    "barbell_curl:bb=杠铃弯举|barbell bicep curl",
    "dumbbell_curl:db::?=哑铃弯举|dumbbell bicep curl",
    "hammer_curl:db::?=锤式弯举|锤式弯曲|hammer curls",
    "tricep_pushdown:cb=绳索下压|三头下压|肱三头肌下压|triceps pushdown|rope pushdown",
    "skull_crusher:bb=仰卧臂屈伸|仰卧杠铃臂屈伸|碎颅者|skull crushers|lying triceps extension",
  ],
  core: [
    "plank:bw=平板支撑|前臂平板支撑|forearm plank",
    "hanging_leg_raise:bw=悬垂举腿|悬挂举腿|hanging leg raises",
    "crunch:bw=卷腹|仰卧卷腹|crunches|abdominal crunch",
    "ab_wheel:ot=健腹轮|腹肌轮|ab wheel rollout|ab rollout",
  ],
};

const EXERCISE_ALIASES = new Map<string, NormalizedExerciseInfo>();
const exerciseKey = (name: string) => words(name).replaceAll(" ", "");
for (const [muscle, specs] of Object.entries(LIFT_SPECS)) {
  for (const spec of specs) {
    const [head, aliases] = spec.split("=");
    const [canonicalName, eq, sec, lat] = head!.split(":");
    const info: NormalizedExerciseInfo = {
      canonicalName: canonicalName!, muscleGroup: muscle as P.TrainingMuscleGroup,
      secondaryMuscleGroups: sec ? (sec.split(",") as P.TrainingMuscleGroup[]) : [],
      equipment: eq ? EQ[eq]! : null, laterality: lat ? LAT[lat]! : "bilateral",
    };
    for (const name of [canonicalName!, ...aliases!.split("|")]) EXERCISE_ALIASES.set(exerciseKey(name), info);
  }
}

const MUSCLE_HINTS: ReadonlyArray<[P.TrainingMuscleGroup, RegExp]> = [
  ["chest", /胸|卧推|俯卧撑|\b(chest|pecs?|pectoral|bench press|push)\b/],
  ["back", /背|划船|引体|硬拉|下拉|\b(back|lats?|rows?|deadlifts?|pull ?downs?|pull)\b/],
  ["legs", /腿|臀|深蹲|提踵|股四头|腘绳|\b(legs?|glutes?|quads?|hamstrings?|calves|squats?|lunges?|lower body)\b/],
  ["shoulders", /肩|三角肌|侧平举|过头推举|\b(shoulders?|delts?|deltoids?|overhead press|lateral raises?|push)\b/],
  ["arms", /手臂|[二三]头|弯举|臂屈伸|下压|\b(arms?|biceps?|triceps?|curls?|pushdowns?|push|pull)\b/],
  ["core", /核心|腹|平板支撑|\b(core|abs|abdominal|planks?)\b/],
  ["full_body", /全身|\b(full body|whole body)\b/],
];
const EQUIPMENT_HINTS: ReadonlyArray<[P.TrainingEquipment, RegExp]> = [
  ["barbell", /杠铃|\b(barbell|bb)\b/],
  ["dumbbell", /哑铃|\b(dumbbell|db)\b/],
  ["cable", /绳索|龙门架|\bcable\b/],
  ["band", /弹力带|阻力带|\bbands?\b/],
  ["machine", /器械|史密斯|机|\b(machine|smith)\b/],
  ["bodyweight", /徒手|自重|\b(body ?weight|bw)\b/],
  ["kettlebell", /壶铃|\b(kettlebell|kb)\b/],
];

export const inferMuscleGroupsFromText = (text: string): P.TrainingMuscleGroup[] => {
  const norm = words(text);
  return MUSCLE_HINTS.filter(([, re]) => re.test(norm)).map(([g]) => g);
};
export function normalizeExerciseName(rawName: string): NormalizedExerciseInfo {
  const match = EXERCISE_ALIASES.get(exerciseKey(rawName));
  if (match) return { ...match, secondaryMuscleGroups: [...match.secondaryMuscleGroups] };
  const text = words(rawName), [muscleGroup, ...secondaryMuscleGroups] = inferMuscleGroupsFromText(text);
  const uni = /单[侧臂腿手脚]|交替|\b(unilateral|alternating|(single|one) (arm|leg|hand)(ed)?)\b/.test(text);
  const bi = /双[侧臂腿手脚]|\b(bilateral|(two|both) (arms?|legs?|hands?))\b/.test(text);
  return {
    canonicalName: null, muscleGroup: muscleGroup ?? null, secondaryMuscleGroups,
    equipment: EQUIPMENT_HINTS.find(([, re]) => re.test(text))?.[0] ?? null,
    laterality: uni ? "unilateral" : bi ? "bilateral" : null,
  };
}

export const LB_TO_KG = 0.45359237;
export const lbToKg = (lb: number): number => lb * LB_TO_KG;
export function normalizeWeightUnit(unit: string): P.TrainingInputUnit | undefined {
  const u = unit.trim().toLowerCase();
  if (/^(lbs?|pounds?|磅)$/.test(u)) return "lb";
  if (/^(kgs?|公斤|千克)$/.test(u)) return "kg";
  if (/^(bw|bodyweight|自重|徒手)$/.test(u)) return "bw";
  return undefined;
}
export const resolveWeightKg = (
  w: number | null | undefined, inp: number | null | undefined, u: P.TrainingInputUnit,
): number | null => (w != null ? w : inp == null || u === "bw" ? null : u === "lb" ? lbToKg(inp) : inp);

type SetState = { completed: boolean; setType: P.TrainingSetType };
export function computeEpleyE1rmKg(
  { weightKg, reps, completed, setType }: SetState & { weightKg: number | null | undefined; reps: number | null | undefined },
): number | null {
  if (completed !== true || !["working", "failure", "amrap"].includes(setType)) return null;
  if (
    weightKg == null || !Number.isFinite(weightKg) || weightKg <= 0
    || reps == null || !Number.isInteger(reps) || reps < 1 || reps > 15
  ) return null;
  return Math.round((reps === 1 ? weightKg : weightKg * (1 + reps / 30)) * 100) / 100;
}
export const isHardSet = ({ completed, setType }: SetState): boolean => completed && setType !== "warmup";

const SOURCE_PATTERNS: Record<string, RegExp> = {
  xunji: /训记|訓記|\bxunji\b/, keep_share: /\bkeep\b/, hevy: /\bhevy\b/, strava: /\bstrava\b/,
};
export const matchesThirdPartySourceName = (
  source: P.TrainingSourceApp | string, sourceName: string | null | undefined,
): boolean => Boolean(sourceName && SOURCE_PATTERNS[source]?.test(words(sourceName)));
