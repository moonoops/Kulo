"""Shared fixtures and integration harnesses for kulo_hindsight tests."""
from __future__ import annotations

import asyncio, secrets, socket, uuid
from contextlib import asynccontextmanager
import httpx, pytest
from starlette.responses import JSONResponse

from kulo_hindsight.app import secure_app
from kulo_hindsight.extensions import KuloOperationValidator, KuloTenantExtension
from kulo_hindsight.middleware import KuloAccessMiddleware
from kulo_hindsight.policy import AccessPolicy

ROUTER_KEY = "test-router-" + "r" * 32
WORKER_KEY = "test-worker-" + "w" * 32
MANAGER_KEY = "test-manager-" + "m" * 32


@pytest.fixture
def policy() -> AccessPolicy:
    return AccessPolicy(ROUTER_KEY, WORKER_KEY)


@pytest.fixture
def managed_policy() -> AccessPolicy:
    return AccessPolicy(ROUTER_KEY, WORKER_KEY, management_key=MANAGER_KEY)


def auth(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}"}


def configure_offline_models(monkeypatch: pytest.MonkeyPatch, extra: dict[str, str] | None = None) -> None:
    defaults = {
        "HINDSIGHT_API_LLM_PROVIDER": "openai", "HINDSIGHT_API_LLM_API_KEY": "test-offline-only",
        "HINDSIGHT_API_LLM_MODEL": "test-offline", "HINDSIGHT_API_LLM_BASE_URL": "http://127.0.0.1:1/v1",
        "HINDSIGHT_API_RERANKER_PROVIDER": "rrf", "HINDSIGHT_API_SKIP_LLM_VERIFICATION": "true",
        "HINDSIGHT_API_TEXT_SEARCH_EXTENSION": "native", "HINDSIGHT_API_MIGRATION_ISOLATION": "false",
        "HINDSIGHT_API_LOG_LEVEL": "ERROR", "HINDSIGHT_API_WORKER_MAX_SLOTS": "2",
        "HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS": "1",
    }
    for k, v in {**defaults, **(extra or {})}.items():
        monkeypatch.setenv(k, v)
    for k in ("HINDSIGHT_API_READ_DATABASE_URL", "HINDSIGHT_API_MIGRATION_DATABASE_URL"):
        monkeypatch.delenv(k, raising=False)
    from hindsight_api.config import clear_config_cache
    clear_config_cache()


@asynccontextmanager
async def asgi_client(policy: AccessPolicy, backend=None):
    async def ok_backend(scope, receive, send):
        await JSONResponse({"ok": True})(scope, receive, send)

    app = KuloAccessMiddleware(backend or ok_backend, policy=policy)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://memory") as client:
        yield client


@asynccontextmanager
async def run_pg0_server(
    monkeypatch: pytest.MonkeyPatch, tmp_path, *, name_prefix: str, username: str,
    lifespan: str = "off", memory_llm_provider: str | None = None,
    extra_env: dict[str, str] | None = None, timeout: float = 10.0,
):
    configure_offline_models(monkeypatch, extra_env)
    from hindsight_api import MemoryEngine
    from hindsight_api.config import clear_config_cache
    from hindsight_api.engine.cross_encoder import RRFPassthroughCrossEncoder
    from hindsight_api.engine.embeddings import Embeddings
    from pg0 import Pg0
    import uvicorn

    class OfflineEmbeddings(Embeddings):
        provider_name, dimension = "test", 8
        async def initialize(self): pass
        async def encode(self, texts): return [[1.0] + [0.0] * 7 for _ in texts]

    policy = AccessPolicy(ROUTER_KEY, WORKER_KEY, management_key=MANAGER_KEY)
    pg = Pg0(
        name=f"{name_prefix}-{uuid.uuid4().hex}", username=username,
        password=secrets.token_hex(24), data_dir=str(tmp_path / "postgres"),
    )
    info = await asyncio.to_thread(pg.start)
    memory = server = task = None
    try:
        extra = {"memory_llm_provider": memory_llm_provider} if memory_llm_provider else {}
        memory = MemoryEngine(
            db_url=info.uri, embeddings=OfflineEmbeddings(), cross_encoder=RRFPassthroughCrossEncoder(),
            tenant_extension=KuloTenantExtension({}, policy=policy),
            operation_validator=KuloOperationValidator({}, policy=policy),
            skip_llm_verification=True, **extra,
        )
        await memory.initialize()
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        app = secure_app(memory, policy=policy, initialize_memory=False)
        server = uvicorn.Server(uvicorn.Config(app, lifespan=lifespan, log_level="error", access_log=False))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        for _ in range(300):
            if server.started:
                break
            if task.done():
                await task
            await asyncio.sleep(0.01)
        assert server.started
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=timeout) as client:
            yield policy, memory, info.uri, port, client
    finally:
        if server is not None:
            server.should_exit = True
        if task is not None:
            await task
        if memory is not None and (lifespan == "off" or task is None):
            await memory.close()
        await asyncio.to_thread(pg.stop)
        clear_config_cache()
