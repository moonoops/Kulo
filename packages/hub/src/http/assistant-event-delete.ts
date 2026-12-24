import { KuloHttpError } from "../core/errors.js";
import { isDesktopOwnerAuth } from "./authority.js";
import type { HubHttpRouteContext, RouteRow } from "./context.js";

const eventId = /^evt-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid = () => new KuloHttpError(400, "invalid_assistant_delete", "请指定需要删除的事件并确认删除。");

export const deleteAssistantEvents: RouteRow<HubHttpRouteContext> = [
  "POST", "/api/assistant/events/delete", async (c) => {
    const authority = c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority;
    if (!isDesktopOwnerAuth(authority, c.parsedUrl)) {
      throw new KuloHttpError(403, "assistant_forbidden", "请通过受信任的电脑删除事件。");
    }
    if (c.hub.isHandoverBarrierActive) throw new KuloHttpError(503, "cluster_handover_in_progress", "主机正在切换，请稍候。");
    const { eventIds, confirmed } = c.body;
    if (confirmed !== true || !Array.isArray(eventIds) || !eventIds.length || eventIds.length > 100 ||
        !eventIds.every((id) => typeof id === "string" && eventId.test(id))) throw invalid();
    return { deleted: await c.hub.assistantLedger.deleteEvents([...new Set(eventIds)]) };
  }, {
    keys: ["eventIds", "confirmed"], err: invalid, maxBytes: 8192,
    sameOrigin: { code: "assistant_origin_required", message: "请在 Kulo 中删除事件。" },
  },
];
