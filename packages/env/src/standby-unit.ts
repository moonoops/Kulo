import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { hasForbiddenPosixPermissions, isOwnerMismatch } from "./platform-fs.js";

const run = promisify(execFile);
const unavailable = () => new Error("无法确认设备在退出登录或重启后仍可运行 Kulo，请先检查用户服务。");
const conflict = () => new Error("备用主机服务已被其他配置占用，已保留原服务。");

/** Never direct a remote restart to another, independently installed Kulo host. */
export function headlessServiceName(installRoot: string): string {
  const id = path.basename(path.dirname(installRoot));
  return /^[A-Za-z0-9_-]{1,100}$/.test(id) &&
    path.resolve(installRoot) === path.join(os.homedir(), ".kulo", "standby-host", id, "runtime")
    ? `kulo-standby-${id}.service` : "kulo-host.service";
}

async function ctl(...args: string[]) {
  try {
    // A non-interactive SSH shell may omit the runtime directory even for a running user manager.
    let env = process.env;
    if (!env.XDG_RUNTIME_DIR && process.getuid) {
      const dir = `/run/user/${process.getuid()}`, st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (st?.isDirectory() && !isOwnerMismatch(st) && !hasForbiddenPosixPermissions(st)) env = { ...env, XDG_RUNTIME_DIR: dir };
    }
    const { stdout } = await run("systemctl", ["--user", ...args], { env, timeout: 15_000, maxBuffer: 16_384 });
    return stdout.trim();
  } catch (cause) {
    // Some systemctl versions return nonzero even when 'show' reported
    // the requested unit's not-found state. Never assume a failed bus is empty.
    const output = (cause as { stdout?: unknown }).stdout;
    if (args[0] === "show" && typeof output === "string" && /^LoadState=not-found$/m.test(output)) return output.trim();
    throw new Error("设备的用户服务未能完成操作，请检查后重试。", { cause });
  }
}

async function requireLinger() {
  if (process.platform !== "linux" || !process.getuid) throw unavailable();
  const result = await run("loginctl", ["show-user", String(process.getuid()), "--property=Linger", "--value"], { timeout: 8_000 })
    .catch(() => { throw unavailable(); });
  if (result.stdout.trim() !== "yes") throw unavailable();
}

/** Unit files live only in the private transaction directory. systemctl links them into the user manager. */
export class StandbyUnit {
  readonly #name: string;
  readonly #file: string;
  readonly #argRoot: string;
  constructor(root: string) {
    this.#name = headlessServiceName(path.join(root, "runtime"));
    if (this.#name === "kulo-host.service") throw conflict();
    this.#file = path.join(root, this.#name);
    this.#argRoot = `%h/.kulo/standby-host/${path.basename(root)}`;
  }

  #body(candidate: boolean): string {
    const base = this.#argRoot;
    const args = `"${base}/runtime/current/bin/kulo-host" --data-dir "${base}/data"` +
      (candidate ? ` --standby-candidate "${base}/candidate.json"` : "");
    return [
      "[Unit]", "Description=Kulo standby host", "",
      "[Service]", "Type=exec", "UMask=0077", `WorkingDirectory=${base}`, `ExecStart=${args}`, "Restart=always", "RestartSec=5s", "",
      "[Install]", "WantedBy=default.target", "",
    ].join("\n");
  }

  #contents(): "candidate" | "normal" | undefined {
    const st = fs.lstatSync(this.#file, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isFile() || isOwnerMismatch(st) || hasForbiddenPosixPermissions(st) || st.size > 4096) throw conflict();
    const text = fs.readFileSync(this.#file, "utf8");
    if (text === this.#body(true)) return "candidate";
    if (text === this.#body(false)) return "normal";
    throw conflict();
  }

  async #status() {
    const text = await ctl("show", "--all", "--property=LoadState,ActiveState,UnitFileState,MainPID,FragmentPath", this.#name);
    const fields = new Map(text.split("\n").map(line => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    if (fields.get("LoadState") === "not-found" && !fields.get("FragmentPath")) return;
    const fragment = fields.get("FragmentPath");
    if (!fragment || !this.#contents() || fs.realpathSync(fragment) !== fs.realpathSync(this.#file)) throw conflict();
    return fields;
  }

  async preflight() {
    await requireLinger();
    if (this.#contents() || await this.#status()) throw conflict();
  }

  async start() {
    await requireLinger();
    const state = await this.#status();
    if (this.#contents() === "normal") throw conflict();
    if (!this.#contents()) fs.writeFileSync(this.#file, this.#body(true), { mode: 0o600, flag: "wx" });
    if (state?.get("UnitFileState") !== "enabled") await ctl("enable", this.#file);
    if ((await this.#status())?.get("UnitFileState") !== "enabled") throw unavailable();
    await ctl("start", this.#name);
    await this.check();
  }

  async check(expectedPid?: number) {
    await requireLinger();
    const s = await this.#status();
    if (s?.get("LoadState") !== "loaded" || s.get("UnitFileState") !== "enabled" ||
        s.get("ActiveState") !== "active" || !(Number(s.get("MainPID")) > 1) ||
        (expectedPid !== undefined && Number(s.get("MainPID")) !== expectedPid)) throw unavailable();
  }

  async stop() {
    const state = await this.#status();
    if (state) {
      // Do not let a candidate kill itself midway through restoring its predecessor.
      if (Number(state.get("MainPID")) === process.pid) throw conflict();
      await ctl("stop", this.#name);
      if (await this.#status()) await ctl("disable", this.#name);
    }
    if (this.#contents()) fs.unlinkSync(this.#file);
  }

  async finalize() {
    await this.check();
    if (this.#contents() === "candidate") {
      const tmp = `${this.#file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, this.#body(false), { mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, this.#file);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    // Reload without restarting: the newly registered host already owns the relay.
    await ctl("daemon-reload");
    await this.check();
  }
}
