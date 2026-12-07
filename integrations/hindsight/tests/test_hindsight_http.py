"""Real Hindsight routes and PostgreSQL; no Kulo tool wrapper participates."""
from __future__ import annotations

import asyncio, hashlib, json, re, sys, uuid
from pathlib import Path
import httpx, pytest

from conftest import ROUTER_KEY, WORKER_KEY, auth, configure_offline_models, run_pg0_server
from kulo_hindsight.app import secure_app
from kulo_hindsight.database import verify_password_authentication
from kulo_hindsight.extensions import KuloOperationValidator, KuloTenantExtension


def _bank_cfg(*strategies: str, auto_consolidate: bool = True, observe: bool = False) -> dict:
    updates = {
        "retain_extraction_mode": "concise", "store_document_text": True,
        "enable_auto_consolidation": auto_consolidate,
        "retain_strategies": {k: {"retain_extraction_mode": "concise"} for k in strategies},
    }
    if observe:
        updates["enable_observations"] = True
    return {"updates": updates}


def test_production_factory_accepts_authenticated_embedded_database(monkeypatch):
    configure_offline_models(monkeypatch, {
        "KULO_HINDSIGHT_ROUTER_API_KEY": ROUTER_KEY, "KULO_HINDSIGHT_WORKER_API_KEY": WORKER_KEY,
        "HINDSIGHT_API_DATABASE_URL": "pg0://kulo:independent-database-password-00000000@kulo-test",
    })
    from hindsight_api.config import clear_config_cache
    from kulo_hindsight.app import create_app
    try:
        assert any(getattr(r, "path", "") == "/version" for r in create_app().routes)
    finally:
        clear_config_cache()


def _iter_routes(routes, prefix: str = ""):
    for route in routes:
        if hasattr(route, "original_router"):
            inc_prefix = getattr(getattr(route, "include_context", None), "prefix", "")
            yield from _iter_routes(route.original_router.routes, prefix + inc_prefix)
        else:
            path = getattr(route, "path", "")
            if path:
                yield prefix + path, getattr(route, "methods", set())


async def test_real_hindsight_routes_reject_every_private_route(monkeypatch, policy):
    configure_offline_models(monkeypatch)
    from hindsight_api import MemoryEngine
    memory = MemoryEngine(
        db_url="postgresql://test:test-offline-database-password-00000000@127.0.0.1:1/test",
        tenant_extension=KuloTenantExtension({}, policy=policy),
        operation_validator=KuloOperationValidator({}, policy=policy),
        skip_llm_verification=True, run_migrations=False,
    )
    app = secure_app(memory, policy=policy, initialize_memory=False)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://memory") as client:
        checked = kb_checked = 0
        for path, methods in _iter_routes(app.routes):
            if path.startswith("/v1/default/knowledge-banks"):
                resolved = re.sub(r"\{[^}]+\}", "known-id", path.replace("{bank_id}", policy.shared_bank))
                for method in methods:
                    for key in (policy.worker_key, policy.router_key):
                        assert (await client.request(method, resolved, headers=auth(key), json={})).status_code == 403
                    kb_checked += 1
            if "{bank_id}" not in path:
                continue
            resolved = re.sub(r"\{[^}]+\}", "known-private-id", path.replace("{bank_id}", policy.private_bank))
            for method in methods:
                assert (await client.request(method, resolved, headers=auth(policy.worker_key), json={})).status_code == 403
                checked += 1
        assert checked >= 115 and kb_checked >= 22
        assert (await client.get("/v1/default/banks", headers=auth(policy.worker_key))).status_code == 403
        assert (await client.get("/version", headers=auth(policy.worker_key))).status_code == 200


@pytest.mark.integration
async def test_real_postgres_and_tcp_private_canary_shared_read_write(monkeypatch, tmp_path):
    from hindsight_api.extensions import OperationValidationError
    from hindsight_api.models import RequestContext

    async with run_pg0_server(
        monkeypatch, tmp_path, name_prefix="kulo-auth", username="kulo_auth_test",
    ) as (policy, memory, db_uri, port, client):
        await verify_password_authentication(db_uri)
        r_ctx, w_ctx = RequestContext(api_key=policy.router_key), RequestContext(api_key=policy.worker_key)
        await memory.ensure_bank_profile(policy.private_bank, request_context=r_ctx)
        await memory.ensure_bank_profile(policy.shared_bank, request_context=w_ctx)
        priv_canary, shared_canary = "PRIVATE-CANARY-" + uuid.uuid4().hex, "SHARED-CONTROL-" + uuid.uuid4().hex
        async with (await memory._get_pool()).acquire() as conn:
            sql = "INSERT INTO public.documents (id, bank_id, original_text, content_hash) VALUES ($1,$2,$3,$4)"
            for bank, text in ((policy.private_bank, priv_canary), (policy.shared_bank, shared_canary)):
                await conn.execute(sql, "canary-document", bank, text, hashlib.sha256(text.encode()).hexdigest())
        private_page = await memory.create_page(
            policy.private_bank, "Private page canary", "Private test document", priv_canary, request_context=r_ctx,
        )
        assert private_page is not None
        with pytest.raises(OperationValidationError) as denied:
            await memory.list_documents(policy.private_bank, request_context=w_ctx)
        assert denied.value.status_code == 403
        worker_banks = await memory.list_banks(request_context=w_ctx)
        assert [b["bank_id"] for b in worker_banks["banks"]] == [policy.shared_bank]
        from hindsight_api.knowledge.service import get_knowledge_service
        kb_service = get_knowledge_service(memory)
        with pytest.raises(OperationValidationError) as kb_denied:
            await kb_service.create_bank("kulo-kb-test", r_ctx)
        assert kb_denied.value.status_code == 403
        assert (await kb_service.list_banks(w_ctx)).banks == []

        router, worker, manager = auth(policy.router_key), auth(policy.worker_key), auth(policy.management_key)
        priv, shared = f"/v1/default/banks/{policy.private_bank}", f"/v1/default/banks/{policy.shared_bank}"
        cfg = _bank_cfg("document", "conversation", "worklog", observe=True)
        assert (await client.patch(shared + "/config", headers=manager, json=cfg)).status_code == 200
        assert (await client.get(shared + "/config", headers=manager)).status_code == 200
        res = await client.patch(shared + "/config", headers=worker, json={"updates": {"enable_observations": False}})
        assert res.status_code == 403
        assert (await client.get(shared + "/config", headers=router)).status_code == 403

        root_read = await client.get(priv + "/documents/canary-document", headers=router)
        assert root_read.status_code == 200 and priv_canary in root_read.text
        shared_read = await client.get(shared + "/documents/canary-document", headers=worker)
        assert shared_read.status_code == 200 and shared_canary in shared_read.text and priv_canary not in shared_read.text
        denied_read = await client.get(priv + "/documents/canary-document", headers=worker)
        assert denied_read.status_code == 403 and priv_canary not in denied_read.text
        assert (await client.get(priv + "/documents/canary-document")).status_code == 401
        for suffix in ("/documents", "/knowledge-base/tree", "/knowledge-base/pages/private-page",
                       "/operations/private-operation", "/export"):
            r = await client.get(priv + suffix, headers=worker)
            assert r.status_code == 403 and priv_canary not in r.text
        for suffix in ("/memories/recall", "/reflect", "/memories"):
            assert (await client.post(priv + suffix, headers=worker, json={})).status_code == 403
        assert (await client.post(shared + "/memories", headers=router, json={})).status_code == 403
        page_read = await client.get(priv + "/knowledge-base/pages/" + private_page["id"], headers=router)
        assert page_read.status_code == 200 and priv_canary in page_read.text
        wrong_page = await client.get(shared + "/knowledge-base/pages/" + private_page["id"], headers=worker)
        assert wrong_page.status_code == 404 and priv_canary not in wrong_page.text

        shared_item = {
            "content": "Kulo 安装验证项目的名称是 Shared queued write control，由 Kulo 负责验证，验证语言是简体中文。",
            "document_id": "queued-shared", "tags": ["application:kulo", "verification:installation"],
            "observation_scopes": [["verification:installation"]],
        }
        shared_ret = await client.post(
            shared + "/memories", headers=worker,
            json={"async": True, "operation_id": str(uuid.uuid4()), "items": [shared_item]},
        )
        assert shared_ret.status_code in {200, 202}
        assert (await client.get(shared + "/operations/" + shared_ret.json()["operation_id"], headers=worker)).status_code == 200
        priv_ret = await client.post(
            priv + "/memories", headers=router,
            json={"async": True, "items": [{"content": priv_canary, "document_id": "queued-private"}]},
        )
        assert priv_ret.status_code in {200, 202}
        wrong_op = await client.get(
            shared + "/operations/" + priv_ret.json()["operation_id"] + "?include_payload=true", headers=worker,
        )
        assert wrong_op.status_code == 200 and wrong_op.json()["status"] == "not_found" and priv_canary not in wrong_op.text

        assert (await client.post(shared + "/knowledge-base/folders", headers=worker, json={"name": "Shared write control"})).status_code == 201
        tree = await client.get(shared + "/knowledge-base/tree", headers=worker)
        assert tree.status_code == 200 and "Shared write control" in tree.text
        for method, suffix, body in (
            ("GET", "/pages/export", None), ("GET", "/knowledge-base/export", None),
            ("PATCH", "/memories/nonexistent", {"state": "invalidated"}),
            ("POST", "/mental-models", {"name": "Blocked", "source_query": "q"}),
        ):
            assert (await client.request(method, shared + suffix, headers=worker, json=body)).status_code == 403

        page_a = await memory.create_page(
            policy.shared_bank, "Project Alpha Architecture", "Summarize Alpha", "ALPHA-SECRET-SPEC",
            tags=["project:proj-alpha"], request_context=w_ctx,
        )
        page_b = await memory.create_page(
            policy.shared_bank, "Project Beta Architecture", "Summarize Beta", "BETA-SECRET-SPEC",
            tags=["project:proj-beta"], request_context=w_ctx,
        )
        for tag, keep, drop in (
            ("project:proj-alpha", "Project Alpha Architecture", "Project Beta Architecture"),
            ("project:proj-beta", "Project Beta Architecture", "Project Alpha Architecture"),
        ):
            t = await client.get(shared + "/pages/tree", params={"tags": [tag], "tags_match": "all_strict"}, headers=worker)
            assert t.status_code == 200 and keep in t.text and drop not in t.text
        patched = await client.patch(
            shared + "/pages/nodes/" + page_a["id"], headers=worker, json={"name": "Project Alpha Architecture v2"},
        )
        assert patched.status_code == 200 and patched.json()["name"] == "Project Alpha Architecture v2" and page_b["id"] != page_a["id"]
        assert (await client.post(priv + "/knowledge-base/folders", headers=router, json={"name": "Private write control"})).status_code == 201
        assert (await client.delete(shared + "/documents/canary-document", headers=manager)).status_code == 200
        assert (await client.get(shared + "/documents/canary-document", headers=worker)).status_code == 404
        assert (await client.get("/v1/kulo/access", headers=worker)).json() == policy.describe("worker")

        if sys.platform == "darwin":
            repo = Path(__file__).resolve().parents[3]
            local_tsx = repo / "node_modules" / ".bin" / "tsx"
            cmd = [str(local_tsx) if local_tsx.exists() else "pnpm", *([] if local_tsx.exists() else ["exec", "tsx"]),
                   "tests/helpers/memory-worker-probe.ts"]
            probe = await asyncio.create_subprocess_exec(
                *cmd, cwd=repo,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            payload = json.dumps({
                "baseUrl": f"http://127.0.0.1:{port}", "workerKey": policy.worker_key,
                "privateBank": policy.private_bank, "sharedBank": policy.shared_bank,
                "workspaceDir": str(tmp_path / "worker-workspace"),
            }).encode()
            out, err = await asyncio.wait_for(probe.communicate(payload), timeout=90)
            assert probe.returncode == 0, err.decode().replace(policy.worker_key, "[REDACTED]")
            assert json.loads(out) == {
                "privateStatus": 403, "sharedStatus": 200, "sharedWriteStatus": 201,
                "privateFileDenied": True, "routerEnvironmentDenied": True,
            }


@pytest.mark.integration
async def test_official_worker_completes_retention_and_other_worker_recalls_it(monkeypatch, tmp_path):
    """Exercise the official queue/model pipeline, with its own deterministic model."""
    extra = {
        "HINDSIGHT_API_LLM_PROVIDER": "mock", "HINDSIGHT_API_WORKER_POLL_INTERVAL_MS": "50",
        "HINDSIGHT_API_WORKER_SHUTDOWN_DRAIN_SECONDS": "1", "HINDSIGHT_API_LLM_TRACE_ENABLED": "false",
    }
    async with run_pg0_server(
        monkeypatch, tmp_path, name_prefix="kulo-pipeline", username="kulo_pipeline",
        lifespan="on", memory_llm_provider="mock", extra_env=extra, timeout=20.0,
    ) as (policy, _memory, _uri, _port, client):
        worker, manager = auth(policy.worker_key), auth(policy.management_key)
        prefix = f"/v1/default/banks/{policy.shared_bank}"
        assert (await client.patch(prefix + "/config", headers=manager, json=_bank_cfg("worklog", auto_consolidate=False))).status_code == 200
        marker, operation_id = "WORKER-A-VERIFIED-" + uuid.uuid4().hex, str(uuid.uuid4())
        body = {
            "async": True, "operation_id": operation_id,
            "items": [{
                "content": f"Worker A verified that the shared project uses the marker {marker}. This result was validated by its test suite.",
                "document_id": "task-a-worklog", "strategy": "worklog",
                "tags": ["application:kulo", "verification:installation"],
                "observation_scopes": [["verification:installation"]],
            }],
        }
        retained = await client.post(prefix + "/memories", headers=worker, json=body)
        assert retained.status_code in (200, 202)
        dup = await client.post(prefix + "/memories", headers=worker, json=body)
        assert dup.json()["operation_id"] == retained.json()["operation_id"] == operation_id
        final = None
        for _ in range(200):
            final = await client.get(prefix + "/operations/" + operation_id, headers=worker)
            assert final.status_code == 200
            if final.json()["status"] in {"completed", "failed", "cancelled"}:
                break
            await asyncio.sleep(0.05)
        assert final is not None and final.json()["status"] == "completed"
        tag_filter = {"budget": "low", "tags": ["verification:installation"], "tags_match": "all_strict"}
        recall = await client.post(prefix + "/memories/recall", headers=worker, json={"query": marker, "max_tokens": 500, **tag_filter})
        assert recall.status_code == 200 and marker in recall.text
        reflected = await client.post(
            prefix + "/reflect", headers=worker,
            json={"query": "What project result did Worker A validate?", "max_tokens": 300, **tag_filter},
        )
        assert reflected.status_code == 200 and reflected.json()["text"]
        priv_recall = await client.post(
            f"/v1/default/banks/{policy.private_bank}/memories/recall", headers=worker, json={"query": marker},
        )
        assert priv_recall.status_code == 403
        assert (await client.delete(prefix + "/documents/task-a-worklog", headers=worker)).status_code == 403
        assert (await client.delete(prefix + "/documents/task-a-worklog", headers=manager)).status_code == 200
