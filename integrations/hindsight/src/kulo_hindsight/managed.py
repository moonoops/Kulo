"""Run one Kulo-owned service from its private configuration, without dotenv discovery."""
from __future__ import annotations

import argparse, asyncio, os
from pathlib import Path
from .policy import load_private_json

OWNER = "kulo-managed-hindsight-v1"
_MANAGED_PREFIXES = ("KULO_HINDSIGHT_", "HINDSIGHT_API_")


def load_runtime(file: Path) -> dict[str, str]:
    value, _ = load_private_json(file, label="Managed service configuration")
    env = value.get("env")
    if value.get("owner") != OWNER or not isinstance(env, dict):
        raise ValueError("Invalid managed service configuration")
    if any(not isinstance(k, str) or not isinstance(v, str) or not k.startswith(_MANAGED_PREFIXES) or "\0" in v for k, v in env.items()):
        raise ValueError("Invalid managed service environment")
    if env.get("HINDSIGHT_API_HOST") != "127.0.0.1":
        raise ValueError("Managed memory must bind to loopback")
    return env


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--stop-database", action="store_true")
    args = parser.parse_args()
    env = load_runtime(args.config)
    for key in [k for k in os.environ if k.startswith(_MANAGED_PREFIXES)]:
        del os.environ[key]
    os.environ.update(env)
    if args.stop_database:
        from hindsight_api.pg0 import EmbeddedPostgres, parse_pg0_url
        parsed = parse_pg0_url(env["HINDSIGHT_API_DATABASE_URL"])
        if not parsed.is_pg0:
            raise ValueError("Managed database must use pg0")
        asyncio.run(EmbeddedPostgres(name=parsed.instance_name, username=parsed.username, password=parsed.password).stop())
        return
    from hindsight_api.config import clear_config_cache, get_config
    from .app import create_app
    import uvicorn
    clear_config_cache()
    uvicorn.run(create_app(load_environment=False), host="127.0.0.1", port=get_config().port, access_log=False, log_config=None)


if __name__ == "__main__":
    main()
