import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readCandidate, readManifest, splits } from "./contracts.js";
import { campaign } from "./runner.js";

const { values: args } = parseArgs({ strict: true, options: {
  manifest: { type: "string" }, keys: { type: "string" }, candidate: { type: "string" }, split: { type: "string", default: "dev" },
  out: { type: "string" }, frozen: { type: "string" }, "holdout-ledger": { type: "string" }, help: { type: "boolean" },
  "appworld-python": { type: "string" }, "appworld-data": { type: "string" },
} });
const read = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));

if (args.help) {
  console.log("pnpm eval:local --out NEW_DIR [--manifest FILE --keys FILE] [--candidate FILE] [--split train|dev|validation|regression|holdout] [--frozen ID --holdout-ledger DIR] [--appworld-python FILE --appworld-data DIR]");
} else {
  const split = splits.find(s => s === args.split);
  if (!args.out || !split || !!args.manifest !== !!args.keys) throw new Error("Expected --out NEW_DIR and paired --manifest and --keys files. See --help.");
  const out = path.resolve(args.out);
  const report = campaign({
    out, split, frozen: args.frozen, holdoutLedger: args["holdout-ledger"],
    appworld: args["appworld-python"] && args["appworld-data"]
      ? { python: path.resolve(args["appworld-python"]), data: path.resolve(args["appworld-data"]) } : undefined,
    candidate: args.candidate ? readCandidate(read(args.candidate)) : undefined,
    manifest: readManifest(read(args.manifest ?? path.join(import.meta.dirname, "examples.json"))),
    keys: path.resolve(args.keys ?? path.join(import.meta.dirname, "answers.json")),
  });
  console.log(JSON.stringify({ status: report.status, runs: report.rows.length, report: path.join(out, "report.json") }));
  if (report.status === "invalid") process.exitCode = 2;
}
