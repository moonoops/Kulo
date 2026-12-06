import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertClosedLinks, copyTree, desktopRoot, finalizePackagedRelease, preparePackagedStage,
  readJson, resolveDesktopChannel, run, runPackagedSmokeTest, stageElectronApp,
  validateOutputDir, verifyPackagedBundle, withTempDir, writeExec, writeJson, writeSha256File,
} from "./payload.mjs";

const linuxAssetsDir = fileURLToPath(new URL("./linux", import.meta.url));
const LINUX_ASSETS = ["assets/kulo-tray-light.png", "assets/kulo-tray-dark.png"];
const hasTool = (cmd, args = ["--version"]) => run(cmd, args, { timeout: 5_000 }).then(() => true, () => false);

async function writeTemplate(srcName, dest, replacements, exec = false) {
  let content = await fs.readFile(path.join(linuxAssetsDir, srcName), "utf8");
  for (const [from, to] of replacements) content = content.replaceAll(from, to);
  if (exec) await writeExec(dest, content);
  else await fs.writeFile(dest, content, { mode: 0o644 });
}

export const renderLinuxCliWrapper = (installDir, appBinaryName) => [
  "#!/bin/sh", "set -eu", `KULO_INSTALL_DIR="${installDir}"`,
  'KULO_NODE="$KULO_INSTALL_DIR/resources/runtime/node"',
  'KULO_CLI="$KULO_INSTALL_DIR/resources/app/node_modules/@kulo/cli/dist/bin.js"',
  'if [ "$#" -gt 0 ]; then', '  case "$1" in',
  "    host|hub|dev|open|join|env|chat|version|-v|--version|help|-h|--help)",
  '      exec "$KULO_NODE" "$KULO_CLI" "$@"', "      ;;", "  esac", "fi",
  `exec "$KULO_INSTALL_DIR/${appBinaryName}" "$@"`, "",
].join("\n");

export const renderLinuxRuntimeHostWrapper = () => [
  "#!/bin/sh", "set -eu",
  'ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
  'exec "$ROOT_DIR/runtime/node" "$ROOT_DIR/app/node_modules/@kulo/cli/dist/headless-host.js" "$@"', "",
].join("\n");

export async function verifyLinuxApp(bundleDir, opts = {}) {
  const target = opts.appName && opts.appId ? opts : resolveDesktopChannel({ channel: opts.channel });
  return verifyPackagedBundle(bundleDir, {
    platform: "linux", resourcesRel: "resources", executableRel: target.appName, extraFiles: LINUX_ASSETS,
  });
}

export async function packageLinuxRuntime(opts = {}) {
  if (process.platform !== "linux") throw new Error("当前 Linux 无头运行时打包仅支持在 Linux 上运行。");
  const { channel, appName, appId } = resolveDesktopChannel({ channel: opts.channel });
  const output = validateOutputDir(opts.outputDir, "运行时产物目录无效。");
  await fs.mkdir(output, { recursive: true });
  return withTempDir("kulo-linux-runtime-", async (tmp) => {
    const version = (await readJson(path.join(desktopRoot, "package.json"))).version;
    const rootName = `Kulo-Runtime-${version}-linux-${process.arch}`;
    const root = path.join(tmp, rootName);
    const appDir = path.join(root, "app"), runtimeDir = path.join(root, "runtime"), binDir = path.join(root, "bin");
    await fs.mkdir(binDir, { recursive: true });
    const { nodePath, releaseOptions } = await preparePackagedStage(appDir, runtimeDir, {
      platform: "linux", channel, appId, updateTrustFile: opts.updateTrustFile,
      requireConnector: opts.requireConnector, verifyConnectorManifest: opts.verifyConnectorManifest,
      archiveSource: false, extraBundle: { kind: "headless-runtime" },
    });
    const pkgPath = path.join(appDir, "package.json");
    await writeJson(pkgPath, { ...(await readJson(pkgPath)), productName: appName, kuloChannel: channel });
    await finalizePackagedRelease(appDir, runtimeDir, releaseOptions);
    await writeExec(path.join(binDir, "kulo-host"), renderLinuxRuntimeHostWrapper());
    await fs.symlink("../runtime/kulo-rescue", path.join(binDir, "kulo-rescue"));
    await assertClosedLinks(root);
    await runPackagedSmokeTest(nodePath, appDir, runtimeDir, { platform: "linux" });
    const archivePath = path.join(output, `${rootName}.tar.gz`);
    await fs.rm(archivePath, { force: true });
    await run("tar", ["-czf", archivePath, "-C", tmp, rootName], { maxBuffer: 8 * 1024 * 1024 });
    await writeSha256File(archivePath);
    console.log(`已构建 Linux 无头运行时：${archivePath}`);
    return archivePath;
  });
}

async function buildDebPackage(bundleDir, { channel, appName, version, output }) {
  const pkgName = channel === "release" ? "kulo" : "kulo-dev";
  const installDir = channel === "release" ? "/opt/Kulo" : "/opt/Kulo-Dev";
  const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : undefined;
  if (!arch) throw new Error(`不支持的 Linux Debian 架构：${process.arch}`);
  return withTempDir("kulo-deb-stage-", async (staging) => {
    const dirs = [
      path.dirname(path.join(staging, installDir.slice(1))), "usr/bin",
      "usr/share/applications", "usr/share/icons/hicolor/512x512/apps", "etc/apparmor.d", "DEBIAN",
    ].map((d) => (path.isAbsolute(d) ? d : path.join(staging, d)));
    await Promise.all(dirs.map((d) => fs.mkdir(d, { recursive: true })));
    await copyTree(bundleDir, path.join(staging, installDir.slice(1)));
    await writeExec(path.join(staging, "usr/bin", pkgName), renderLinuxCliWrapper(installDir, appName));
    await writeTemplate("kulo.desktop", path.join(staging, "usr/share/applications", `${pkgName}.desktop`),
      [["@APP_NAME@", appName], ["/usr/bin/kulo", `/usr/bin/${pkgName}`], ["Icon=kulo", `Icon=${pkgName}`]]);
    await fs.copyFile(
      path.join(desktopRoot, "assets/kulo-icon.png"),
      path.join(staging, "usr/share/icons/hicolor/512x512/apps", `${pkgName}.png`),
    );
    await writeTemplate("apparmor.profile", path.join(staging, "etc/apparmor.d", pkgName), [
      ['profile kulo "/opt/Kulo/{Kulo,resources/runtime/node}"', `profile ${pkgName} "${installDir}/{${appName},resources/runtime/node}"`],
      ["<local/kulo>", `<local/${pkgName}>`],
    ]);
    const control = [
      `Package: ${pkgName}`, `Version: ${version}`, "Section: utils", "Priority: optional",
      `Architecture: ${arch}`, "Maintainer: Kulo <maintainers@kulo.local>",
      "Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0",
      "Recommends: bubblewrap, libsecret-tools", `Description: ${appName} — Self-hosted personal SuperAgent`, "",
    ].join("\n");
    await fs.writeFile(path.join(staging, "DEBIAN/control"), control, { mode: 0o644 });
    for (const s of ["postinst", "postrm"]) {
      await writeTemplate(s, path.join(staging, "DEBIAN", s), [["/etc/apparmor.d/kulo", `/etc/apparmor.d/${pkgName}`]], true);
    }
    const debPath = path.join(output, `${appName.replace(/\s+/g, "-")}-${version}-linux-${arch}.deb`);
    await fs.rm(debPath, { force: true });
    await run("dpkg-deb", ["--build", "--root-owner-group", staging, debPath], { maxBuffer: 8 * 1024 * 1024 });
    await writeSha256File(debPath);
    console.log(`已生成 Linux Debian 安装包：${debPath}`);
    return debPath;
  });
}

async function buildAppImage(bundleDir, { appName, version, output }) {
  const tool = process.env.KULO_APPIMAGETOOL_PATH ?? "appimagetool";
  if (!await hasTool(tool)) return undefined;
  return withTempDir("kulo-appimage-stage-", async (staging) => {
    const slug = appName.replace(/\s+/g, "-"), appDir = path.join(staging, `${slug}.AppDir`);
    await copyTree(bundleDir, path.join(appDir, "usr/lib/kulo"));
    await fs.copyFile(path.join(desktopRoot, "assets/kulo-icon.png"), path.join(appDir, "kulo.png"));
    await writeTemplate("kulo.desktop", path.join(appDir, "kulo.desktop"), [["@APP_NAME@", appName], ["/usr/bin/kulo", "AppRun"]]);
    await writeExec(
      path.join(appDir, "AppRun"),
      `#!/bin/sh\nset -eu\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/usr/lib/kulo/${appName}" "$@"\n`,
    );
    const outPath = path.join(output, `${slug}-${version}-linux-${process.arch}.AppImage`);
    await fs.rm(outPath, { force: true });
    const env = { ...process.env, ARCH: process.arch === "arm64" ? "aarch64" : "x86_64" };
    await run(tool, [appDir, outPath], { env, maxBuffer: 8 * 1024 * 1024 });
    await writeSha256File(outPath);
    console.log(`已生成 Linux AppImage：${outPath}`);
    return outPath;
  });
}

export async function packageLinuxApp(opts = {}) {
  if (process.platform !== "linux") throw new Error("当前 Linux 打包仅支持在 Linux 上运行。");
  if (opts.runtimeOnly) return packageLinuxRuntime(opts);
  return stageElectronApp({
    platform: "linux", options: opts, tempPrefix: "kulo-desktop-linux-", resourcesRel: "resources",
    packagerOptions: () => ({ icon: path.join(desktopRoot, "assets/kulo-icon.png") }),
    afterFinalize: async ({ bundle: bundleDir, output, manifest, appName, channel }) => {
      await verifyLinuxApp(bundleDir, { channel });
      console.log(`已构建 Linux 桌面应用：${bundleDir}（通道：${channel}）`);
      let debPath;
      if (await hasTool("dpkg-deb")) debPath = await buildDebPackage(bundleDir, { channel, appName, version: manifest.version, output });
      else if (opts.requireDeb) throw new Error("未检测到 dpkg-deb，无法构建 Linux .deb 安装包。");
      await buildAppImage(bundleDir, { appName, version: manifest.version, output });
      if (opts.includeRuntime !== false) await packageLinuxRuntime({ ...opts, outputDir: output });
      return debPath ?? bundleDir;
    },
  });
}
