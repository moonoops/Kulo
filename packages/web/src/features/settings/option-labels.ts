import type { CapabilitiesWorkspaceSnapshot } from "@kulo/protocol";

/** Keep the friendly name unless more than one selectable record uses it. */
export function distinctLabels<T>(
  items: readonly T[], label: (item: T) => string, id: (item: T) => string,
): Map<string, string> {
  const labels = new Map(items.map(item => [id(item), label(item)?.trim() || id(item)]));
  const counts = new Map<string, number>();
  for (const name of labels.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [key, name] of labels) {
    if (counts.get(name)! > 1 && name !== key) labels.set(key, `${name} · ${key}`);
  }
  return labels;
}

/** One display name for image routing, enablement and confirmation dialogs. */
export function imageModelOptions(ws: CapabilitiesWorkspaceSnapshot | null) {
  const providers = distinctLabels(ws?.imageSetup?.providers ?? [], x => x.name, x => x.id);
  const connections = new Map(ws?.connections.map(c => [c.id, providers.get(c.credentialProviderId ?? "") ?? c.name]));
  const models = ws?.capabilities.filter(c => c.kind === "image") ?? [];
  const names = distinctLabels(models, c => c.name, c => c.id);
  const titles = distinctLabels(models, c => names.get(c.id) === c.name
    ? c.name : `${c.name} · ${connections.get(c.connectionId) || c.modelId}`, c => c.id);
  return { records: models.map(c => ({ ...c, name: titles.get(c.id)! })), connections };
}
