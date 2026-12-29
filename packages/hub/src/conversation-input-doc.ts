import * as D from "@earendil-works/pi-durable";

type Batch = {
  cid: number; firstAt: number; joinedAt?: number[]; due: number; scope: string; external: boolean;
  device: string; ids: number[]; revision: number; target: string; project: string | null; binding?: string;
};
export const InputWindowDoc = D.defineDoc<{ batch: Batch | null } & D.JsonObject>({
  kind: "kulo.input-window", version: 1, scope: "session", initial: () => ({ batch: null }),
  checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
});
