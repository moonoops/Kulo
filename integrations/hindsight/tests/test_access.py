from __future__ import annotations

import io, logging
from types import SimpleNamespace
import pytest
from hindsight_api.models import RequestContext
from starlette.responses import JSONResponse

from conftest import asgi_client, auth
from kulo_hindsight.database import database_password, verify_password_authentication
from kulo_hindsight.extensions import KuloOperationValidator, KuloTenantExtension
from kulo_hindsight.policy import AccessPolicy

_BANKS = "/v1/default/banks"
_WORKER_BLOCKED = [
    *[("GET", f"{_BANKS}/kulo-core{s}") for s in (
        "/documents", "/documents/private-document", "/knowledge-base/tree", "/knowledge-base/search",
        "/knowledge-base/pages/private-page", "/operations/private-operation", "/export",
    )],
    *[("POST", f"{_BANKS}/kulo-core{s}") for s in ("/memories/recall", "/reflect")],
    *[("GET", f"{_BANKS}/kulo-shared{s}") for s in (
        "/config", "/export", "/pages/export", "/knowledge-base/export",
        "/documents/export", "/memories/list", "/llm-requests",
        "/observations/tree", "/stats/summary",
    )],
    *[("POST", f"{_BANKS}/kulo-shared{s}") for s in (
        "/aliases", "/clone?target_bank_id=kulo-core", "/mental-models",
        "/mental-models/model-1/refresh", "/import",
    )],
    ("PATCH", f"{_BANKS}/kulo-shared/memories/unit-123"),
    ("GET", _BANKS), ("GET", "/v1/default/knowledge-banks"), ("POST", "/v1/default/knowledge-banks"),
    ("GET", "/v1/default/knowledge-banks/kulo-core"), ("POST", "/v1/default/knowledge-banks/kulo-shared/search"),
    ("POST", "/v1/default/knowledge-banks/kulo-shared/ingest"),
    ("POST", "/mcp/"), ("POST", "/mcp/kulo-core/"),
    ("GET", "/metrics"), ("GET", "/openapi.json"),
    ("GET", f"{_BANKS}/shared-alias/documents"),
    ("GET", f"{_BANKS}/kulo-shared/../kulo-core/documents"),
    ("GET", f"{_BANKS}/kulo-shared%2f..%2fkulo-core/documents"),
]


@pytest.mark.parametrize("role,bank,write,allowed", [
    ("router", "kulo-core", False, True), ("router", "kulo-core", True, True),
    ("router", "kulo-shared", False, True), ("router", "kulo-shared", True, False),
    ("worker", "kulo-core", False, False), ("worker", "kulo-core", True, False),
    ("worker", "kulo-shared", False, True), ("worker", "kulo-shared", True, True),
    ("worker", "other", False, False),
])
def test_policy_matrix(policy, role, bank, write, allowed):
    assert policy.allows(role, bank, write=write) is allowed


def test_policy_requires_distinct_credentials_and_banks(policy):
    with pytest.raises(ValueError, match="keys must be different"):
        AccessPolicy(policy.router_key, policy.router_key)
    with pytest.raises(ValueError, match="bank IDs must be different"):
        AccessPolicy(policy.router_key, policy.worker_key, "shared", "SHARED")
    with pytest.raises(ValueError):
        AccessPolicy(policy.router_key, "")
    assert policy.router_key not in repr(policy) and policy.worker_key not in repr(policy)


@pytest.mark.parametrize("url", [
    "pg0", "pg0://kulo", "postgresql://postgres:postgres@localhost/db",
    "postgresql:///db", "postgresql://user@localhost/db", "postgresql://user:short@localhost/db",
])
def test_public_or_peer_database_credentials_are_rejected(policy, url):
    with pytest.raises(ValueError, match="explicit username") as err:
        database_password(url, policy=policy, setting="HINDSIGHT_API_DATABASE_URL")
    assert "://" not in url or url not in str(err.value)


def test_memory_credentials_cannot_be_used_as_database_password(policy):
    for key in (policy.router_key, policy.worker_key):
        with pytest.raises(ValueError):
            database_password(f"postgresql://user:{key}@localhost/db", policy=policy, setting="HINDSIGHT_API_DATABASE_URL")
    valid = "pg0://user:independent-database-password-00000000@kulo"
    assert database_password(valid, policy=policy, setting="HINDSIGHT_API_DATABASE_URL") == "independent-database-password-00000000"


async def test_database_that_ignores_password_is_rejected(monkeypatch):
    import asyncpg

    class TrustConn:
        closed = False
        async def close(self): self.closed = True

    conn = TrustConn()
    async def connect(*_a, **_kw): return conn
    monkeypatch.setattr(asyncpg, "connect", connect)
    with pytest.raises(RuntimeError, match="incorrect password"):
        await verify_password_authentication("postgresql://user:unimportant@localhost/db")
    assert conn.closed


def test_redaction_preserves_uvicorn_access_log_arguments(policy):
    from uvicorn.logging import AccessFormatter
    from kulo_hindsight.app import _redact_logging

    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(AccessFormatter('%(client_addr)s - "%(request_line)s" %(status_code)s', use_colors=False))
    logger = logging.getLogger("kulo.test.access-redaction")
    prev = (logger.level, logger.propagate)
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    try:
        _redact_logging((policy.router_key, policy.worker_key))
        logger.info('%s - "%s %s HTTP/%s" %d', "127.0.0.1", "GET", "/token/" + policy.router_key, "1.1", 200)
        out = stream.getvalue()
        assert policy.router_key not in out and "[REDACTED]" in out and "200" in out and "GET" in out
    finally:
        logger.removeHandler(handler)
        logger.setLevel(prev[0])
        logger.propagate = prev[1]


async def test_engine_hooks_check_canonical_bank_and_reject_management(policy):
    validator, w_ctx = KuloOperationValidator({}, policy=policy), RequestContext(api_key=policy.worker_key)
    for name in (
        "validate_recall", "validate_reflect", "validate_bank_read", "validate_retain", "validate_bank_write",
        "validate_mental_model_get", "validate_mental_model_refresh", "validate_mental_model_candidate", "validate_memory_update",
    ):
        ctx = SimpleNamespace(bank_id="kulo-core", request_context=w_ctx, operation="get_document")
        res = await getattr(validator, name)(ctx)
        assert not res.allowed and res.status_code == 403
    write = SimpleNamespace(bank_id="kulo-shared", request_context=w_ctx, operation="create_bank_alias")
    assert not (await validator.validate_bank_write(write)).allowed
    write.operation = "create_knowledge_page"
    assert (await validator.validate_bank_write(write)).allowed
    write.operation = "update_bank_config"
    assert not (await validator.validate_bank_write(write)).allowed
    assert not (await validator.validate_import(write)).allowed
    tenant = KuloTenantExtension({}, policy=policy)
    assert (await tenant.authenticate(w_ctx)).schema_name == "public"
    assert await tenant.get_allowed_config_fields(None, "kulo-shared") == set()
    write.operation = "new_unreviewed_operation"
    assert not (await validator.precheck(write)).allowed

    r_ctx = RequestContext(api_key=policy.router_key)
    for kb_hook in ("validate_knowledge_bank_read", "validate_knowledge_bank_write", "validate_create_knowledge_bank"):
        for req_ctx in (w_ctx, r_ctx):
            kb_ctx = SimpleNamespace(bank_id="kulo-shared", request_context=req_ctx, operation="search_knowledge_bank")
            res = await getattr(validator, kb_hook)(kb_ctx)
            assert not res.allowed and res.status_code == 403
    assert (await validator.knowledge_bank_list_scope(w_ctx)).bank_ids == []
    assert (await validator.knowledge_bank_list_scope(r_ctx)).bank_ids == []
    kb_list_ctx = SimpleNamespace(banks=[{"bank_id": "kulo-shared"}], request_context=r_ctx)
    assert (await validator.filter_knowledge_bank_list(kb_list_ctx)).banks == []
    assert (await validator.bank_list_scope(w_ctx)).bank_ids == ["kulo-shared"]
    assert (await validator.bank_list_scope(r_ctx)).bank_ids == ["kulo-core", "kulo-shared"]
    bank_list_ctx = SimpleNamespace(banks=[{"bank_id": "kulo-core"}, {"bank_id": "kulo-shared"}, {"bank_id": "other"}], request_context=w_ctx)
    assert (await validator.filter_bank_list(bank_list_ctx)).banks == [{"bank_id": "kulo-shared"}]


@pytest.mark.parametrize("method,path", _WORKER_BLOCKED)
async def test_transport_rejects_worker_bypasses_before_backend(policy, method, path):
    called = False

    async def backend(scope, receive, send):
        nonlocal called
        called = True
        await JSONResponse({"private": "must never run"})(scope, receive, send)

    headers = {**auth(policy.worker_key), "X-Role": "router"}
    async with asgi_client(policy, backend) as client:
        res = await client.request(method, path, headers=headers, json={"role": "router", "bank": "kulo-core"})
    assert res.status_code == 403 and not called


async def test_transport_requires_auth_and_allows_shared_controls(policy):
    w, r = auth(policy.worker_key), auth(policy.router_key)
    async with asgi_client(policy) as client:
        assert (await client.get(f"{_BANKS}/kulo-core/documents")).status_code == 401
        dup = [("Authorization", f"Bearer {policy.worker_key}"), ("Authorization", f"Bearer {policy.router_key}")]
        assert (await client.get(f"{_BANKS}/kulo-core/documents", headers=dup)).status_code == 401
        for suffix in (
            "/documents", "/knowledge-base/tree", "/knowledge-base/pages/known-page",
            "/pages/tree", "/pages/search", "/pages/known-page", "/mental-models", "/mental-models/known-model",
        ):
            assert (await client.get(f"{_BANKS}/kulo-shared{suffix}", headers=w)).status_code == 200
        for method, path, hdr, expected in (
            ("POST", f"{_BANKS}/kulo-shared/memories", w, 200),
            ("POST", f"{_BANKS}/kulo-shared/pages", w, 200),
            ("PATCH", f"{_BANKS}/kulo-shared/pages/nodes/node-1", w, 200),
            ("POST", f"{_BANKS}/kulo-shared/memories", r, 403),
            ("PATCH", f"{_BANKS}/kulo-shared/memories/unit-1", r, 403),
            ("PATCH", f"{_BANKS}/kulo-core/memories/unit-1", r, 200),
            ("POST", f"{_BANKS}/kulo-core/mental-models", r, 200),
        ):
            assert (await client.request(method, path, headers=hdr, json={})).status_code == expected
        access = await client.get("/v1/kulo/access", headers=w)
        assert access.json() == policy.describe("worker")
        assert policy.router_key not in access.text and policy.worker_key not in access.text
