import type { MaterialSelector, DelegationMaterial } from "../../packages/hub/src/evaluation-materials.js";
import { digest, type Candidate } from "./contracts.js";

export function version(candidate: Candidate): string {
  return candidate.kind + "-" + digest(candidate.kind === "hermes-gepa" ? candidate.instructions : candidate.source);
}

/**
 * Interpret only a finite, total subset of TypeScript array expressions.
 * Never send candidate source to an evaluator, module loader, shell or VM.
 * Inputs are already redacted optional lines. Only their IDs can leave.
 */
export function compileSelector(source: string): MaterialSelector {
  const reject = () => new Error("Unsupported selector expression");
  if (source.length > 2048) throw reject();
  const outer = /^items\s*=>\s*items([\s\S]*?)\.map\(item\s*=>\s*item\.id\);?$/.exec(source.trim());
  if (!outer) throw reject();
  const steps: ((items: readonly DelegationMaterial[]) => DelegationMaterial[])[] = [];
  let rest = outer[1]!.trim();
  while (rest) {
    if (steps.length >= 8) throw reject();
    const slice = /^\.slice\((\d{1,3})(?:,\s*(\d{1,3}))?\)/.exec(rest);
    const reverse = /^\.toReversed\(\)/.exec(rest);
    const filter = /^\.filter\(item\s*=>\s*(!?)item\.text\.includes\(("[^"\\\r\n]{1,128}")\)\)/.exec(rest);
    if (slice) {
      steps.push(items => items.slice(Number(slice[1]), slice[2] === undefined ? undefined : Number(slice[2])));
    } else if (reverse) {
      steps.push(items => [...items].reverse());
    } else if (filter) {
      const needle: string = JSON.parse(filter[2]!);
      steps.push(items => items.filter(item => item.text.includes(needle) !== Boolean(filter[1])));
    } else throw reject();
    rest = rest.slice((slice ?? reverse ?? filter)![0].length).trim();
  }
  return items => {
    for (const step of steps) items = step(items);
    return items.map(item => item.id);
  };
}
