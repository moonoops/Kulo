import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const [root, flag] = process.argv.slice(2);
if (!root || (flag && flag !== "--check")) throw new Error("Usage: node scripts/sync-natural-interaction-fixtures.mjs <mobile-repo> [--check]");
const name = "tests/fixtures/natural-interaction-vectors.json";
const source = await readFile(new URL("../" + name, import.meta.url), "utf8");
if (JSON.parse(source).version !== 1) throw new Error("Unexpected interaction fixture version");
const target = resolve(root, name);
if (flag === "--check") {
  if (await readFile(target, "utf8") !== source) throw new Error("The mobile interaction fixture is out of sync");
} else {
  await writeFile(target, source, "utf8");
}
