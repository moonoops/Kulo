import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRecordView, MobileInvitation } from "@kulo/protocol";
import { makeConnection } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { KuloApiError } from "../../kulo-api";
import { classifySshCredentialsForDevice } from "./add-device-modal";
import { deviceAddresses } from "./device-addresses";
import { buildDeviceSshAddRequest, isShareableHubUrl } from "./device-api";
import { copyDeviceTextWhenReady } from "./device-clipboard";
import { MobileInvitationCleanupError, MobileInvitationSession, validatedTailscaleLoginURL } from "./mobile-pairing-panel";

afterEach(() => vi.unstubAllGlobals());

describe("device invitation address boundary and overview", () => {
  it.each(["http://192.168.1.10:7788", "https://kulo.example.com", "http://mac-mini.tailnet.ts.net:7788/", "http://[fd7a:115c:a1e0::1]:7788"])("accepts shareable origin %s", (url) => {
    expect(isShareableHubUrl(url)).toBe(true);
  });

  it.each([
    "http://localhost:7788", "http://localhost.:7788", "http://peer.localhost:7788", "http://127.0.0.1:7788", "http://127.10.1.2:7788",
    "http://2130706433:7788", "http://0.0.0.0:7788", "http://[::]:7788", "http://[::1]:7788", "http://[::ffff:127.0.0.1]:7788",
    "http://device:0", "ws://device:7788", "file:///tmp/kulo", "http://device:7788/path", "http://user:password@device:7788",
    "http://device:7788/?token=credential", "http://device:7788/#credential", "", "device:7788",
  ])("rejects unsafe invitation origin %s", (url) => {
    expect(isShareableHubUrl(url)).toBe(false);
  });

  it("prioritizes LAN addresses, deduplicates IPv4/IPv6, and preserves unrecognized interfaces", () => {
    const ips = ["fe80::1", "198.18.0.1", "2001:db8::1", "100.100.1.10", "10.0.0.10", "192.168.1.2", "10.0.0.10"];
    const res = deviceAddresses(ips);
    expect([res.preview, res.ipv4, res.ipv6]).toEqual([["10.0.0.10", "192.168.1.2"], ["10.0.0.10", "192.168.1.2", "100.100.1.10", "198.18.0.1"], ["2001:db8::1", "fe80::1"]]);
    expect(new Set(res.all)).toEqual(new Set(ips));
    const v6 = deviceAddresses(["fe80::2", "fd7a:115c::1", "::1", "unknown-interface"]);
    expect([v6.preview, v6.other, deviceAddresses([]).preview]).toEqual([["fd7a:115c::1", "fe80::2"], ["unknown-interface"], []]);
  });
});

describe("SSH credential-bound device request and strict 1B filtering", () => {
  const [verifiedId, unverifiedId, boundId] = [
    "connection-11111111-2222-3333-4444-555555555555",
    "connection-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "connection-99999999-8888-7777-6666-555555555555",
  ];

  it("builds trimmed SSH requests, rejects invalid IDs, and filters only verified unbound SSH credentials", () => {
    expect(buildDeviceSshAddRequest({ connectionId: ` ${verifiedId} `, name: " Workstation ", rootDir: " ~/Kulo " })).toEqual({ connectionId: verifiedId, name: "Workstation", rootDir: "~/Kulo" });
    for (const bad of ["", "bad-id"]) expect(() => buildDeviceSshAddRequest({ connectionId: bad, name: "", rootDir: "" })).toThrow("已验证的 SSH 凭据");

    const sshBase: Partial<ConnectionRecordView> = { kind: "ssh", category: "credential", host: "192.0.2.50", port: 22, username: "demo", secretFields: ["password"], hostFingerprint: "ssh-ed25519 SHA256:abc" };
    const classified = classifySshCredentialsForDevice([
      makeConnection({ ...sshBase, id: verifiedId, name: "Verified", status: "verified" }),
      makeConnection({ ...sshBase, id: unverifiedId, name: "Saved Only", status: "saved" }),
      makeConnection({ ...sshBase, id: boundId, name: "Already Bound", status: "verified" }),
      makeConnection({ ...sshBase, id: "connection-00000000-0000-0000-0000-000000000000", name: "Not SSH", kind: "account", status: "verified" }),
    ], new Set([boundId]));
    expect([classified.all.map((i) => i.id), classified.eligible.map((i) => i.id), classified.disabledKeys, classified.unverifiedCount]).toEqual([[verifiedId, unverifiedId, boundId], [verifiedId], [unverifiedId, boundId], 1]);
  });
});

describe("device clipboard and mobile invitation lifecycle", () => {
  const invite = (id: string): MobileInvitation => ({ id, deviceId: `device-${id}`, expiresAt: 1_900_000_000_000, qrValue: `kulo://pair?data=${id}` });

  it("starts async clipboard write inside user gesture and falls back to writeText on rejection", async () => {
    const pending = deferred<string>();
    class Item { constructor(readonly types: Record<string, Promise<Blob>>) {} }
    const write = vi.fn(async ([item]: Item[]) => { expect(await (await item!.types["text/plain"]!).text()).toBe("test instruction"); });
    vi.stubGlobal("ClipboardItem", Item);
    vi.stubGlobal("navigator", { clipboard: { write } });
    const copied = copyDeviceTextWhenReady(pending.promise);
    expect(write).toHaveBeenCalledOnce();
    pending.resolve("test instruction");
    await copied;

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", class {});
    vi.stubGlobal("navigator", { clipboard: { write: vi.fn().mockRejectedValue(new Error("Unsupported")), writeText } });
    await copyDeviceTextWhenReady(Promise.resolve("test instruction"));
    expect(writeText).toHaveBeenCalledWith("test instruction");
    await expect(copyDeviceTextWhenReady(Promise.reject(new Error("Expired")))).rejects.toThrow("Expired");
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("revokes late invitations, shares in-flight creates, handles revocation failure and 410 expiry, and validates Tailscale URLs", async () => {
    const late = deferred<MobileInvitation>();
    const cancelLate = vi.fn(async () => undefined);
    const s1 = new MobileInvitationSession({ create: () => late.promise, cancel: cancelLate });
    const req = s1.generate();
    await Promise.resolve();
    await s1.dispose();
    late.resolve(invite("late"));
    expect(await req).toBeUndefined();
    expect(cancelLate).toHaveBeenCalledExactlyOnceWith("late");

    const shared = deferred<MobileInvitation>();
    const create = vi.fn().mockReturnValueOnce(shared.promise).mockResolvedValueOnce(invite("new"));
    const cancel = vi.fn(async () => undefined);
    const s2 = new MobileInvitationSession({ create, cancel });
    const [a, b] = [s2.generate(), s2.generate()];
    shared.resolve(invite("old"));
    expect(await Promise.all([a, b])).toEqual([invite("old"), invite("old")]);
    expect(create).toHaveBeenCalledTimes(1);
    await s2.generate();
    expect(cancel).toHaveBeenCalledExactlyOnceWith("old");
    await s2.dispose();
    expect(cancel).toHaveBeenLastCalledWith("new");

    const createFail = vi.fn(async () => invite("keep"));
    const cancelFail = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const s3 = new MobileInvitationSession({ create: createFail, cancel: cancelFail });
    await s3.generate();
    await expect(s3.generate()).rejects.toBeInstanceOf(MobileInvitationCleanupError);
    expect(createFail).toHaveBeenCalledTimes(1);
    await s3.dispose();
    expect(cancelFail).toHaveBeenCalledTimes(2);

    const s4 = new MobileInvitationSession({ create: async () => invite("expired"), cancel: async () => { throw new KuloApiError(410, "Expired"); } });
    await s4.generate();
    await expect(s4.dispose()).resolves.toBeUndefined();

    expect(validatedTailscaleLoginURL("https://login.tailscale.com/a/private")).toBe("https://login.tailscale.com/a/private");
    for (const bad of ["javascript:alert(1)", "http://tailscale.com/a/private", "https://tailscale.com.evil.test/a/private", "https://user@tailscale.com/a/private", "https://tailscale.com:9443/a/private", "not a URL"]) {
      expect(() => validatedTailscaleLoginURL(bad)).toThrow();
    }
  });
});
