import type { CustomProviderApi, KuloSettingsView, ProviderCatalogItem } from "@kulo/protocol";

export interface ProviderPresetSnapshotItem {
  id: string;
  name: string;
  api: CustomProviderApi;
  baseUrl: string;
}

export interface ProviderCatalogSnapshot {
  providers: ProviderCatalogItem[];
  presets?: ProviderPresetSnapshotItem[];
  loaded: boolean;
  refreshing: boolean;
  error: Error | null;
}

export function providerCatalogSettingsKey(settings: KuloSettingsView): string {
  const { thinkingLevel: _t, compaction: _c, ...model } = settings.blocks.model.value;
  const roleModels = Object.values(settings.blocks.roles.value)
    .map(({ provider, modelId }) => [provider ?? "", modelId ?? ""])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify([model, settings.blocks.model.hasApiKey, roleModels]);
}

/** Keeps the non-secret catalog alive across settings pages and conversation popovers. */
export class ProviderCatalogCache {
  #snapshot: ProviderCatalogSnapshot = { providers: [], loaded: false, refreshing: false, error: null };
  #listeners = new Set<() => void>();
  #request?: Promise<void>;
  #generation = 0;
  #stale = true;
  #settingsKey?: string;
  #scope?: string;

  constructor(private readonly load: () => Promise<{ providers: ProviderCatalogItem[]; presets?: ProviderPresetSnapshotItem[] }>) {}

  getSnapshot = (): ProviderCatalogSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #publish(change: Partial<ProviderCatalogSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
  }

  setScope(scope: string): void {
    if (this.#scope !== undefined && this.#scope !== scope) {
      this.invalidate();
      this.#settingsKey = undefined;
      this.#publish({ providers: [], loaded: false, error: null });
    }
    this.#scope = scope;
  }

  configure(settings: KuloSettingsView): Promise<void> {
    const key = providerCatalogSettingsKey(settings);
    if (this.#settingsKey !== undefined && key !== this.#settingsKey) this.invalidate();
    this.#settingsKey = key;
    return this.ensure();
  }

  invalidate(): void { this.#generation++; this.#stale = true; }
  refresh = (): Promise<void> => { this.invalidate(); return this.ensure(); };

  updateProvider(provider: ProviderCatalogItem | null, providerId = provider?.id): void {
    if (!providerId) return;
    this.#generation++;
    if (this.#request) this.#stale = true;
    if (!this.#snapshot.loaded) { void this.ensure(); return; }
    const idx = this.#snapshot.providers.findIndex((item) => item.id === providerId);
    const providers = this.#snapshot.providers.filter((item) => item.id !== providerId);
    if (provider) providers.splice(idx < 0 ? providers.length : idx, 0, provider);
    this.#publish({ providers, error: null });
  }

  ensure = (): Promise<void> => {
    if (this.#request) return this.#request;
    if (!this.#stale) return Promise.resolve();
    this.#publish({ refreshing: true, error: null });
    this.#request = Promise.resolve().then(async () => {
      while (this.#stale) {
        const gen = this.#generation;
        try {
          const { providers, presets } = await this.load();
          if (gen !== this.#generation) continue;
          this.#stale = false;
          this.#publish({ providers, ...(presets ? { presets } : {}), loaded: true, error: null });
        } catch (err) {
          if (gen !== this.#generation) continue;
          this.#publish({ error: err instanceof Error ? err : new Error(String(err)) });
          break;
        }
      }
    }).finally(() => {
      this.#request = undefined;
      this.#publish({ refreshing: false });
    });
    return this.#request;
  };
}
