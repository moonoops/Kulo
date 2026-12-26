import { z } from "zod";

/** Only these connector operations may run on a paired execution device. */
export const DEVICE_CONNECTORS_CAPABILITY = "connectors-v2" as const;
export interface DeviceConnectorCandidate {
  driverId: "gh" | "lark-cli" | "spark-mail" | "macos-notifications" | "messages" | "mail";
  profile?: string; accountLabel?: string; accountFingerprint?: string; ready: boolean;
}
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const params = z.record(z.string().max(120), z.unknown());
const nativeDriver = z.enum(["messages", "mail"]);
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
]);
export type DeviceConnectorCall = z.infer<typeof DeviceConnectorCallSchema>;
