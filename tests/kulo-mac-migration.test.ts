import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readStateMarker } from "@kulo/recovery";
import { checkMigrationMarker, withMigrationCopies } from "../scripts/verify-mac-migration.mjs";

type Workspace = {
  root: string;
  begin: () => <T>(verify: (profile: string) => T) => Promise<Awaited<T>>;
};

it("keeps the last accepted copy across a child exit, then rolls back from the latest data", async () => {
  let directory = "";
  await withMigrationCopies(async ({ root, begin }: Workspace) => {
    directory = root;
    const stage = begin();
    const record = (profile: string) => join(profile, "chat");
    const initial = await stage(profile => {
      fs.writeFileSync(record(profile), "first");
      return profile;
    });
    await expect(stage(profile => {
      execFileSync(process.execPath, ["-e", 'require("node:fs").appendFileSync("chat"," partial");process.exit(23)'],
        { cwd: profile, stdio: "ignore" });
    })).rejects.toMatchObject({ status: 23 });
    expect(fs.existsSync(initial)).toBe(false);
    await stage(profile => {
      expect(profile).toBe(initial); // The simulated device key store is scoped to this path.
      expect(fs.readFileSync(record(profile), "utf8")).toBe("first");
      fs.appendFileSync(record(profile), " upgraded");
    });
    await expect(stage(async profile => {
      fs.unlinkSync(record(profile));
      throw new Error("rollback could not open the database");
    })).rejects.toThrow(/rollback/);
    await stage(profile => expect(fs.readFileSync(record(profile), "utf8")).toBe("first upgraded"));
  });
  expect(fs.existsSync(directory)).toBe(false);
});

it("refuses absent, invalid and too-new state before a writer runs and preserves the prior version", async () => {
  await withMigrationCopies(async ({ begin }: Workspace) => {
    const stage = begin(), api = { readStateMarker };
    const marker = (dir: string) => join(dir, "hub/state-version.json");
    await stage(dir => {
      fs.mkdirSync(join(dir, "hub"));
      fs.writeFileSync(marker(dir), JSON.stringify({ version: 4, preparedAt: 1 }));
    });
    for (const kind of ["absent", "invalid", "newer"]) {
      await expect(stage(dir => {
        if (kind === "absent") fs.unlinkSync(marker(dir));
        if (kind === "invalid") fs.writeFileSync(marker(dir), "{}");
        checkMigrationMarker(api, dir, 3);
      })).rejects.toThrow(kind);
    }
    await stage(dir => checkMigrationMarker(api, dir, 4));
  });
});

it("reads the recognized v2 and v3 backup markers on a v4 host without granting an old writer access to v4", async () => {
  await withMigrationCopies(async ({ begin }: Workspace) => {
    await begin()(profile => {
      const state = join(profile, "hub"), file = join(state, "state-version.json");
      fs.mkdirSync(state);
      for (const version of [2, 3, 4]) {
        const marker = { version, preparedAt: 1, backupFile: `backups/kulo-before-state-v${version}.sqlite` };
        fs.writeFileSync(file, JSON.stringify(marker));
        expect(readStateMarker(state, 4)).toEqual({ kind: "present", marker });
        if (version === 4) expect(readStateMarker(state, 3)).toEqual({ kind: "newer", version });
      }
      for (const backupFile of ["backups/kulo-before-state-v5.sqlite", "../kulo-before-state-v3.sqlite", "backups/kulo-before-state-v03.sqlite"]) {
        fs.writeFileSync(file, JSON.stringify({ version: 4, preparedAt: 1, backupFile }));
        expect(readStateMarker(state, 4).kind).toBe("invalid");
      }
    });
  });
});

it("does not share data between trials or promote a linked file", async () => {
  await withMigrationCopies(async ({ root, begin }: Workspace) => {
    const first = begin(), second = begin();
    const other = join(root, "other");
    fs.writeFileSync(other, "separate");
    await first(dir => fs.writeFileSync(join(dir, "note"), "initial"));
    await expect(first(dir => fs.linkSync(other, join(dir, "linked")))).rejects.toThrow(/private/);
    await first(dir => expect(fs.readdirSync(dir)).toEqual(["note"]));
    await second(dir => expect(fs.readdirSync(dir)).toEqual([]));
    expect(fs.readFileSync(other, "utf8")).toBe("separate");
  });
});
