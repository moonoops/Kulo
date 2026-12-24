import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { prepareSorter } from "../packages/hub/src/assistant-sorter-input.js";
import { HomeAssistantSentinel, normalizeHaSentinelConfig } from "../packages/hub/src/connectors/ha-sentinel.js";
import { openDatabase, registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { createArchive, unpackArchive } from "../packages/hub/src/data-archive.js";
import { discardKeys, exportKey } from "../packages/hub/src/data-key.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const image = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("test-camera-version")]);
const ref = "hasnap_0123456789abcdef12345678.jpg";
const plain = (s: string) => s;
const day = 86_400_000;
function openLedger(dir: string, rawBodyTtlMs?: number) {
  const ledger = new AssistantLedger({ stateDir: dir, rawBodyTtlMs });
  registerCleanup(() => ledger.close());
  return ledger;
}
function camera(dir: string, ledger: AssistantLedger) {
  let allowed = true;
  const events: ReturnType<typeof makeConnectorEvent>[] = [];
  const entity = { name: "门口", state: "off", entityId: "binary_sensor.entry", domain: "binary_sensor", attributes: {} };
  const config = () => normalizeHaSentinelConfig({
    visionCameraAllowlist: allowed ? ["camera.entry"] : [],
    doorwayTriggers: [{ triggerEntityId: entity.entityId, cameraEntityId: "camera.entry", onlyWhenAwayOrNight: false }],
  });
  const fetchImage = vi.fn().mockResolvedValue({ bytes: image, mimeType: "image/jpeg" });
  const vision = vi.fn().mockResolvedValue(JSON.stringify({ verdict: "alert", label: "门口有人", summary: "门口有人逗留", confidence: "high" }));
  const sentinel = new HomeAssistantSentinel({
    stateDir: dir, ledger, getConfig: async () => config(), listEntities: () => [], isStale: () => false,
    isWsConnected: () => true, fetchCameraSnapshot: fetchImage, completeVisionJson: vision,
    onEvent: (ev) => events.push(ev),
  });
  registerCleanup(() => sentinel.close());
  return {
    sentinel, fetchImage, vision, revoke: () => { allowed = false; }, events,
    async trigger() {
      sentinel.onEntityChanged(entity, { ...entity, state: "on" });
      await sentinel.waitIdle();
    },
  };
}
const event = (nativeEventId: string, snapshotRef = ref) => makeConnectorEvent({
  nativeEventId, appId: "home-assistant", title: "门口告警", body: "门口有人逗留", appLabel: "智能家居", snapshotRef,
});
const batch = (...events: ReturnType<typeof makeConnectorEvent>[]) => makeConnectorBatch({ events, driverId: "home-assistant" });

describe("assistant event attachment history", () => {
  it("restores the original camera version after 91 days through Kulo's protected backup and restore", async () => {
    const dir = useTempDir("kulo-ha-archive-"), stage = useTempDir("kulo-ha-backup-"), restored = useTempDir("kulo-ha-restore-");
    const keys = { data: randomBytes(32), recovery: randomBytes(32), saved: true };
    const release = registerDataKey(dir, keys.data);
    registerCleanup(() => { release(); discardKeys(keys); });
    const main = openDatabase(path.join(dir, "kulo.sqlite"));
    main.exec("CREATE TABLE test(x INTEGER)");
    main.close();
    const ledger = openLedger(dir), source = camera(dir, ledger);
    await source.trigger();
    const captured = source.events[0]!;
    expect(captured.snapshotRef).toMatch(/^hasnap_[a-f0-9]{24}\.jpg$/);
    const now = Date.now(), { inserted } = await ledger.ingestBatch("local", batch(captured), plain, now);
    expect(inserted[0]!.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(source.sentinel.snapshotDir, captured.snapshotRef!))).toBe(false);
    await ledger.recordDigest({
      appId: captured.appId, appLabel: captured.appLabel!, digest: captured.body, eventIds: [inserted[0]!.id],
      category: "security", situationKey: "entry", createdAt: now, disposition: "archive", urgency: "normal",
    }, plain, { policyVersion: "baseline", modelVersion: "model", reason: "model", startedAt: now, suggested: "remind", title: captured.title });
    for (const days of [15, 31, 91]) expect(await ledger.pruneExpiredBodies(now + days * day)).toBe(0);
    const file = await createArchive(dir, stage, keys, new AbortController().signal);
    await ledger.close();
    expect(fs.readFileSync(file).includes(image)).toBe(false);
    const fileKey = exportKey(keys.recovery);
    const copyKeys = await unpackArchive(file, restored, fileKey);
    fileKey.fill(0);
    const releaseRestored = registerDataKey(restored, copyKeys.data);
    registerCleanup(() => { releaseRestored(); discardKeys(copyKeys); });
    const copy = openLedger(restored);
    expect(await copy.sorterHistory()).toMatchObject([{
      outcome: "suppressed", decision: { reason: "model", modelVersion: "model" },
      events: [{ body: captured.body, snapshotVersion: inserted[0]!.snapshotVersion, snapshotRef: captured.snapshotRef }],
    }]);
    expect(camera(restored, copy).sentinel.readTemporarySnapshot(captured.snapshotRef!)).toEqual({
      bytes: image, fileName: captured.snapshotRef, mimeType: "image/jpeg",
    });
  });

  it("upgrades v4 originals once, refuses external links and respects an explicit TTL", async () => {
    const dir = useTempDir("kulo-ha-migrate-"), files = path.join(dir, "assistant-snapshots");
    fs.mkdirSync(files);
    const original = path.join(files, ref), link = ref.replace(/0/g, "e"), removed = ref.replace(/0/g, "c");
    const outsideFile = path.join(dir, "unrelated.jpg");
    fs.writeFileSync(original, image);
    fs.writeFileSync(outsideFile, image);
    fs.symlinkSync(outsideFile, path.join(files, link));
    fs.utimesSync(original, 1, 1);
    const db = new DatabaseSync(path.join(dir, "assistant.sqlite"));
    try {
      db.exec(`CREATE TABLE events(id TEXT PRIMARY KEY,env_id TEXT,driver_id TEXT,stream_id TEXT,source_epoch TEXT,
        native_event_id TEXT,event_version TEXT,app_id TEXT,app_label TEXT,title TEXT,subtitle TEXT,body TEXT,
        occurred_at INTEGER,received_at INTEGER,body_pruned_at INTEGER,snapshot_ref TEXT,message_meta_json TEXT);
        CREATE TABLE digests(id TEXT PRIMARY KEY,created_at INTEGER,app_id TEXT,disposition TEXT,event_ids_json TEXT);
        CREATE TABLE assistant_dispatch(digest_id TEXT PRIMARY KEY,recognized_at INTEGER,decision_json TEXT,settled_at INTEGER,outcome TEXT);
        PRAGMA user_version=4;`);
      const add = db.prepare(`INSERT INTO events VALUES(?,'local','home-assistant','ha','old',?,'v1',
        'home-assistant','智能家居','门口',NULL,?,1,1,?,?,NULL)`);
      add.run("a", "a", "原始提醒", null, ref);
      add.run("b", "b", "缺少快照", null, link);
      add.run("c", "c", "", 2, removed);
    } finally { db.close(); }
    const ledger = openLedger(dir);
    const [first, second, lost] = await ledger.readEventsByIds(["a", "b", "c"], plain);
    expect(first?.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toMatchObject({ snapshotMissing: true });
    expect(lost).toMatchObject({ body: "", bodyPrunedAt: 2 });
    expect(fs.existsSync(original)).toBe(false);
    await ledger.close();
    const copy = openLedger(dir, 15 * day);
    expect(copy.readHaSnapshot(ref)?.bytes).toEqual(image);
    expect(copy.readHaSnapshot(link)).toBeUndefined();
    expect(await copy.pruneExpiredBodies(31 * day)).toBe(2);
    expect(copy.readHaSnapshot(ref)).toBeUndefined();
    expect(fs.readFileSync(outsideFile)).toEqual(image);
  });

  it("keeps critical home safety notifications mandatory even under a silent policy", async () => {
    const ledger = openLedger(useTempDir("kulo-ha-safety-"));
    const { inserted } = await ledger.ingestBatch("local", batch({ ...event("smoke"), body: "烟雾", title: "烟雾告警" }), plain);
    const prepared = prepareSorter(inserted, [], Date.now(), "全部静默");
    expect(prepared.parse(JSON.stringify({ digest: "无变化", disposition: "archive", urgency: "low" })))
      .toMatchObject({ title: "烟雾告警", disposition: "notify_brain", urgency: "high", category: "security" });
  });

  it("rejects snapshot references from other connectors and scrubs a recalled original", async () => {
    const dir = useTempDir("kulo-ha-withdraw-"), ledger = openLedger(dir);
    const id = ledger.stageHaSnapshot(image, "image/jpeg");
    const forged = makeConnectorBatch({ driverId: "macos-notifications", events: [event("forged", id)] });
    expect((await ledger.ingestBatch("remote", forged, plain)).inserted[0]!.snapshotRef).toBeUndefined();
    const real = event("camera", id);
    await ledger.ingestBatch("local", batch(real), plain);
    expect(ledger.readHaSnapshot(id)?.bytes).toEqual(image);
    await ledger.ingestBatch("local", batch({ ...real, eventVersion: "recalled", messageMeta: { deleted: true } }), plain);
    expect(ledger.readHaSnapshot(id)).toBeUndefined();
  });

  it("imports existing originals, marks unavailable files, and removes only the last attachment reference", async () => {
    const dir = useTempDir("kulo-ha-legacy-"), ledger = openLedger(dir), source = camera(dir, ledger);
    fs.mkdirSync(source.sentinel.snapshotDir);
    const original = path.join(source.sentinel.snapshotDir, ref), missing = ref.replace(/1/g, "f");
    fs.writeFileSync(original, image);
    fs.utimesSync(original, 1, 1);
    const { inserted } = await ledger.ingestBatch("local", batch(event("a"), event("b"), event("missing", missing)), plain);
    const [a, b, lost] = inserted;
    expect(a!.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(b!.snapshotVersion).toEqual(a!.snapshotVersion);
    expect(lost!.snapshotMissing).toBe(true);
    expect(fs.existsSync(original)).toBe(false);
    const hook = vi.fn().mockResolvedValue(undefined);
    ledger.setOnEventsDeleted(hook);
    await ledger.deleteEvents([a!.id]);
    expect(source.sentinel.readTemporarySnapshot(ref)?.bytes).toEqual(image);
    expect(hook).toHaveBeenLastCalledWith([a!.id]);
    await ledger.deleteEvents([b!.id]);
    expect(hook).toHaveBeenLastCalledWith([b!.id], [ref]);
    expect(source.sentinel.readTemporarySnapshot(ref)).toBeUndefined();
    await ledger.close();
    const db = new DatabaseSync(ledger.dbPath);
    try { expect(db.prepare("SELECT count(*) AS n FROM ha_snapshots").get()?.n).toBe(0); }
    finally { db.close(); }
  });

  it("blocks a revoked camera before sending the image or persisting a late model result", async () => {
    for (const phase of ["fetch", "vision"]) {
      const dir = useTempDir("kulo-ha-revoke-"), source = camera(dir, openLedger(dir));
      if (phase === "fetch") source.fetchImage.mockImplementationOnce(async () => {
        source.revoke(); return { bytes: image, mimeType: "image/jpeg" };
      });
      else source.vision.mockImplementationOnce(async () => {
        source.revoke(); return JSON.stringify({ verdict: "alert", label: "逗留", summary: "逗留", confidence: "high" });
      });
      await source.trigger();
      expect(source.vision).toHaveBeenCalledTimes(phase === "fetch" ? 0 : 1);
      expect(source.events.some((e) => e.snapshotRef || e.body.includes("逗留"))).toBe(false);
    }
  });
});
