import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DevicePeerConfig } from "@kulo/protocol";
import { readPeerConfig, savePeerConfig } from "../packages/env/src/peer-config.js";
import { discoverDevicePeer } from "../packages/env/src/peer-runtime-owner.js";
import { StandbyService } from "../packages/env/src/standby-service.js";
import { headlessServiceName } from "../packages/env/src/standby-unit.js";

const j = path.join, platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const device = "ssh-fixture", hub = "hub-fixture", op = "fixture-standby-op";
const service = () => new StandbyService(op, device, hub);
const name = "kulo-standby-" + op + ".service";

// Use the real peer ownership challenge over loopback, with no tasks or Hub.
// The same fixture entry can be restarted by the actual rollback code.
const entry = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { claimDevicePeer } from ${JSON.stringify(new URL("../packages/env/dist/peer-runtime-owner.js", import.meta.url).href)};
const file = process.argv.at(-1);
const owner = claimDevicePeer(JSON.parse(fs.readFileSync(file)), file);
const pid = path.join(path.dirname(file),"peer.pid");
const server = http.createServer((req,res) => {
  const ok = owner.proveLocalIdentity(req,res,{role:"joined",ready:true});
  res.writeHead(ok ? 200 : 403).end();
});
server.listen(0,"127.0.0.1",() => {
  fs.writeFileSync(pid,String(process.pid),{mode:0o600});
  owner.publish(server.address());
  process.send?.("ready");
});
process.once("SIGTERM",() => {
  owner.close();
  if (fs.readFileSync(pid,"utf8") === String(process.pid)) fs.unlinkSync(pid);
  process.exit(0);
});
`;

const manager = `#!/bin/sh
set -eu
[ "$1" = '--user' ] || exit 1
echo "$2" >> "$HOME/commands"
case "$2" in
  show)
    if [ ! -f "$HOME/link" ]; then echo LoadState=not-found; exit 4; fi
    read -r fragment < "$HOME/link"
    echo "FragmentPath=$fragment"
    echo LoadState=loaded
    echo "UnitFileState=$TEST_ENABLED"
    if [ -f "$HOME/active" ]; then echo ActiveState=active; echo MainPID="$TEST_MAIN_PID"; else echo ActiveState=inactive; fi ;;
  enable) echo "$3" > "$HOME/link" ;;
  start) [ -f "$HOME/link" ] && : > "$HOME/active" ;;
  stop) /bin/rm -f "$HOME/active" ;;
  disable) /bin/rm -f "$HOME/link" ;;
  daemon-reload) exit 0 ;;
  *) exit 1 ;;
esac
`;

describe.skipIf(process.platform === "win32")("SSH standby user service and rollback", () => {
  let home: string, cfg: DevicePeerConfig, profile: string, peerPid: string, peer: string;
  let old: ChildProcess | undefined;
  const write = (file: string, content: string, mode = 0o600) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode });
  };
  const launch = async () => {
    old = spawn(process.execPath, [peer, "start", "--config", profile], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    await Promise.race([
      once(old, "message"),
      once(old, "exit").then(() => { throw new Error("fixture did not launch"); }),
    ]);
  };
  const fakeInstall = (s: StandbyService) => {
    write(j(s.installRoot, "releases/version/bin/kulo-host"), "#!/bin/sh\nexit 1\n", 0o700);
    fs.symlinkSync("releases/version", j(s.installRoot, "current"));
    return j(s.installRoot, "current/bin/kulo-host");
  };
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(j(os.tmpdir(), "kulo-standby-service-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", home); // Never invoke the real service manager.
    vi.stubEnv("TEST_LINGER", "yes");
    vi.stubEnv("TEST_ENABLED", "enabled");
    vi.stubEnv("TEST_MAIN_PID", "200000");
    Object.defineProperty(process, "platform", { value: "linux" });
    write(j(home, "systemctl"), manager, 0o700);
    write(j(home, "loginctl"), '#!/bin/sh\n[ "$1" = show-user ] || exit 1\necho "$TEST_LINGER"\n', 0o700);
    write(j(home, ".config/Kulo/peer/connection.json"), "desktop");
    write(j(home, ".config/systemd/user/kulo-host.service"), "other unit");
    profile = j(home, ".kulo/connection.json");
    peer = j(home, ".kulo/runtime/peer.mjs");
    peerPid = j(home, ".kulo/peer.pid");
    cfg = {
      version: 1, deviceId: device, hubId: hub, name: "server", hubUrl: "http://127.0.0.1:23232",
      clientToken: "client-fixture", envToken: "env-fixture", rootDir: j(home, "work"),
      publicAccess: { enabled: true, port: 44555, allowRelay: true },
    };
    savePeerConfig(cfg, profile);
    write(peer, entry);
  });
  afterEach(async () => {
    try {
      if (old && old.exitCode === null && old.signalCode === null) {
        const stopped = once(old, "exit");
        old.kill("SIGTERM");
        await stopped;
      }
      const restarted = await discoverDevicePeer(cfg, undefined, profile, 2_000);
      if (restarted) {
        process.kill(restarted.status.pid, "SIGTERM");
        await vi.waitFor(() => expect(fs.existsSync(peerPid)).toBe(false));
      }
      expect(fs.readFileSync(j(home, ".config/Kulo/peer/connection.json"), "utf8")).toBe("desktop");
      expect(fs.readFileSync(j(home, ".config/systemd/user/kulo-host.service"), "utf8")).toBe("other unit");
    } finally {
      old = undefined;
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not change permissions or touch services if lingering or user manager is unavailable", async () => {
    const s = service();
    vi.stubEnv("TEST_LINGER", "no");
    await expect(s.prepare()).rejects.toThrow("退出登录");
    expect(fs.existsSync(j(home, "commands"))).toBe(false);
    vi.stubEnv("TEST_LINGER", "yes");
    fs.unlinkSync(j(home, "systemctl"));
    await expect(s.prepare()).rejects.toThrow("用户服务");
    await s.rollback();
    expect(s.phase).toBeUndefined();
    expect(readPeerConfig(profile)).toEqual(cfg);
  });

  it("rejects wrong Hub, path traversal and a foreign unit without stopping it", async () => {
    expect(() => new StandbyService("../x", device, hub)).toThrow();
    await expect(new StandbyService(op, device, "other").prepare()).rejects.toThrow("配对");
    write(j(home, "link"), j(home, ".config/systemd/user/kulo-host.service") + "\n");
    await expect(service().prepare()).rejects.toThrow("占用");
    await service().rollback();
    expect(fs.readFileSync(j(home, "commands"), "utf8").trim()).toBe("show");
    expect(readPeerConfig(profile)).toEqual(cfg);
  });

  it("never signals a pid from a stale file or follows a foreign transaction directory", async () => {
    await launch();
    write(peerPid, "1");
    await expect(service().prepare()).rejects.toThrow("配对");
    write(peerPid, String(old!.pid));
    fs.symlinkSync(j(home, ".config"), j(home, ".kulo/standby-host"));
    await expect(service().prepare()).rejects.toThrow("占用");
    expect(old!.exitCode).toBeNull();
  });

  it("requires enabled supervision throughout and rolls back before handoff without restarting the relay", async () => {
    await launch();
    const s = service();
    await s.prepare();
    await s.start(fakeInstall(s));
    expect(service().phase).toBe("candidate");
    await expect(s.retire()).rejects.toThrow("重启");
    expect(service().phase).toBe("candidate");
    vi.stubEnv("TEST_ENABLED", "enabled-runtime");
    await expect(s.check()).rejects.toThrow("重启");
    await service().rollback();
    expect(service().phase).toBe("rolled-back");
    expect(fs.existsSync(s.installRoot)).toBe(false);
    expect(fs.existsSync(j(home, "active"))).toBe(false);
    expect((await discoverDevicePeer(cfg, undefined, profile))?.status.pid).toBe(old!.pid);
    expect(readPeerConfig(profile)?.publicAccess).toEqual(cfg.publicAccess);
  });

  it("cleans a stopped download for this operation only and never removes a later pairing", async () => {
    await launch();
    const s = service();
    await s.prepare();
    const part = j(s.root, ".standby-install-aZ1200");
    write(j(part, "archive.part"), "unfinished");
    write(j(s.root, "user-data", "other"), "unrelated");
    savePeerConfig({ ...cfg, deviceId: "replacement" }, profile);
    await expect(s.rollback()).rejects.toThrow("配对");
    expect(readPeerConfig(profile)?.deviceId).toBe("replacement");
    savePeerConfig(cfg, profile);
    await s.rollback();
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(j(s.root, "user-data", "other"))).toBe(true);
    expect(old!.exitCode).toBeNull();
  });

  it("retains the relay pairing when restoring a retired legacy peer after an interrupted commit", async () => {
    await launch();
    const s = service();
    await s.prepare();
    await s.start(fakeInstall(s));
    vi.stubEnv("TEST_MAIN_PID", String(process.pid));
    await service().retire();
    expect(old!.exitCode).toBe(0);
    expect(service().phase).toBe("retired");
    vi.stubEnv("TEST_MAIN_PID", "200000");
    await service().rollback();
    const revived = await discoverDevicePeer(cfg, undefined, profile);
    expect(revived?.status.ready).toBe(true);
    expect(revived?.status.pid).not.toEqual(old!.pid);
    expect(readPeerConfig(profile)).toEqual(cfg);
    await service().rollback();
    expect((await discoverDevicePeer(cfg, undefined, profile))?.status.pid).toBe(revived?.status.pid);
  });

  it("handles a peer that already consumed 4010 and persists the normal next boot without a service restart", async () => {
    await launch();
    const s = service();
    expect((await s.prepare()).publicAccess).toEqual(cfg.publicAccess);
    await s.start(fakeInstall(s));
    const unitFile = j(s.root, name), text = () => fs.readFileSync(unitFile, "utf8");
    expect(headlessServiceName(s.installRoot)).toBe(name);
    expect(headlessServiceName(j(home, "standby-host", op, "runtime"))).toBe("kulo-host.service");
    expect(text()).toContain("--standby-candidate");
    expect(text()).toContain("WorkingDirectory=%h/.kulo/standby-host/" + op);
    expect(text()).not.toContain(cfg.clientToken);
    const stopped = once(old!, "exit");
    old!.kill("SIGTERM");
    await stopped;
    vi.stubEnv("TEST_MAIN_PID", String(process.pid));
    await s.retire();
    const hosted = j(s.dataDir, "peer/connection.json");
    savePeerConfig(cfg, hosted);
    await expect(service().finalize()).rejects.toThrow("记录");
    savePeerConfig({
      ...cfg, envToken: "rotated-fixture", standby: { enabled: true, publicKey: "a".repeat(43), syncToken: "b".repeat(32) },
    }, hosted);
    await service().finalize();
    await service().finalize();
    expect(service().phase).toBe("finalized");
    expect(text()).not.toContain("--standby-candidate");
    expect(text()).toContain("--data-dir");
    expect(readPeerConfig(profile)).toBeNull();
    expect(readPeerConfig(hosted)?.publicAccess).toEqual(cfg.publicAccess);
    await expect(service().rollback()).rejects.toThrow();
    const commands = fs.readFileSync(j(home, "commands"), "utf8").trim().split("\n");
    expect(commands.filter(x => x !== "show")).toEqual(["enable", "start", "daemon-reload"]);
    expect(fs.statSync(j(s.root, "service.json")).mode & 0o077).toBe(0);
  });
});
