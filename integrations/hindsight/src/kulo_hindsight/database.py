"""Reject database credentials that bypass the API policy trivially."""

import secrets
from urllib.parse import unquote, urlsplit

from .policy import AccessPolicy


def database_password(database_url: str, *, policy: AccessPolicy, setting: str) -> str:
    msg = f"{setting} must use an explicit username and a distinct database password of at least 32 printable non-space ASCII characters; default pg0/peer credentials are not accepted"
    try:
        parts = urlsplit(database_url)
        username, password = unquote(parts.username or ""), unquote(parts.password or "")
        if (
            parts.scheme not in {"postgres", "postgresql", "pg0"} or not parts.hostname
            or not username or len(password) < 32 or any(ord(c) < 33 or ord(c) > 126 for c in password)
            or password in {policy.router_key, policy.worker_key, policy.management_key}
        ):
            raise ValueError(msg)
        parts.port  # Force validation of malformed authority/port without exposing URL.
        return password
    except (ValueError, UnicodeError):
        raise ValueError(msg) from None


def validate_database_config(database_url: str, config, *, policy: AccessPolicy) -> tuple[str, ...]:
    urls = [("HINDSIGHT_API_DATABASE_URL", database_url)]
    for attr, setting in (("read_database_url", "HINDSIGHT_API_READ_DATABASE_URL"), ("migration_database_url", "HINDSIGHT_API_MIGRATION_DATABASE_URL")):
        if value := getattr(config, attr, None):
            urls.append((setting, value))
    return tuple(database_password(url, policy=policy, setting=setting) for setting, url in urls)


async def verify_password_authentication(database_url: str) -> None:
    import asyncpg

    try:
        conn = await asyncpg.connect(database_url, password="kulo-invalid-" + secrets.token_urlsafe(32), timeout=5)
    except asyncpg.InvalidPasswordError:
        return
    except Exception:
        raise RuntimeError("Could not verify database password authentication; memory service was not started") from None
    await conn.close()
    raise RuntimeError("Database accepts an incorrect password; trust/peer authentication cannot protect private memory")
