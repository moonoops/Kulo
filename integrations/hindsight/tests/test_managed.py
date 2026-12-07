from __future__ import annotations

import json
from types import SimpleNamespace
import pytest
from hindsight_api.models import RequestContext
from starlette.responses import JSONResponse

from conftest import asgi_client, auth
from kulo_hindsight.extensions import KuloOperationValidator, KuloTenantExtension
from kulo_hindsight.managed import load_runtime
from kulo_hindsight.policy import AccessPolicy


def test_private_runtime_config_and_no_dotenv(tmp_path):
    cfg = tmp_path / "runtime.json"
    val = {
        "owner": "kulo-managed-hindsight-v1",
        "env": {"HINDSIGHT_API_HOST": "127.0.0.1", "HINDSIGHT_API_LLM_API_KEY": "test-private"},
    }
    cfg.write_text(json.dumps(val))
    cfg.chmod(0o600)
    assert load_runtime(cfg) == val["env"]
    cfg.chmod(0o644)
    with pytest.raises(ValueError, match="private regular"):
        load_runtime(cfg)
    cfg.chmod(0o600)
    linked = tmp_path / "linked.json"
    linked.symlink_to(cfg)
    with pytest.raises(ValueError, match="private regular"):
        load_runtime(linked)
    val["env"]["HINDSIGHT_API_HOST"] = "0.0.0.0"
    cfg.write_text(json.dumps(val))
    with pytest.raises(ValueError, match="loopback"):
        load_runtime(cfg)


def test_management_identity_is_independent(managed_policy):
    assert managed_policy.role_for_key(managed_policy.management_key) == "manager"
    assert managed_policy.management_key not in repr(managed_policy)
    with pytest.raises(ValueError, match="different"):
        AccessPolicy(managed_policy.router_key, managed_policy.worker_key, management_key=managed_policy.router_key)


async def test_management_is_narrow_and_never_expands_runtime_credentials(managed_policy):
    called: list[str] = []

    async def backend(scope, receive, send):
        called.append(scope["path"])
        await JSONResponse({"ok": True})(scope, receive, send)

    async with asgi_client(managed_policy, backend) as client:
        for key in (managed_policy.router_key, managed_policy.worker_key):
            for method, suffix in (("PATCH", "/config"), ("DELETE", "/documents/smoke-test")):
                res = await client.request(method, "/v1/default/banks/kulo-shared" + suffix, headers=auth(key), json={})
                assert res.status_code == 403
        mgr = auth(managed_policy.management_key)
        assert (await client.patch("/v1/default/banks/kulo-shared/config", headers=mgr, json={})).status_code == 200
        assert (await client.delete("/v1/default/banks/kulo-shared/documents/smoke-test", headers=mgr)).status_code == 200
        for path in ("/v1/default/banks/other/config", "/v1/default/banks", "/v1/default/knowledge-banks", "/metrics", "/mcp/"):
            assert (await client.get(path, headers=mgr)).status_code == 403
    assert len(called) == 2
    tenant = KuloTenantExtension({}, policy=managed_policy)
    mgr_ctx = RequestContext(api_key=managed_policy.management_key)
    worker_ctx = RequestContext(api_key=managed_policy.worker_key)
    assert "retain_strategies" in await tenant.get_allowed_config_fields(mgr_ctx, "kulo-shared")
    assert await tenant.get_allowed_config_fields(worker_ctx, "kulo-shared") == set()
    validator = KuloOperationValidator({}, policy=managed_policy)
    upd = SimpleNamespace(bank_id="kulo-shared", operation="update_bank_config", request_context=mgr_ctx)
    assert (await validator.validate_bank_write(upd)).allowed
    upd.request_context = worker_ctx
    assert not (await validator.validate_bank_write(upd)).allowed
