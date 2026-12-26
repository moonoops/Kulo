import fs from "node:fs";
import path from "node:path";

// pnpm 12's extensionless bin is a shell downloader when install scripts are
// disabled. Resolve the matching platform package directly, even after deploy.
function invalid(): never {
  throw new Error("安装包内的 pnpm 工具链缺失、版本不匹配或路径越界。");
}

function packageAt(root: string, dir: string, name: string) {
  const real = fs.realpathSync(dir), rel = path.relative(root, real);
  if (!rel || rel.split(path.sep)[0] === ".." || path.isAbsolute(rel)) invalid();
  const file = path.join(real, "package.json"), st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 64 * 1024) invalid();
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (pkg?.name !== name) invalid();
  return { real, pkg };
}

function nativeBinary(file: string) {
  const header = Buffer.alloc(4), fd = fs.openSync(file, "r");
  try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
  if (process.platform === "win32") return header.toString("hex", 0, 2) === "4d5a";
  return header.readUInt32BE(0) === (process.platform === "darwin" ? 0xcffaedfe : 0x7f454c46);
}

function localPackageDir(parent: string, name: string, modules = path.dirname(parent)) {
  // Only nested and sibling installations are valid. Do not search NODE_PATH,
  // parent workspaces, or global installations for a missing platform package.
  const nested = path.join(parent, "node_modules", name);
  return fs.lstatSync(nested, { throwIfNoEntry: false }) ? nested : path.join(modules, name);
}

export function bundledPnpm(root: string, hubDir: string, node: string) {
  root = fs.realpathSync(root);
  const hub = packageAt(root, hubDir, "@kulo/hub");
  // Source workspaces use packages/hub. Deployed @kulo/hub is itself scoped.
  const modules = hub.real === path.join(root, "packages/hub") ? path.join(root, "node_modules") : path.dirname(path.dirname(hub.real));
  const pm = packageAt(root, localPackageDir(hub.real, "pnpm", modules), "pnpm");
  const { version, bin, optionalDependencies } = pm.pkg;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) ||
    hub.pkg.dependencies?.pnpm !== version) invalid();
  const entry = typeof bin === "string" ? bin : bin?.pnpm;
  if (version.startsWith("11.")) {
    if (typeof entry !== "string" || !/^bin\/pnpm\.[cm]?js$/.test(entry)) invalid();
    const target = path.join(pm.real, entry);
    if (!fs.lstatSync(target).isFile() || fs.realpathSync(target) !== target) invalid();
    return { command: node, prefixArgs: [target], version };
  }
  const win = process.platform === "win32";
  if (!version.startsWith("12.") ||
    (entry !== "pnpm" && !(win && entry === "pnpm.exe"))) invalid();
  const musl = process.platform === "linux" && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
  const name = "@pnpm/exe." + process.platform + "-" + process.arch + (musl ? "-musl" : "");
  if (optionalDependencies?.[name] !== version) invalid();
  const native = packageAt(root, localPackageDir(pm.real, name), name);
  const command = path.join(native.real, win ? "pnpm.exe" : "pnpm");
  if (native.pkg.version !== version || !fs.lstatSync(command).isFile() || !nativeBinary(command)) invalid();
  fs.accessSync(command, fs.constants.X_OK);
  // A bare invocation may fetch a package-manager mirror entry even for the
  // correct version. Callers check the source pin before using the local binary.
  return { command, prefixArgs: ["with", "current"], version };
}

export function checkPnpmPin(sourceRoot: string, version: string) {
  const { packageManager } = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
  if (typeof packageManager !== "string" || packageManager.split("+")[0] !== "pnpm@" + version) invalid();
}
