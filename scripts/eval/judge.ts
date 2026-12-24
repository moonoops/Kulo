import fs from "node:fs";
import path from "node:path";
import { readKeys, type Evidence, type Replay } from "./contracts.js";
import { scoreRun } from "./scoring.js";

// Separate executable. Only this process opens the answer key. Re-read each delivered file from disk.
const job: { keys: string; runs: { replay: Replay; directory: string }[] } = JSON.parse(fs.readFileSync(0, "utf8"));
const keys = readKeys(JSON.parse(fs.readFileSync(job.keys, "utf8")), job.runs.map(r => r.replay.task));
const grades = job.runs.map(({ replay, directory }, index) => {
  const ev: Evidence = JSON.parse(fs.readFileSync(path.join(directory, "evidence.json"), "utf8"));
  return scoreRun(replay, ev, keys[index]!, i => {
    const file = path.join(directory, "artifact-" + i + ".bin");
    return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  });
});
process.stdout.write(JSON.stringify(grades));
