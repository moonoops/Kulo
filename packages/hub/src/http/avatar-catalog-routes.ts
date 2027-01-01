/** Server-driven preset avatar catalog & immutable content-addressed asset routes. */
import fs from "node:fs";
import type http from "node:http";
import type * as P from "@kulo/protocol";
import {
  createAvatarCatalogResolver, insideRoot, safeRealpath, type ResolvedAvatarAsset,
} from "../avatar-catalog.js";
import { writeResponse, type HubHttpRouteContext } from "./context.js";
import { matchesIfNoneMatch, sendJson } from "./static-assets.js";

const ASSET_ROUTE_RE = /^\/api\/avatars\/assets\/([a-z0-9][a-z0-9-]{0,39})(?:\/([a-f0-9]{6,64}))?$/;
const SEC_HEADERS: http.OutgoingHttpHeaders = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};

export interface AvatarCatalogRoutesOptions {
  webDistDir: string;
  stateDir: string;
  fallbackPublicDir?: string;
}

export interface AvatarCatalogRoutes {
  resolveCatalog(): { catalog: P.KuloAvatarCatalogResponse; assets: Map<string, ResolvedAvatarAsset> };
  handleAssetRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean>;
  handleCatalogRoute(ctx: HubHttpRouteContext): Promise<boolean>;
}

export function createAvatarCatalogRoutes(options: AvatarCatalogRoutesOptions): AvatarCatalogRoutes {
  const resolver = createAvatarCatalogResolver(options);

  const handleAssetRoute = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> => {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const match = ASSET_ROUTE_RE.exec(pathname);
    if (!match) return false;
    const id = match[1]!;
    const requestedHash = match[2];
    const { assets } = resolver.resolveCatalog();
    const asset = assets.get(id);
    if (!asset) {
      sendJson(res, 404, { error: "Avatar asset not found" });
      return true;
    }
    const realFile = safeRealpath(asset.filePath);
    if (!realFile || !insideRoot(asset.rootDir, realFile)) {
      sendJson(res, 404, { error: "Avatar asset not found" });
      return true;
    }
    const etag = `"${asset.item.sha256}"`;
    const immutable = Boolean(requestedHash && asset.item.sha256.startsWith(requestedHash));
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate";
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      writeResponse(res, 304, { ...SEC_HEADERS, etag, "cache-control": cacheControl });
      return true;
    }
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const st = await handle.stat();
      if (!st.isFile() || st.size <= 0) {
        sendJson(res, 404, { error: "Avatar asset not found" });
        return true;
      }
      const bytes = req.method === "HEAD" ? undefined : await handle.readFile();
      writeResponse(
        res,
        200,
        {
          ...SEC_HEADERS,
          "content-type": asset.mime,
          "content-length": st.size,
          etag,
          "cache-control": cacheControl,
        },
        bytes,
      );
    } catch {
      sendJson(res, 404, { error: "Avatar asset not found" });
    } finally {
      await handle?.close().catch(() => undefined);
    }
    return true;
  };

  const handleCatalogRoute = async (ctx: HubHttpRouteContext): Promise<boolean> => {
    if (ctx.req.method !== "GET" || ctx.pathname !== "/api/avatars/catalog") return false;
    const { catalog } = resolver.resolveCatalog();
    const etag = `"avatar-cat-${catalog.version}"`;
    if (matchesIfNoneMatch(ctx.req.headers["if-none-match"], etag)) {
      writeResponse(ctx.res, 304, { ...SEC_HEADERS, etag, "cache-control": "private, no-cache" });
      return true;
    }
    sendJson(ctx.res, 200, catalog, { etag, "cache-control": "private, no-cache" });
    return true;
  };

  return { resolveCatalog: resolver.resolveCatalog, handleAssetRoute, handleCatalogRoute };
}
