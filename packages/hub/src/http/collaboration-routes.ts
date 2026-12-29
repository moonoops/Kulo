import { KuloHttpError } from "../core/errors.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import { agentRefreshFailed } from "../workspace-rules.js";
import { isDesktopOwnerAuth } from "./authority.js";
import { createHubRouter, type HubHttpRouteContext, noStore, runHubRouter } from "./context.js";

const base = "/api/collaboration";
const agents = base + "/agents";
const efforts = base + "/efforts";
const prefs = base + "/preferences";
const discussions = base + "/discussions";
const routes = createHubRouter([
  ["GET", discussions, c => c.hub.collaboration.discussions.list(c.authority.principalId ?? "", c.parsedUrl.searchParams.get("topicId"))],
  ["POST", discussions + "/preview", c => c.hub.collaboration.discussions.preview(c.authority.principalId ?? "", c.body), {
    keys: ["topicId", "messageId", "excerpt", "targetTopicId", "newTitle", "shareId"], maxBytes: 8192,
  }],
  ["POST", discussions + "/publish", c => c.hub.collaboration.discussions.publish(c.authority.principalId ?? "", c.body.id),
    { keys: ["id"], maxBytes: 1024 }],
  ["POST", discussions + "/withdraw", c => c.hub.collaboration.discussions.withdraw(c.authority.principalId ?? "", c.body.id),
    { keys: ["id"], maxBytes: 1024 }],
  ["GET", efforts, c => c.hub.collaboration.getEfforts(c.parsedUrl.searchParams.get("topicId") ?? "")],
  ["POST", efforts, c => c.hub.collaboration.saveEffort(c.body), {
    keys: ["topicId", "agentId", "revision", "thinkingLevel"], maxBytes: 4096,
  }],
  ["GET", agents, c => c.hub.collaboration.listAgents()],
  ["POST", agents, async c => {
    const agent = await c.hub.collaboration.saveAgent(c.body, c.authority.principalId);
    if (agent.id === "kulo" && c.body.name !== undefined) {
      try { await c.hub.refreshWorkspaceSettings(); }
      catch (cause) { agentRefreshFailed(cause); }
    }
    return agent;
  }, { keys: ["id", "revision", "name", "avatar", "assistant", "thinkingLevelOverride", "instructions", "memory", "enabled", "allowBackgroundInference", "expectedModelRevision", "expectedRolesRevision", "subconsciousModel"], maxBytes: 512 * 1024 }],
  ["DELETE", agents + "/:id", c => c.hub.collaboration.deleteAgent(c.params.id!, c.body.revision), { keys: ["revision"] }],
  ["GET", prefs, c => c.hub.collaboration.getPreferences()],
  ["PUT", prefs, c => c.hub.collaboration.savePreferences(c.body), { keys: ["text", "revision"], maxBytes: 128 * 1024 }],
  ["POST", base + "/topics", c => c.hub.collaboration.saveTopic(c.body, c.authority.principalId), {
    keys: ["id", "revision", "title", "members", "adminId", "avatar", "parentId", "note", "directories", "done"],
    maxBytes: 256 * 1024,
  }],
]);

const mobileRoutes = createHubRouter([
  ["GET", base + "/members", async c => {
    const agents = await c.hub.collaboration.listAgents();
    return agents.filter(a => a.enabled !== false).map(({ id, name, avatar, systemRole }) => ({ id, name, avatar, systemRole }));
  }],
  ["POST", base + "/topics", c => c.hub.collaboration.saveTopic(c.body, c.authority.principalId, undefined, "mobile"), {
    keys: ["id", "revision", "title", "members", "parentId", "done"], maxBytes: 16 * 1024,
  }],
]);

export async function handleCollaborationRoutes(ctx: HubHttpRouteContext, devices: Pick<DeviceInterconnectionManager, "mobileIdentity">) {
  if (!ctx.pathname.startsWith(base + "/")) return false;
  noStore(ctx.res);
  const a = ctx.authority;
  if (a.isTrustedMobilePeer && a.principalId && a.authSource === "bearer" && !ctx.parsedUrl.search) {
    const platform = devices.mobileIdentity(a.principalId)?.platform;
    if ((platform === "ios" || platform === "android") &&
        (ctx.pathname === base + "/members" || ctx.pathname === base + "/topics")) {
      return runHubRouter(mobileRoutes, ctx);
    }
  }
  if (!isDesktopOwnerAuth(ctx.authority, ctx.parsedUrl)) {
    throw new KuloHttpError(403, "collaboration_forbidden", "请从已授权的桌面端管理话题和 Agent。");
  }
  return runHubRouter(routes, ctx);
}
