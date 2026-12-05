"""Fail-closed admission in Hindsight's own ASGI process, without proxying requests."""
from __future__ import annotations

import re
from starlette.responses import JSONResponse
from .policy import AccessPolicy

_BANK_PATH = re.compile(r"/v1/default/banks/([^/]+)(/.*)?\Z")
_SEG = r"[^/%\\\x00-\x20]+"
_NO_EXPORT = rf"(?!export\Z){_SEG}"
_PAGE_ID = rf"(?!(?:tree|search|export|folders|nodes)\Z){_SEG}"
_MEMORY_ID = rf"(?!(?:list|recall|dry-run-extract|export)\Z){_SEG}"

# Table entries: (allowed_roles_or_None, write, routes) aligned with Hindsight 1.2.1 tools.
_ROUTE_RULES = (
    (frozenset({"manager"}), True, (
        ("GET", re.compile(r"/config\Z")), ("PATCH", re.compile(r"/config\Z")),
        ("DELETE", re.compile(rf"/documents/{_NO_EXPORT}\Z")), ("DELETE", re.compile(rf"/operations/{_SEG}\Z")),
    )),
    (frozenset({"router", "manager"}), True, (
        ("PATCH", re.compile(rf"/memories/{_MEMORY_ID}\Z")), ("POST", re.compile(r"/mental-models\Z")),
        ("POST", re.compile(rf"/mental-models/{_NO_EXPORT}/refresh\Z")),
    )),
    (None, True, (
        ("POST", re.compile(r"/memories\Z")), ("POST", re.compile(r"/knowledge-base/(?:folders|pages)\Z")),
        ("POST", re.compile(r"/pages(?:/folders)?\Z")), ("PATCH", re.compile(rf"/(?:knowledge-base|pages)/nodes/{_NO_EXPORT}\Z")),
    )),
    (None, False, (
        ("POST", re.compile(r"/memories/recall\Z")), ("POST", re.compile(r"/reflect\Z")),
        ("GET", re.compile(r"/documents\Z")), ("GET", re.compile(rf"/documents/{_NO_EXPORT}\Z")),
        ("GET", re.compile(rf"/memories/{_MEMORY_ID}\Z")), ("GET", re.compile(r"/(?:knowledge-base|pages)/(?:tree|search)\Z")),
        ("GET", re.compile(rf"/(?:knowledge-base/pages|pages)/{_PAGE_ID}\Z")), ("GET", re.compile(r"/mental-models\Z")),
        ("GET", re.compile(rf"/mental-models/{_NO_EXPORT}\Z")), ("GET", re.compile(rf"/operations/{_SEG}\Z")),
    )),
)


class KuloAccessMiddleware:
    def __init__(self, app, *, policy: AccessPolicy):
        self.app, self.policy = app, policy

    async def __call__(self, scope, receive, send):
        scope_type = scope["type"]
        if scope_type == "lifespan": return await self.app(scope, receive, send)
        if scope_type == "websocket": return await send({"type": "websocket.close", "code": 1008})
        if scope_type != "http": return

        auth = [val for key, val in scope.get("headers", []) if key.lower() == b"authorization"]
        role = None
        if len(auth) == 1:
            scheme, sep, token = auth[0].decode("latin-1").partition(" ")
            if sep and scheme.lower() == "bearer":
                role = self.policy.role_for_key(token)
        if role is None:
            return await JSONResponse({"detail": "Invalid memory credential"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})(scope, receive, send)

        path, method = scope.get("path", ""), scope["method"]
        if path == "/v1/kulo/access" and method == "GET":
            return await JSONResponse(self.policy.describe(role), headers={"Cache-Control": "no-store"})(scope, receive, send)
        if path in {"/v1/version", "/version"} and method == "GET":
            return await self.app(scope, receive, send)

        if match := _BANK_PATH.fullmatch(path):
            bank_id, suffix = match.group(1), match.group(2) or ""
            for roles, write, routes in _ROUTE_RULES:
                if (roles is None or role in roles) and any(method == verb and pat.fullmatch(suffix) for verb, pat in routes):
                    if self.policy.allows(role, bank_id, write=write):
                        return await self.app(scope, receive, send)
                    break

        return await JSONResponse({"detail": "Memory access denied"}, status_code=403)(scope, receive, send)
