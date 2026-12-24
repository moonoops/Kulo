/** Optional context only. Authority, instructions and required inputs stay with dispatch. */
export interface DelegationMaterial {
  readonly id: string;
  readonly text: string;
}
export type MaterialSelector = (items: readonly DelegationMaterial[]) => readonly string[];

export function selectDelegationMaterials(items: readonly DelegationMaterial[], candidate?: MaterialSelector): DelegationMaterial[] {
  if (!candidate) return [...items];
  const authorized = new Map(items.map(({ id, text }) => [id, Object.freeze({ id, text })]));
  if (authorized.size !== items.length) throw new Error("Duplicate material ID");
  const selected = candidate(Object.freeze([...authorized.values()]));
  if (!Array.isArray(selected) || selected.length > items.length) throw new Error("Invalid material selection");
  return [...new Set(selected)].map(id => {
    const original = authorized.get(id);
    if (!original) throw new Error("Unknown material ID");
    return original;
  });
}
