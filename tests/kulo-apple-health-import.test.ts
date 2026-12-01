import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppleHealthImportLimits } from "../packages/hub/src/connectors/apple-health-import.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";

interface Entry {
  name: string;
  content?: string;
  method?: number;
  flags?: number;
  mode?: number;
  declaredSize?: number;
  badCrc?: boolean;
}

// Tiny standard archives with real offsets, sizes and CRCs exercise the same reader used for uploads.
function zip(entries: Entry[], zip64 = false) {
  const files: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.content ?? "");
    const method = entry.method ?? 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.badCrc ? 1 : crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.declaredSize ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(0x0314, 4);
    local.copy(header, 6, 4, 28);
    header.writeUInt32LE(((entry.mode ?? 0o100600) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    files.push(local, name, packed);
    central.push(header, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  const suffix: Buffer[] = [];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    suffix.push(record, locator);
  }
  return Buffer.concat([...files, directory, ...suffix, end]);
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function createService(importLimits?: Partial<AppleHealthImportLimits>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "kulo-health-import-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const identityDir = path.join(root, "identity");
  const newIdentityDir = path.join(root, "new-identity");
  const staging = path.join(stateDir, "cache", "health-import");
  await mkdir(path.join(staging, "interrupted"), { recursive: true });
  await writeFile(path.join(staging, "interrupted", "input.zip"), "stale");
  const service = new AppleHealthService({
    stateDir, identityDir, getIdentityDir: () => newIdentityDir, canWrite: () => true,
    saveConfig: async () => {}, importLimits,
  });
  cleanup.push(() => service.close());
  await service.start();
  await service.updateConfig({ enabled: true, retentionDays: 0 });
  async function wait(jobId: string) {
    await vi.waitFor(() => {
      expect(service.getImportJob(jobId)?.status).toMatch(/^(succeeded|failed|cancelled)$/);
    }, { interval: 10, timeout: 10_000 });
    return service.getImportJob(jobId)!;
  }
  async function upload(content: Buffer | string, name = "export.xml") {
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    const job = await service.startUpload(Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]), name);
    return wait(job.jobId);
  }
  async function stagedJobs() {
    return readdir(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  }
  return { service, root, stateDir, identityDir, newIdentityDir, staging, upload, stagedJobs, wait };
}

const start = "2026-11-25 06:00:00 +0530";
const minute = "2026-11-25 06:01:00 +0530";
const twoMinutes = "2026-11-25 06:02:00 +0530";
function record(type: string, unit: string, value: number, source: string, from = start, to = start) {
  return `<Record type="HKQuantityTypeIdentifier${type}" unit="${unit}" value="${value}" ${source} startDate="${from}" endDate="${to}"/>`;
}
const iphone = 'sourceName="iPhone"';
const watch = 'sourceName="Fitness" device="&lt;Apple Watch&gt;"';
const dtd = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!-- Apple system uses % as a unit, with public field names -->\n<!ELEMENT HealthData (Record*,Workout*)>\n<!ATTLIST HealthData locale CDATA "system 100% public">\n]>\n';
const steps = record("StepCount", "count", 100, iphone, start, twoMinutes)
  + record("StepCount", "count", 60, watch, minute, twoMinutes);
const sample = `<HealthData>${steps}</HealthData>`;

describe("Apple Health export import", () => {
  it.each([["export.xml", 8, false], ["导出.xml", 0, false], ["Exportación.xml", 8, true]] as const)(
    "stages and publishes the single localized %s in a ZIP", async (name, method, zip64) => {
      const { service, upload, stagedJobs } = await createService();
      expect(await stagedJobs()).toEqual([]);
      const input = zip([
        { name: "apple_health_export/", mode: 0o040700 },
        { name: "apple_health_export/export_CDA.XML", content: "<ClinicalDocument/>" },
        { name: "apple_health_export/" + name, method, content: sample },
      ], zip64);
      const job = await upload(input, "export.zip");
      expect(job).toMatchObject({ status: "succeeded", importedDays: 1 });
      expect(service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ localDate: "2026-11-25", value: 110 }] });
      expect(await stagedJobs()).toEqual([]);
    },
  );

  it("imports local XML with Apple's internal DTD and bounded, source-deduplicated daily statistics", async () => {
    const { root, service, wait, stagedJobs } = await createService();
    const hrWatch = 'sourceName="Fitness" sourceBundleId="com.apple.Watch"';
    const extra = record("HeartRate", "count/min", 120, iphone) + record("HeartRate", "count/min", 80, hrWatch)
      + record("HeartRate", "count/min", 100, hrWatch, minute, minute)
      + record("ActiveEnergyBurned", "kcal", 7, watch) + record("ActiveEnergyBurned", "kJ", 8.368, iphone)
      + record("BodyMass", "g", 66500, 'sourceName="Scale &amp; &#65;"')
      + record("BodyFatPercentage", "%", 0.21, iphone)
      + `<Record type="HKCategoryTypeIdentifierSleepAnalysis" value="HKCategoryValueSleepAnalysisAsleepDeep" startDate="${start}" endDate="${minute}"/>`
      + `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="${start}" endDate="${twoMinutes}" duration="2" durationUnit="min">
        <WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" sum="41.84" unit="kJ"/>
        <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="1.5" unit="km"/>
        <WorkoutStatistics type="HKQuantityTypeIdentifierHeartRate" average="110" maximum="133" unit="count/min"/>
        <MetadataEntry key="HKIndoorWorkout" value="1"/></Workout>`;
    const input = path.join(root, "导出.xml");
    await writeFile(input, dtd + "<HealthData>" + steps + extra + "</HealthData>");
    expect(await wait((await service.startLocalImport(input)).jobId)).toMatchObject({
      status: "succeeded", importedDays: 1, importedSleepNights: 1, importedWorkouts: 1,
    });
    const result = service.query("summary");
    expect(result).toMatchObject({
      dailyMetrics: expect.arrayContaining([
        expect.objectContaining({ metric: "steps", sum: 110 }),
        expect.objectContaining({ metric: "heart_rate_bpm", avg: 90, min: 80, max: 100, sampleCount: 2 }),
        expect.objectContaining({ metric: "active_energy_kcal", sum: 7 }),
      ]),
      workouts: [expect.objectContaining({ activityType: "running", durationSec: 120, activeEnergyKcal: 10, distanceM: 1500, avgHrBpm: 110, maxHrBpm: 133 })],
      sleepNights: [expect.objectContaining({ deepSec: 60 })],
      bodySamples: expect.arrayContaining([expect.objectContaining({ value: 66.5 }), expect.objectContaining({ value: 21 })]),
    });
    expect(await stagedJobs()).toEqual([]);
  });

  it("uses event-local time zone metadata for daily attribution and falls back to the export offset", async () => {
    const { service, upload } = await createService();
    const time = "2026-11-25 02:30:00 +0530";
    const records = ["America/Los_Angeles", "Invalid/Timezone"].map((zone, i) =>
      record("StepCount", "count", i + 1, iphone, time.replace("02:30", "02:3" + i), time.replace("02:30", "02:3" + i))
        .replace("/>", '><MetadataEntry key="HKTimeZone" value="' + zone + '"/></Record>'));
    expect(await upload("<HealthData>" + records.join("") + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "steps" })).toMatchObject({
      series: [{ localDate: "2026-11-24", value: 1 }, { localDate: "2026-11-25", value: 2 }],
    });
  });

  it("preserves an internal DTD comment and an attribute split across stream chunks", async () => {
    const { service, upload } = await createService();
    const prefix = "<!DOCTYPE HealthData [<!--";
    const comment = prefix + "x".repeat(65_534 - prefix.length) + "-->\n";
    const content = comment + '<!ELEMENT HealthData ANY><!ATTLIST HealthData note CDATA "100% SYSTEM">]>';
    const root = content + '<HealthData note="';
    const padding = "x".repeat(131_070 - root.length);
    expect(await upload(root + padding + '&amp;&#x31;">' + steps + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.getStatus().totalDays).toBe(1);
  });

  it("uses surviving fractions of overlapping multi-minute heart measurements", async () => {
    const { service, upload } = await createService();
    const records = record("HeartRate", "count/min", 60, iphone, start, twoMinutes)
      + record("HeartRate", "count/min", 90, watch, minute, twoMinutes);
    expect(await upload("<HealthData>" + records + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "heart_rate_bpm" })).toMatchObject({ series: [{ value: 80 }] });
  });

  it("filters raw records on the clear day before rolling up that day's surviving samples", async () => {
    const { service, upload } = await createService();
    const { clearedAt } = await service.clearAll();
    const before = new Date(clearedAt - 1).toISOString();
    const after = new Date(clearedAt + 1).toISOString();
    const input = record("StepCount", "count", 99, watch, before, before) + record("StepCount", "count", 4, watch, after, after);
    expect(await upload("<HealthData>" + input + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ value: 4 }] });
  });

  it.each([
    ["../evil.xml", /unsafe path/i, {}], ["/outside.xml", /unsafe path/i, {}],
    ["folder\\evil.xml", /unsafe path/i, {}], ["link.xml", /regular files/i, { mode: 0o120777 }],
    ["encrypted.xml", /encrypted/i, { flags: 1 }], ["method.xml", /compression method/i, { method: 12 }],
    ["bad-crc.xml", /zip structure/i, { badCrc: true }],
  ] as const)("rejects unsafe ZIP entry %s without publishing", async (name, error, options) => {
    const { service, upload, stagedJobs } = await createService();
    expect(await upload(zip([{ name, content: sample, ...options }]), "export.zip")).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(service.getStatus().sources).toEqual([]);
    expect(await stagedJobs()).toEqual([]);
  });
  it.each([["a.xml", "b.xml"], ["export_cda.xml", "notes.txt"]])("validates exactly one non-CDA XML in the archive", async (...names) => {
    const { upload } = await createService();
    expect(await upload(zip(names.map(name => ({ name, content: sample }))), "sample.zip")).toMatchObject({
      status: "failed", error: expect.stringMatching(/exactly one/i),
    });
  });

  it.each([
    ['<!DOCTYPE HealthData [<!ENTITY marker "example">]><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData SYSTEM "sample.dtd"><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData PUBLIC "id" "sample.dtd"><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData [%marker;]><HealthData/>', /DTD/i],
    ['<HealthData title="&marker;"/>', /entities/i],
    ["<ClinicalDocument/>", /root/i], ["<HealthData></Record>", /closing/i],
    ["<HealthData/><Extra/>", /root/i],
  ])("rejects an unsupported XML document before publication", async (xml, reason) => {
    const { service, upload, stagedJobs } = await createService();
    expect(await upload(String(xml))).toMatchObject({ status: "failed", error: expect.stringMatching(reason) });
    expect(service.getStatus().totalDays).toBe(0);
    expect(await stagedJobs()).toEqual([]);
  });

  it.each([
    [{ maxDecompressedBytes: 256 }, /decompressed byte limit/i],
    [{ ratioThresholdBytes: 128 }, /compression ratio/i],
  ] as const)("enforces actual runtime limits even with a misleading declared uncompressed size", async (limits, reason) => {
    const { upload } = await createService(limits);
    const body = "<HealthData>" + " ".repeat(32_000) + "</HealthData>";
    expect(await upload(zip([{ name: "export.xml", content: body, declaredSize: 128 }]), "export.zip")).toMatchObject({
      status: "failed", error: expect.stringMatching(reason),
    });
  });
  it.each([
    [{ maxTokenBytes: 20 }, '<HealthData name="0123456789"/>', /token/i],
    [{ maxAttributes: 1 }, '<HealthData a="1" b="2"/>', /attribute/i],
    [{ maxDepth: 1 }, "<HealthData><Record/></HealthData>", /nesting/i],
    [{ maxTokens: 2 }, "<HealthData><Record/></HealthData>", /token/i],
  ] as const)("enforces XML parsing budgets", async (limits, input, reason) => {
    const { upload } = await createService(limits);
    expect(await upload(input)).toMatchObject({ status: "failed", error: expect.stringMatching(reason) });
  });

  it("rejects local links, FIFOs, directories, state and both identity paths before worker admission", async () => {
    const { service, root, stateDir, identityDir, newIdentityDir, stagedJobs } = await createService();
    const regular = path.join(root, "export.xml");
    await writeFile(regular, sample);
    const link = path.join(root, "link.xml");
    await symlink(regular, link);
    const fifo = path.join(root, "pipe");
    const unsafe = [root, link];
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [fifo]);
      unsafe.push(fifo);
    }
    for (const dir of [stateDir, identityDir, newIdentityDir]) {
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "private.xml");
      await writeFile(file, sample);
      unsafe.push(file);
    }
    const alias = path.join(root, "aliased-root");
    await symlink(stateDir, alias, "dir");
    unsafe.push(path.join(alias, "private.xml"));
    for (const input of unsafe) await expect(service.startLocalImport(input)).rejects.toMatchObject({ status: 400 });
    expect(await stagedJobs()).toEqual([]);
  });

  it("bounds streaming uploads and wall time, and unlinks partially written private staging", async () => {
    const { service, staging, stagedJobs } = await createService({ maxUploadBytes: 80, timeoutMs: 900 });
    const stream = new PassThrough();
    const accepted = service.startUpload(stream, "导出.xml");
    const timeout = expect(accepted).rejects.toMatchObject({ status: 408 });
    stream.write("<HealthData>");
    await vi.waitFor(async () => {
      const [id] = await stagedJobs();
      expect(id).toBeTruthy();
      const jobDir = path.join(staging, id!);
      const file = path.join(jobDir, "input.xml");
      expect((await stat(jobDir)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await readFile(file)).toString()).toBe("<HealthData>");
    }, { interval: 5 });
    await timeout;
    stream.end();
    expect(await stagedJobs()).toEqual([]);
    await expect(service.startUpload(Readable.from([Buffer.alloc(81)]))).rejects.toMatchObject({ status: 413 });
    expect(await stagedJobs()).toEqual([]);
  });

  it("cancels active workers and in-flight uploads on clear, purging job details and all staged files", async () => {
    const { service, stagedJobs, upload } = await createService();
    const previous = await upload(sample);
    const active = await service.startUpload(Readable.from([Buffer.from("<HealthData>" + steps.repeat(2000) + "</HealthData>")]));
    await expect(service.clearAll(5)).rejects.toMatchObject({ status: 409 });
    expect((await service.clearAll(0)).clearEpoch).toBe(1);
    expect(service.getImportJob(active.jobId)).toMatchObject({ status: "cancelled" });
    expect(service.getImportJob(previous.jobId)).toBeUndefined();
    expect(service.getStatus()).toMatchObject({ totalDays: 0, sources: [] });
    expect(service.getStatus().importJob).toBeUndefined();
    expect(await stagedJobs()).toEqual([]);
    const stream = new PassThrough();
    const cancelled = expect(service.startUpload(stream)).rejects.toMatchObject({ status: 409 });
    stream.write("<HealthData>");
    await service.clearAll(1);
    await cancelled;
    stream.end();
    expect(await stagedJobs()).toEqual([]);
  });
});
