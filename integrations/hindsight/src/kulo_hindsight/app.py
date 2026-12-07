"""Start the existing Hindsight API with Kulo's in-process access policy."""
from __future__ import annotations

from contextlib import asynccontextmanager
from importlib.metadata import version

from .policy import AccessPolicy

SUPPORTED_HINDSIGHT_VERSION = "1.3.1"


def secure_app(memory, *, policy: AccessPolicy, initialize_memory: bool = True, database_url: str | None = None):
    from hindsight_api.api import create_app as create_hindsight_app
    from hindsight_api.config import get_config
    from .database import validate_database_config, verify_password_authentication
    from .extensions import KuloOperationValidator, KuloTenantExtension
    from .middleware import KuloAccessMiddleware

    if not isinstance(memory.tenant_extension, KuloTenantExtension):
        raise ValueError("KuloTenantExtension must be installed on the Hindsight engine")
    if not isinstance(memory._operation_validator, KuloOperationValidator):
        raise ValueError("KuloOperationValidator must be installed on the Hindsight engine")
    if memory.tenant_extension.policy != policy or memory._operation_validator.policy != policy:
        raise ValueError("Hindsight transport and engine must use the same Kulo memory policy")
    validate_database_config(database_url if database_url is not None else memory.db_url, get_config(), policy=policy)
    app = create_hindsight_app(memory=memory, http_api_enabled=True, mcp_api_enabled=False, initialize_memory=initialize_memory)
    app.add_middleware(KuloAccessMiddleware, policy=policy)
    original_lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def authenticated_database_lifespan(instance):
        async with original_lifespan(instance):
            cfg = get_config()
            for url in {memory.db_url, *(v for v in (cfg.read_database_url, cfg.migration_database_url) if v)}:
                await verify_password_authentication(url)
            yield

    app.router.lifespan_context = authenticated_database_lifespan
    return app


def create_app(*, load_environment: bool = True):
    from hindsight_api import MemoryEngine
    from hindsight_api.config import get_config, load_dotenv_for_entrypoint
    from .database import validate_database_config
    from .extensions import KuloOperationValidator, KuloTenantExtension

    if load_environment:
        load_dotenv_for_entrypoint()
    if version("hindsight-api-slim") != SUPPORTED_HINDSIGHT_VERSION:
        raise RuntimeError(f"Kulo memory authorization requires hindsight-api-slim {SUPPORTED_HINDSIGHT_VERSION}")
    policy, cfg = AccessPolicy.from_env(), get_config()
    passwords = validate_database_config(cfg.database_url, cfg, policy=policy)
    cfg.configure_logging()
    _redact_logging(tuple(v for v in (policy.router_key, policy.worker_key, policy.management_key, cfg.llm_api_key, *passwords) if v))
    memory = MemoryEngine(
        tenant_extension=KuloTenantExtension({}, policy=policy),
        operation_validator=KuloOperationValidator({}, policy=policy),
        run_migrations=cfg.run_migrations_on_startup,
    )
    return secure_app(memory, policy=policy, database_url=cfg.database_url)


def _redact_logging(secrets: tuple[str, ...]) -> None:
    import logging, traceback
    from urllib.parse import quote

    values = {v for s in secrets for v in (s, quote(s, safe=""))}

    def redact(val):
        if isinstance(val, str):
            for s in values: val = val.replace(s, "[REDACTED]")
            return val
        if isinstance(val, tuple): return tuple(redact(i) for i in val)
        return {k: redact(i) for k, i in val.items()} if isinstance(val, dict) else val

    class RedactCredentials(logging.Filter):
        def filter(self, record):
            record.msg, record.args = redact(record.msg), redact(record.args)
            if record.exc_info:
                record.exc_text, record.exc_info = redact("".join(traceback.format_exception(*record.exc_info))), None
            return True

    loggers = [logging.getLogger(), *(l for l in logging.Logger.manager.loggerDict.values() if isinstance(l, logging.Logger))]
    for handler in {h for logger in loggers for h in logger.handlers}:
        handler.addFilter(RedactCredentials())


def main():
    import uvicorn
    from hindsight_api.config import get_config, load_dotenv_for_entrypoint
    load_dotenv_for_entrypoint()
    cfg = get_config()
    uvicorn.run("kulo_hindsight.app:create_app", factory=True, host=cfg.host or "127.0.0.1", port=cfg.port)
