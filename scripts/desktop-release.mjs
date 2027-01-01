// The version check runs before dependency installation and before any signing job.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compareTagSemver } from "../packages/desktop/scripts/release-feed.mjs";

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const desktop = "packages/desktop/package.json";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const versionAt = (file, revision) => JSON.parse(
  revision ? git("show", `${revision}:${file}`) : readFileSync(file, "utf8"),
).version;

export function releaseTag(previous, current, desktopVersion, previousDesktop = previous) {
  if (current !== desktopVersion) throw new Error("根目录和桌面端的 package.json 版本必须一致。");
  if (![previous, previousDesktop, current].every(v => typeof v === "string" && stableVersion.test(v))) {
    throw new Error("正式发布版本号必须是 X.Y.Z。");
  }
  if (current === previous && current === previousDesktop) return "";
  if ([previous, previousDesktop].some(v => compareTagSemver(current, v) < 0)) throw new Error("版本号回退，停止发布。");
  return `v${current}`;
}

export function assertNewTag(tag, existing) {
  if (!tag.startsWith("v") || !stableVersion.test(tag.slice(1))) throw new Error("发布标签无效。");
  for (const other of existing) {
    if (other.startsWith("v") && stableVersion.test(other.slice(1)) && compareTagSemver(tag, other) <= 0) {
      throw new Error(`已存在相同或更高版本 ${other}，不能发布 ${tag}。`);
    }
  }
}

// A single push may contain many commits. HEAD^ can already have the new version,
// and a follow-up CI fix commit on main must still release an untagged bumped version.
export function planRelease(before) {
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) throw new Error("无法确定推送前的版本，停止发布。");
  const cur = versionAt("package.json"), desk = versionAt(desktop);
  const existing = git("tag", "--list", "v*").split("\n").filter(Boolean);
  let tag = releaseTag(versionAt("package.json", before), cur, desk, versionAt(desktop, before));
  if (!tag && existing.length && existing.every(t => !t.startsWith("v") || !stableVersion.test(t.slice(1)) || compareTagSemver(`v${cur}`, t) > 0)) {
    tag = `v${cur}`;
  }
  if (tag) assertNewTag(tag, existing);
  return tag;
}

export async function verifyReleaseFiles(dir, version) {
  if (!stableVersion.test(version)) throw new Error("发布版本无效。");
  const required = [
    `Kulo-${version}-darwin-arm64.dmg`, `Kulo-${version}-darwin-arm64.zip`,
    `Kulo-Setup-${version}-win32-x64.exe`,
    ...["amd64", "arm64"].map(arch => `Kulo-${version}-linux-${arch}.deb`),
    ...["x64", "arm64"].map(arch => `Kulo-Runtime-${version}-linux-${arch}.tar.gz`),
  ];
  const actual = new Set(readdirSync(dir));
  const optional = ["x64", "arm64"].map(arch => `Kulo-${version}-linux-${arch}.AppImage`);
  const files = [...required, ...optional.filter(name => actual.has(name))];
  for (const name of files) {
    if (!actual.delete(name) || !actual.delete(name + ".sha256")) {
      throw new Error(`缺少发布文件或校验文件：${name}`);
    }
  }
  if (actual.size) throw new Error(`发现非本次发布的文件：${[...actual].join(", ")}`);
  for (const name of files) {
    const hash = createHash("sha256");
    const stream = createReadStream(join(dir, name));
    for await (const chunk of stream) hash.update(chunk);
    const checksum = readFileSync(join(dir, name + ".sha256"), "utf8").trim();
    if (!stream.bytesRead || checksum !== `${hash.digest("hex")}  ${name}`) {
      throw new Error(`发布文件为空或校验失败：${name}`);
    }
  }
}

export function releaseNotes(changelog, tag) {
  const section = changelog.split(/^## /m).slice(1).find(s => s.split(/\s/, 1)[0] === tag);
  return section?.split("\n").slice(1).join("\n").trim() ?? "";
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "plan") {
    const tag = planRelease(process.env.BEFORE_SHA);
    console.log(tag ? `准备发布 ${tag}` : "版本未变化，跳过构建和发布。");
    writeFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\n`, { flag: "a" });
  } else if (process.argv[2] === "verify") {
    const tag = process.env.RELEASE_TAG;
    const version = versionAt(desktop);
    if (tag !== `v${version}` || versionAt("package.json") !== version) throw new Error("发布版本与源码不一致。");
    assertNewTag(tag, git("tag", "--list", "v*").split("\n"));
    await verifyReleaseFiles("dist/release-final", version);
    const notes = releaseNotes(readFileSync("CHANGELOG.md", "utf8"), tag);
    if (notes) writeFileSync("dist/release-notes.md", notes + "\n");
  } else {
    throw new Error("需要指定 plan 或 verify。");
  }
}
