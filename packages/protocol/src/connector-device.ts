import { z } from "zod";
import { LOCAL_SSH_ALIAS_RE } from "./devices.js";

/** Only these connector operations may run on a paired execution device. */
export const DEVICE_CONNECTORS_CAPABILITY = "connectors-v2" as const;
export const DEVICE_SSH_CONFIG_CAPABILITY = "ssh-config-v1" as const;
export const DEVICE_SSH_ONBOARDING_CAPABILITY = "ssh-onboarding-v1" as const;
export interface DeviceConnectorCandidate {
  driverId: "gh" | "lark-cli" | "spark-mail" | "macos-notifications" | "messages" | "mail";
  profile?: string; accountLabel?: string; accountFingerprint?: string; ready: boolean;
}
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const params = z.record(z.string().max(120), z.unknown());
const nativeDriver = z.enum(["messages", "mail"]);
const connId = z.string().regex(/^connection-[a-f0-9-]{16,64}$/);
const sshAlias = z.string().regex(LOCAL_SSH_ALIAS_RE);
const onboarding = z.literal("ssh-onboarding");
const sshText = (limit: number) => z.string().min(1).max(limit)
  .refine((s) => !s.includes("\0") && new TextEncoder().encode(s).byteLength <= limit);
const sshCommand = sshText(65_536).refine((s) => s.trim().length > 0);
const tunnelEval = ` -e "console.log('KULO-TUNNEL-READY');process.stdin.resume()"`;
const tunnelCommand = sshCommand.refine((s) => {
  if (!s.endsWith(tunnelEval) || /[\x00-\x1f\x7f]/.test(s)) return false;
  // Match the single, quoted executable emitted by remoteNodeCommand for POSIX, cmd or PowerShell.
  const exe = s.slice(0, -tunnelEval.length);
  return /^'(?:\/|[a-zA-Z]:[\\/]|\\\\)(?:[^']|'\\'')*'$/.test(exe)
    || /^"(?:[a-zA-Z]:[\\/]|\\\\)[^"%!]*"$/.test(exe)
    || /^& '(?:[a-zA-Z]:[\\/]|\\\\)(?:[^']|'')*'$/.test(exe);
});
export const DeviceConnectorCallSchema = z.union([
  z.strictObject({ driverId: z.literal("device"), action: z.literal("discover"), driverIds: z.array(z.enum(["lark-cli", "gh", "spark-mail", "mail", "messages", "macos-notifications"])).max(6).optional() }),
  z.strictObject({ driverId: z.literal("gh"), action: z.enum(["list_issues", "read_issue"]), accountFingerprint: fingerprint, params }),
  z.strictObject({
    driverId: z.literal("lark-cli"), action: z.literal("invoke"), accountFingerprint: fingerprint,
    profile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    args: z.array(z.string().max(65_536).refine((s) => !s.includes("\0"))).min(2).max(32),
    timeoutMs: z.number().int().min(1).max(60_000),
  }),
  z.strictObject({ driverId: nativeDriver, action: z.literal("probe"), requestPermission: z.boolean().optional() }),
  z.strictObject({
    driverId: nativeDriver, action: z.literal("execute"), expectedUsername: z.string().min(1).max(512).optional(),
    operation: z.strictObject({ kind: z.literal("app"), action: z.string().max(80), params: params.optional() }),
  }),
  z.strictObject({ driverId: z.literal("ssh-config"), action: z.literal("discover") }),
  z.strictObject({ driverId: z.literal("ssh-config"), action: z.literal("scan"), alias: sshAlias }),
  z.strictObject({
    driverId: z.literal("ssh-config"), action: z.literal("trust"), connectionId: connId, alias: sshAlias,
    lines: z.array(z.string().min(1).max(4096).refine((s) => !/[\r\n\0]/.test(s))).min(1).max(16),
  }),
  z.strictObject({ driverId: z.literal("ssh-config"), action: z.literal("clear_trust"), connectionId: connId }),
  z.strictObject({
    driverId: z.literal("ssh-config"), action: z.literal("probe"), connectionId: connId, alias: sshAlias,
    timeoutMs: z.number().int().min(1_000).max(30_000).optional(),
  }),
  z.strictObject({
    driverId: z.literal("ssh-config"), action: z.literal("execute"), connectionId: connId, alias: sshAlias,
    command: z.string().min(1).max(32_000).refine((s) => !s.includes("\0") && s.trim().length > 0),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  }),
  z.strictObject({
    driverId: onboarding, action: z.literal("run"), connectionId: connId, alias: sshAlias, command: sshCommand,
    timeoutMs: z.number().int().min(1_000).max(360_000), input: sshText(16_384).optional(), keepStdinOpen: z.boolean().optional(),
    tunnelId: z.uuid().optional(),
  }),
  z.strictObject({
    driverId: onboarding, action: z.literal("open"), id: z.uuid(), connectionId: connId, alias: sshAlias,
    command: tunnelCommand, remotePort: z.number().int().min(1).max(65_535),
  }),
  z.strictObject({ driverId: onboarding, action: z.literal("wait"), id: z.uuid() }),
  z.strictObject({ driverId: onboarding, action: z.literal("close"), id: z.uuid() }),
]);
export type DeviceConnectorCall = z.infer<typeof DeviceConnectorCallSchema>;
