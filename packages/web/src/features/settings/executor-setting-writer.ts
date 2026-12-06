import type { ExecutorSlotsConfig, KuloSettingsView } from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";

export type ExecutorSetting = Exclude<keyof ExecutorSlotsConfig, "hostActionPermission">;
const DEFAULTS: Partial<ExecutorSlotsConfig> = {
  maxSubagentsPerTicket: 4, watchdogMinutes: 5, completedTaskDisplayHours: 3,
  autoArchiveEnabled: true, autoArchiveDays: 7, executionTrustMode: "sandboxed",
};
export const executorSettingValue = <K extends ExecutorSetting>(v: ExecutorSlotsConfig, k: K): ExecutorSlotsConfig[K] =>
  (v[k] === undefined ? DEFAULTS[k] : v[k]) as ExecutorSlotsConfig[K];

export class ExecutorSettingConflict extends Error {
  constructor() {
    super("Runtime settings changed before this value could be saved.");
    this.name = "ExecutorSettingConflict";
  }
}

export class ExecutorSettingWriter {
  #cur: KuloSettingsView;
  #tail: Promise<unknown> = Promise.resolve();
  #blocked = false;
  constructor(
    settings: KuloSettingsView,
    private readonly save: (rev: number, val: ExecutorSlotsConfig) => Promise<{ settings: KuloSettingsView }>,
  ) { this.#cur = settings; }
  get snapshot() { return this.#cur; }
  get blocked() { return this.#blocked; }
  #fail(): never {
    this.#blocked = true;
    throw new ExecutorSettingConflict();
  }
  accept(next: KuloSettingsView): void {
    const rev = next.blocks.executor.revision;
    const cur = this.#cur.blocks.executor.revision;
    if (rev > cur || (rev === cur && next.globalRevision > this.#cur.globalRevision)) this.#cur = next;
  }
  reload(next: KuloSettingsView): void {
    this.accept(next);
    this.#blocked = false;
  }
  commit<K extends ExecutorSetting>(
    key: K, value: ExecutorSlotsConfig[K], expected = executorSettingValue(this.#cur.blocks.executor.value, key),
  ): Promise<KuloSettingsView> {
    const run = async () => {
      if (this.#blocked) throw new ExecutorSettingConflict();
      const { revision, value: cur } = this.#cur.blocks.executor;
      const saved = executorSettingValue(cur, key);
      if (Object.is(saved, value)) return this.#cur;
      if (!Object.is(saved, expected)) this.#fail();
      try {
        this.accept((await this.save(revision, { ...cur, [key]: value })).settings);
        if (!Object.is(executorSettingValue(this.#cur.blocks.executor.value, key), value)) this.#fail();
        return this.#cur;
      } catch (err) {
        if (err instanceof KuloApiError && err.status === 409) this.#blocked = true;
        throw err;
      }
    };
    return (this.#tail = this.#tail.then(run, run));
  }
}
