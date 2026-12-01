import { z } from "zod";
import type { MobilePresenceReport } from "./mobile-connect.js";
import { isConnectionRoute, type ConnectionRoute } from "./public-address.js";

// Match the bounded cursor snapshot exchanged by the Watch and its companion.
export const MOBILE_TOPIC_READ_LIMIT = 500;

const topicId = z.string().min(1).max(256).regex(/^[^\x00-\x20\x7f/\\]+$/u);
const watchLink = z.strictObject({
  watchDeviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u),
  reachable: z.boolean(),
  paired: z.boolean().optional(),
  appInstalled: z.boolean().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});

export const MobilePresenceReportSchema = z.strictObject({
  presence: z.enum(["foreground", "background"]).optional(),
  visibleTopicId: topicId.nullish(),
  detachedDirect: z.boolean().optional(),
  transportRoute: z.custom<ConnectionRoute>(isConnectionRoute).optional(),
  companionLink: z.strictObject({ phoneReachable: z.boolean() }).optional(),
  watchLinkState: watchLink.optional(),
  topicReadAt: z.record(topicId, z.number().int().positive())
    .refine((cursors) => Object.keys(cursors).length <= MOBILE_TOPIC_READ_LIMIT).optional(),
}).refine((report) => !(report.detachedDirect && report.companionLink?.phoneReachable)) satisfies z.ZodType<MobilePresenceReport>;
