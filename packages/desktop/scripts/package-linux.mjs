import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertClosedLinks, check, copyTree, desktopRoot, finalizeArchive, preparePackagedStage,
  readJson, resolveDesktopChannel, resolveTarget, run, runPackagedSmokeTest, slug,
  stageElectronApp, stampAndFinalize, validateOutputDir, verifyPackagedBundle, withTempDir, writeExec,
} from "./payload.mjs";

const linuxAssetsDir = fileURLToPath(new URL("./linux", import.meta.url));
const ICON = join(desktopRoot, "assets/kulo-icon.png");
const LINUX_ASSETS = ["assets/kulo-tray-light.png", "assets/kulo-tray-dark.png"];
const hasTool = (cmd, args = ["--version"]) => run(cmd, args, { timeout: 5_000 }).then(() => true, () => false);

async function writeTpl(srcName, dest, replacements, exec = false) {
  let text = await fs.readFile(join(linuxAssetsDir, srcName), "utf8");
  for (const [from, to] of replacements) text = text.replaceAll(from, to);
  if (exec) await writeExec(dest, text); else await fs.writeFile(dest, text, { mode: 0o644 });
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
  "#!/bin/sh", "set -eu", 'ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
  'exec "$ROOT_DIR/runtime/node" "$ROOT_DIR/app/node_modules/@kulo/cli/dist/headless-host.js" "$@"', "",
].join("\n");

export const verifyLinuxApp = (bundleDir, opts = {}) =>
  verifyPackagedBundle(bundleDir, {
    platform: "linux", resourcesRel: "resources", executableRel: resolveTarget(opts).appName, extraFiles: LINUX_ASSETS,
  });

export async function packageLinuxRuntime(opts = {}) {
  check(process.platform === "linux", "当前 Linux 无头运行时打包仅支持在 Linux 上运行。");
  const { channel, appName, appId } = resolveDesktopChannel({ channel: opts.channel });
  const output = validateOutputDir(opts.outputDir, "运行时产物目录无效。");
  await fs.mkdir(output, { recursive: true });
  return withTempDir("kulo-linux-runtime-", async (tmp) => {
    const version = (await readJson(join(desktopRoot, "package.json"))).version;
    const name = `Kulo-Runtime-${version}-linux-${process.arch}`, root = join(tmp, name);
    const appDir = join(root, "app"), rtDir = join(root, "runtime"), binDir = join(root, "bin");
    await fs.mkdir(binDir, { recursive: true });
    const { nodePath, releaseOptions } = await preparePackagedStage(appDir, rtDir, {
      ...opts, platform: "linux", channel, appId, archiveSource: false, extraBundle: { kind: "headless-runtime" },
    });
    await stampAndFinalize(appDir, rtDir, { appName, channel, releaseOptions });
    await writeExec(join(binDir, "kulo-host"), renderLinuxRuntimeHostWrapper());
    await fs.symlink("../runtime/kulo-rescue", join(binDir, "kulo-rescue"));
    await assertClosedLinks(root);
    await runPackagedSmokeTest(nodePath, appDir, rtDir, { platform: "linux" });
    const out = join(output, `${name}.tar.gz`);
    return finalizeArchive(out, "tar", ["-czf", out, "-C", tmp, name], {}, "已构建 Linux 无头运行时");
  });
}

async function buildDeb(bundleDir, { channel, appName, version, output }) {
  const pkg = channel === "release" ? "kulo" : "kulo-dev", dir = channel === "release" ? "/opt/Kulo" : "/opt/Kulo-Dev";
  const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : undefined;
  check(arch, `不支持的 Linux Debian 架构：${process.arch}`);
  return withTempDir("kulo-deb-stage-", async (stg) => {
    const p = (...x) => join(stg, ...x), rel = dir.slice(1);
    const dirs = [dirname(rel), "usr/bin", "usr/share/applications", "usr/share/icons/hicolor/512x512/apps", "etc/apparmor.d", "DEBIAN"];
    await Promise.all(dirs.map((d) => fs.mkdir(p(d), { recursive: true })));
    await copyTree(bundleDir, p(rel));
    await writeExec(p("usr/bin", pkg), renderLinuxCliWrapper(dir, appName));
    await writeTpl("kulo.desktop", p("usr/share/applications", `${pkg}.desktop`),
      [["@APP_NAME@", appName], ["/usr/bin/kulo", `/usr/bin/${pkg}`], ["Icon=kulo", `Icon=${pkg}`]]);
    await fs.copyFile(ICON, p("usr/share/icons/hicolor/512x512/apps", `${pkg}.png`));
    await writeTpl("apparmor.profile", p("etc/apparmor.d", pkg), [
      ['profile kulo "/opt/Kulo/{Kulo,resources/runtime/node}"', `profile ${pkg} "${dir}/{${appName},resources/runtime/node}"`],
      ["<local/kulo>", `<local/${pkg}>`],
    ]);
    await fs.writeFile(p("DEBIAN/control"), [
      `Package: ${pkg}`, `Version: ${version}`, "Section: utils", "Priority: optional",
      `Architecture: ${arch}`, "Maintainer: Kulo <maintainers@kulo.local>",
      "Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0",
      "Recommends: bubblewrap, libsecret-tools", `Description: ${appName} — Self-hosted personal SuperAgent`, "",
    ].join("\n"), { mode: 0o644 });
    for (const s of ["postinst", "postrm"]) {
      await writeTpl(s, p("DEBIAN", s), [["/etc/apparmor.d/kulo", `/etc/apparmor.d/${pkg}`]], true);
    }
    const out = join(output, `${slug(appName)}-${version}-linux-${arch}.deb`);
    return finalizeArchive(out, "dpkg-deb", ["--build", "--root-owner-group", stg, out], {}, "已生成 Linux Debian 安装包");
  });
}

async function buildAppImage(bundleDir, { appName, version, output }) {
  const tool = process.env.KULO_APPIMAGETOOL_PATH ?? "appimagetool";
  if (!await hasTool(tool)) return undefined;
  return withTempDir("kulo-appimage-stage-", async (stg) => {
    const id = slug(appName), dir = join(stg, `${id}.AppDir`);
    await copyTree(bundleDir, join(dir, "usr/lib/kulo"));
    await fs.copyFile(ICON, join(dir, "kulo.png"));
    await writeTpl("kulo.desktop", join(dir, "kulo.desktop"), [["@APP_NAME@", appName], ["/usr/bin/kulo", "AppRun"]]);
    await writeExec(join(dir, "AppRun"),
      `#!/bin/sh\nset -eu\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/usr/lib/kulo/${appName}" "$@"\n`);
    const out = join(output, `${id}-${version}-linux-${process.arch}.AppImage`);
    const env = { ...process.env, ARCH: process.arch === "arm64" ? "aarch64" : "x86_64" };
    return finalizeArchive(out, tool, [dir, out], { env }, "已生成 Linux AppImage");
  });
}

export async function packageLinuxApp(opts = {}) {
  check(process.platform === "linux", "当前 Linux 打包仅支持在 Linux 上运行。");
  if (opts.runtimeOnly) return packageLinuxRuntime(opts);
  return stageElectronApp({
    platform: "linux", options: opts, tempPrefix: "kulo-desktop-linux-", resourcesRel: "resources",
    packagerOptions: () => ({ icon: ICON }),
    afterFinalize: async ({ bundle, output, manifest, appName, channel }) => {
      await verifyLinuxApp(bundle, { channel });
      console.log(`已构建 Linux 桌面应用：${bundle}（通道：${channel}）`);
      let deb;
      if (await hasTool("dpkg-deb")) deb = await buildDeb(bundle, { channel, appName, version: manifest.version, output });
      else check(!opts.requireDeb, "未检测到 dpkg-deb，无法构建 Linux .deb 安装包。");
      await buildAppImage(bundle, { appName, version: manifest.version, output });
      if (opts.includeRuntime !== false) await packageLinuxRuntime({ ...opts, outputDir: output });
      return deb ?? bundle;
    },
  });
}
