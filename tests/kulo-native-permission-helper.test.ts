import { execFileSync, spawnSync } from "node:child_process";
import { release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { useTempDir } from "./helpers/temp-env.js";

// Exercise the actual argument parser without asking TCC, launching applications or using a real network.
const source = fileURLToPath(new URL("../packages/hub/native/kulo-native-applications.m", import.meta.url));
const fixture = `
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>

@interface NSRunningApplication (TestApps)
+ (NSArray *)testApps:(NSString *)bundle;
@end
@implementation NSRunningApplication (TestApps)
+ (NSArray *)testApps:(NSString *)bundle { return getenv("NO_APPS") ? @[] : @[@1]; }
@end
@interface NSWorkspace (NoLaunch)
+ (instancetype)noLaunch;
@end
@implementation NSWorkspace (NoLaunch)
+ (instancetype)noLaunch { fputs("unexpected launch", stderr); return nil; }
@end

static OSStatus testPermission(const AEAddressDesc *target, Boolean prompt) {
  char bundle[128] = {0};
  if (AEGetDescData(target, bundle, sizeof(bundle) - 1) != noErr) return paramErr;
  fprintf(stderr, "%s %s\\n", prompt ? "request" : "check", bundle);
  if (!strcmp(bundle, "com.apple.mail")) return errAEEventNotPermitted;
  return prompt ? noErr : errAEEventWouldRequireUserConsent;
}
static BOOL testAX(CFDictionaryRef options) {
  if (CFDictionaryGetValue(options, kAXTrustedCheckOptionPrompt) == kCFBooleanTrue) fputs("accessibility", stderr);
  return NO;
}
static int testInterfaces(struct ifaddrs **out) {
  if (!getenv("TEST_NETWORK")) return -1;
  static struct sockaddr_in address = { .sin_len = sizeof(address), .sin_family = AF_INET };
  static struct ifaddrs entry = { .ifa_flags = IFF_UP | IFF_RUNNING | IFF_BROADCAST,
    .ifa_addr = (struct sockaddr *)&address, .ifa_broadaddr = (struct sockaddr *)&address };
  *out = &entry;
  return 0;
}
static int testConnect(int fd, const struct sockaddr *address, socklen_t len) {
  if (fd != 99 || len != sizeof(struct sockaddr_in) || ((const struct sockaddr_in *)address)->sin_port != htons(9)) abort();
  fputs("UDP", stderr);
  return getenv("BLOCKED") ? -1 : 0;
}
#define runningApplicationsWithBundleIdentifier testApps
#define sharedWorkspace noLaunch
#define AEDeterminePermissionToAutomateTarget(target, cls, event, ask) testPermission(target, ask)
#define CGRequestScreenCaptureAccess() (fputs("screen", stderr), false)
#define AXIsProcessTrustedWithOptions(options) testAX(options)
#define getifaddrs(list) testInterfaces(list)
#define freeifaddrs(list) ((void)0)
#define socket(family, kind, proto) ((kind) == SOCK_DGRAM ? 99 : -1)
#define setsockopt(fd, level, key, flags, size) ((key) == SO_BROADCAST ? 0 : -1)
#define connect(fd, addr, len) testConnect(fd, addr, len)
#define close(fd) fputs(" closed", stderr)
#define sleep(seconds) ((void)0)
#include ${JSON.stringify(source)}
`;

describe.skipIf(process.platform !== "darwin")("macOS permission helper", () => {
  it("allows only exact CLI modes and preserves the connector's JSON entry point", async () => {
    const bin = join(useTempDir("kulo-native-args"), "kulo-native-applications");
    const builder = await import(new URL("../packages/hub/scripts/build-native-applications.mjs", import.meta.url).href);
    await builder.buildNativeApplications({ outputPath: bin });
    for (const args of [
      ["--request-permission"], ["--request-permission", "screen;other"], ["--request-permission", "automation-finder"],
      ["--request-permission", "full-disk-access"], ["--request-permission", "invalid", "extra"], ["--bad-option"],
    ]) {
      const result = execFileSync(bin, args, { encoding: "utf8", timeout: 5000 });
      expect(JSON.parse(result)).toEqual({ ok: false, error: { code: "connection_app_invalid_parameters" } });
    }
    const input = JSON.stringify({ appId: "mail", action: "request-permission" });
    expect(JSON.parse(execFileSync(bin, [], { encoding: "utf8", input, timeout: 5000 }))).toMatchObject({ ok: false });
  }, 60_000);

  it("requests just one target, and silent checks never launch apps or ask for consent", () => {
    const bin = join(useTempDir("kulo-native-perms"), "fixture");
    execFileSync("/usr/bin/clang", [
      "-x", "objective-c", "-fobjc-arc", "-fblocks", "-Wno-deprecated-declarations", "-framework", "Foundation",
      "-framework", "AppKit", "-framework", "ApplicationServices", "-framework", "OSAKit", "-lsqlite3", "-o", bin, "-",
    ], { input: fixture, timeout: 30_000 });
    const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(bin, args, { encoding: "utf8", env, timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
      return { reply: JSON.parse(result.stdout), calls: result.stderr.trim().split("\n").filter(Boolean).sort() };
    };
    for (const [kind, state, call] of [
      ["screen", "denied", "screen"], ["accessibility", "unknown", "accessibility"],
      ["automation", "granted", "request com.apple.systemevents"],
      ["automation-mail", "denied", "request com.apple.mail"],
      ["automation-messages", "granted", "request com.apple.MobileSMS"],
    ] as const) expect(run(["--request-permission", kind])).toEqual({ reply: { ok: true, result: { state } }, calls: [call] });
    expect(run(["--automation-status"])).toEqual({
      reply: { ok: true, result: { automation: "not-determined", "automation-mail": "denied", "automation-messages": "not-determined" } },
      calls: ["check com.apple.MobileSMS", "check com.apple.mail", "check com.apple.systemevents"],
    });
    expect(run(["--automation-status"], { NO_APPS: "1" })).toEqual({
      reply: { ok: true, result: { automation: "unknown", "automation-mail": "unknown", "automation-messages": "unknown" } }, calls: [],
    });
    for (const args of [["--automation-status", "extra"], ["--request-permission", "screen", "extra"]]) {
      expect(run(args)).toEqual({ reply: { ok: false, error: { code: "connection_app_invalid_parameters" } }, calls: [] });
    }
    const localNetwork = ["--request-permission", "local-network"];
    const supported = parseInt(release(), 10) >= 24;
    expect(run(localNetwork)).toEqual({
      reply: { ok: false, error: { code: supported ? "local_network_unavailable" : "local_network_unsupported" } }, calls: [],
    });
    if (supported) for (const env of [{ TEST_NETWORK: "1" }, { TEST_NETWORK: "1", BLOCKED: "1" }]) expect(run(localNetwork, env)).toEqual({
      reply: { ok: true, result: { state: "unknown" } }, calls: ["UDP closed"],
    });
  }, 60_000);
});
